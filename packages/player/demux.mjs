// MP4 stores length-prefixed samples in decode order, but the UI
// follows the movie presentation timeline (including the MP4 edit list).
import { createFile } from './vendor/mp4box.mjs';

function parse(buffer) {
  const file = createFile(false);
  buffer.fileStart = 0;
  file.appendBuffer(buffer);
  file.flush();
  return file;
}

export function indexHEVC(buffer) {
  return videoTrack(parse(buffer), buffer.byteLength);
}

function videoTrack(file, fileSize) {
  const track = file.moov?.traks.find(t => t.mdia.hdlr.handler === 'vide');
  const samples = track?.samples;
  const desc = samples?.[0]?.description;
  const config = desc?.hvcC;
  if (!config || !['hvc1', 'hev1'].includes(desc.type)) throw Error('未找到 HEVC 视频轨道');
  if (config.bit_depth_luma_minus8 || config.bit_depth_chroma_minus8 || config.chroma_format_idc !== 1) {
    throw Error('软解仅支持 8 位 4:2:0 视频');
  }
  const edits = track.edts?.elst?.entries || [];
  const playable = edits.filter(e => e.media_time >= 0);
  if (playable.length > 1 || playable.some(e => e.media_rate_integer !== 1 || e.media_rate_fraction)) {
    throw Error('暂不支持多段或变速编辑的 MP4');
  }
  const scale = track.mdia.mdhd.timescale;
  const lead = (edits[0]?.media_time === -1 ? edits[0].segment_duration : 0) / file.moov.mvhd.timescale;
  const start = playable[0]?.media_time || 0;
  const frames = samples.map(s => {
    if (s.description !== desc || s.offset < 0 || s.offset + s.size > fileSize) {
      throw Error('MP4 视频索引无效');
    }
    return {
      offset: s.offset, size: s.size, key: s.is_sync,
      pts: Math.round(((s.cts - start) / scale + lead) * 1e6),
      duration: Math.round(s.duration / scale * 1e6),
    };
  });
  return {
    frames, lengthBytes: config.lengthSizeMinusOne + 1,
    headers: config.nalu_arrays.flatMap(a => a.map(n => n.data)),
  };
}

export function keyBefore(frames, time) {
  for (let i = frames.length - 1; i > 0; i--) {
    if (frames[i].key && frames[i].pts <= time) return i;
  }
  return 0;
}

// hevc.js expects complete Annex B access units, starting with VPS/SPS/PPS.
export function annexB(nals) {
  const data = new Uint8Array(nals.reduce((size, nal) => size + 4 + nal.length, 0));
  let offset = 0;
  for (const nal of nals) {
    data[offset + 3] = 1;
    data.set(nal, offset + 4);
    offset += 4 + nal.length;
  }
  return data;
}

export function sampleAnnexB(bytes, sample, lengthBytes) {
  const nals = [];
  let pos = sample.offset;
  const end = pos + sample.size;
  while (pos < end) {
    if (end - pos < lengthBytes) throw Error('HEVC 长度字段不完整');
    let size = 0;
    for (let i = 0; i < lengthBytes; i++) size = size * 256 + bytes[pos++];
    if (size < 2 || size > end - pos) throw Error('HEVC 数据单元长度无效');
    nals.push(bytes.subarray(pos, pos + size));
    pos += size;
  }
  if (!nals.length) throw Error('HEVC 视频样本为空');
  return annexB(nals);
}

// hevc.js outputs pictures in display order without MP4 timestamps. A skipped
// picture still occupies a slot. POC can restart in each coded video sequence.
export function displayTimeline(frames, start) {
  const slots = frames.slice(start).sort((a, b) => a.pts - b.pts);
  const suppressed = [];
  let next = 0;

  return {
    suppress(pictures) { suppressed.push(...pictures); },
    take({ cvsId, poc }) {
      for (let i = suppressed.length - 1; i >= 0; i--) {
        const p = suppressed[i];
        if (p.cvsId < cvsId || (p.cvsId === cvsId && p.poc < poc)) {
          suppressed.splice(i, 1);
          next++;
        }
      }
      const slot = slots[next++];
      if (!slot) throw Error('HEVC 画面与视频时间轴不匹配');
      const duration = slots[next] ? slots[next].pts - slot.pts : slot.duration;
      if (duration <= 0) throw Error('HEVC 视频时间戳无效');
      return { pts: slot.pts, duration };
    },
    complete() { return next + suppressed.length === slots.length; },
  };
}

// AAC stays encoded. Only its container changes to fragmented MP4 for MSE.
// Supply MP4Box exactly the indexed samples of a fragment and release them
// after serialization. Avoid retaining the continuous mdat byte stream.
export async function openTracks(pages) {
  const file = parse(await pages.metadata());
  const vt = file.moov?.traks.find(t => t.mdia.hdlr.handler === 'vide');
  if (!vt?.samples[0]?.description?.hvcC) return null;
  const video = videoTrack(file, pages.size);
  const audio = file.moov.traks.find(t => t.mdia.hdlr.handler === 'soun');
  const samples = audio?.samples;
  const desc = samples?.[0]?.description;
  if (!samples?.length || desc.type !== 'mp4a') throw Error('找不到可播放的 AAC 音轨');
  const type = 'audio/mp4; codecs="' + desc.getCodec() + '"';
  const scale = audio.mdia.mdhd.timescale;
  const edits = audio.edts?.elst?.entries || [];
  const playable = edits.filter(e => e.media_time >= 0);
  if (playable.length > 1 || playable.some(e => e.media_rate_integer !== 1 || e.media_rate_fraction)) {
    throw Error('暂不支持多段或变速音频');
  }
  const lead = (edits[0]?.media_time === -1 ? edits[0].segment_duration : 0) / file.moov.mvhd.timescale;
  const offset = lead - (playable[0]?.media_time || 0) / scale;
  // Apply the edit once through SourceBuffer.timestampOffset, not a second
  // time through a browser-specific interpretation of elst in a fragment.
  audio.boxes = audio.boxes.filter(b => b.type !== 'edts');
  const id = audio.tkhd.track_id;
  const duration = file.moov.mvhd.duration / file.moov.mvhd.timescale;
  if (!(duration > 0 && Number.isFinite(duration))) throw Error('MP4 时长无效');
  const starts = [], cuts = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const pts = s.dts / scale + offset;
    if (s.description !== desc || s.size < 1 || s.offset < 0 || s.offset + s.size > pages.size) {
      throw Error('音频样本索引无效');
    }
    if (!s.duration && i === samples.length - 1) s.duration = samples[i-1]?.duration || 1024;
    if (i === 0 || pts >= starts.at(-1) + 1) {
      starts.push(pts);
      cuts.push(i);
    }
  }
  cuts.push(samples.length);
  file.setSegmentOptions(id, null, { nbSamples: 48, rapAlignment: false });
  const init = file.initializeSegmentation().buffer;
  async function fragment(index) {
    const from = cuts[index], end = cuts[index+1];
    if (from == null || end == null) throw Error('音频分段无效');
    try {
      for (let i = from; i < end; i++) {
        const s = samples[i];
        s.data = new Uint8Array(await pages.read(s.offset, s.size));
        s.alreadyRead = s.size;
      }
      return file.createFragment(id, from, end - 1).buffer;
    } finally {
      for (let i = from; i < end; i++) {
        samples[i].data = null;
        samples[i].alreadyRead = 0;
      }
    }
  }
  return { video, info: { type, duration, offset, starts, init }, fragment };
}
