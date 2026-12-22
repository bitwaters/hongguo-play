import { HEVCDecoder } from './vendor/hevcjs.mjs';
import loadDecoder from './vendor/hevc-decode.mjs';
import { bitmapRenderer } from './bitmap.mjs';
import { annexB, displayTimeline, openTracks, keyBefore, sampleAnnexB } from './demux.mjs';

import { MediaPages } from './source.mjs';
const decoderOptions = {
  wasmBinaryUrl: new URL('./vendor/hevc-decode.wasm', import.meta.url).href,
};
// Use the decoder's factory hook so startup and seeks share this Worker's
// module instance, including when the source files are bundled for release.
self.HEVCDecoderModule = loadDecoder;

const pool = [];
const bitmap = self.VideoFrame ? null : bitmapRenderer();
let pages, track, fragment, decoder, timeline, cursor, target;
let epoch = 0, credit = 0, scheduled = false, flushed = false;
let pending = [];

let supplyModule;
const moduleReady = new Promise(resolve => { supplyModule = resolve; });
const stage = name => postMessage({type: 'stage', name});
async function open(url, parallel, seed) {
  stage('workerMs');
  pages = new MediaPages(url, undefined, seed);
  // This worker exists only on the HEVC software path. Share the same module
  // promise with HEVCDecoder.create while fetching the first media page.
  if (!parallel) supplyModule();
  moduleReady.then(module => loadDecoder(module ? {
    instantiateWasm(imports, receive) {
      const instance = new WebAssembly.Instance(module, imports);
      receive(instance, module);
      return instance.exports;
    },
  } : {locateFile:()=>decoderOptions.wasmBinaryUrl})).then(() => stage('decoderMs'), fail);
  const tracks = await openTracks(pages);
  if (!tracks) return postMessage({ type: 'native' });
  stage('indexMs');
  track = tracks.video;
  fragment = tracks.fragment;
  postMessage({ type: 'ready', audio: tracks.info }, [tracks.info.init]);
}

async function audio(index) {
  const buffer = await fragment(index);
  postMessage({ type: 'audio', index, buffer }, [buffer]);
}

function release() {
  decoder?.destroy();
  decoder = null;
  pending = [];
}

async function seek(data) {
  epoch = data.epoch;
  release();
  // A second seek may arrive during the initial WASM download.
  await moduleReady;
  if (data.epoch !== epoch) return;
  const next = await HEVCDecoder.create(decoderOptions).catch(() => {
    throw Error('无法加载 hevc.js 解码器，请检查网络与浏览器的 WebAssembly 支持');
  });
  if (data.epoch !== epoch) {
    next.destroy();
    return;
  }
  decoder = next;
  decoder.acquireI420 = size => {
    const buffer = pool.pop();
    return buffer?.length === size ? buffer : new Uint8Array(size);
  };
  target = data.target;
  credit = data.credit;
  cursor = keyBefore(track.frames, target);
  timeline = displayTimeline(track.frames, cursor);
  flushed = false;
  if (track.headers.length) decoder.feed(annexB(track.headers));
}

function output(picture) {
  const { pts, duration } = timeline.take(picture);
  if (pts + duration <= target) return;
  const { width, height, packed, chromaWidth, chromaHeight, bitDepth } = picture;
  if (bitDepth !== 8 || chromaWidth !== Math.ceil(width / 2) || chromaHeight !== Math.ceil(height / 2)) {
    throw Error('软解仅支持 8 位 4:2:0 视频');
  }
  const frame = bitmap ? bitmap(packed, width, height) : new VideoFrame(packed, {
    format: 'I420', timestamp: pts, duration, codedWidth: width, codedHeight: height,
    colorSpace: { matrix: 'bt709', fullRange: false },
  });
  credit--;
  postMessage({ type: 'frame', epoch, frame, pts, duration }, [frame]);
}

async function step(current) {
  if (!pending.length) {
    if (cursor < track.frames.length) {
      const sample = track.frames[cursor++];
      const bytes = await pages.read(sample.offset, sample.size);
      if (current !== epoch || !decoder) return;
      decoder.feed(sampleAnnexB(bytes, { offset: 0, size: sample.size }, track.lengthBytes));
      pending = decoder.drain();
    } else {
      pending = decoder.flush();
      flushed = true;
    }
    timeline.suppress(decoder.takeSuppressedPictures());
  }
  // A single drain or flush can yield several pictures. Do not exceed the
  // player's queue limit even at the end of a group of pictures.
  while (pending.length && credit > 0) {
    const picture = pending.shift();
    output(picture);
    // Both render paths snapshot the buffer. Keep at most two for subsequent drains.
    if (picture.packed && pool.length < 2) pool.push(picture.packed);
  }
  if (flushed && !pending.length) {
    if (!timeline.complete()) throw Error('HEVC 画面与视频时间轴不匹配');
    release();
    postMessage({ type: 'end', epoch });
  }
}

function fail(error) {
  release();
  postMessage({ type: 'error', kind: error.kind, http:error.http, retry:error.retry, message: error.message || '视频软解失败' });
}

// Allow a new seek to interrupt a long keyframe preroll.
function schedule() {
  if (scheduled || !decoder || credit <= 0) return;
  scheduled = true;
  setTimeout(async () => {
    const current = epoch;
    try {
      const until = performance.now() + 45;
      while (decoder && current === epoch && credit > 0 && performance.now() < until) await step(current);
    } catch (error) {
      if (current === epoch) fail(error);
    } finally {
      scheduled = false;
      schedule();
    }
  }, 0);
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'module') return supplyModule(data.module);
    if (data.type === 'open') return await open(data.url, data.parallel, data.seed);
    if (data.type === 'audio') return await audio(data.index);
    if (data.type === 'seek') await seek(data);
    if (data.type === 'credit' && data.epoch === epoch) credit += data.count;
    schedule();
  } catch (error) {
    if (data.type !== 'seek' || data.epoch === epoch) fail(error);
  }
};
