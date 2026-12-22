// Native AVC decoding, with a bounded MediaSource buffer per playback. Distinct
// session URLs must never be reused just to make a browser's media cache smaller.
import { createFile } from "./vendor/mp4box.mjs";
import { MediaPages } from "./source.mjs";

function describe(track, movieScale, size) {
  const samples = track.samples,
    desc = samples?.[0]?.description;
  const scale = track.mdia.mdhd.timescale,
    video = track.mdia.hdlr.handler === "vide";
  if (!desc || !scale || !(video ? desc.avcC : desc.type === "mp4a")) return;
  const mime =
    (video ? "video" : "audio") + '/mp4; codecs="' + desc.getCodec() + '"';
  if (!MediaSource.isTypeSupported(mime)) return;
  const edits = track.edts?.elst?.entries || [];
  const playable = edits.filter((e) => e.media_time >= 0);
  if (
    edits.length > 2 ||
    playable.length > 1 ||
    edits.some((e) => e.media_rate_integer !== 1 || e.media_rate_fraction)
  )
    return;
  const lead =
    edits[0]?.media_time === -1 ? edits[0].segment_duration / movieScale : 0;
  const offset = lead - (playable[0]?.media_time || 0) / scale;
  if (!Number.isFinite(offset)) return;
  let chunkBytes = 0;
  const cuts = [],
    starts = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (
      s.description !== desc ||
      s.size < 1 ||
      s.offset < 0 ||
      s.offset + s.size > size
    )
      return;
    const time = s.cts / scale + offset;
    if (!i || (video ? s.is_sync : time >= starts.at(-1) + 1)) {
      if (i && time <= starts.at(-1)) return;
      chunkBytes = 0;
      starts.push(time);
      cuts.push(i);
    }
    chunkBytes += s.size;
    // Avoid retaining a whole sparse-keyframe movie in one MSE segment.
    if (chunkBytes > 8 * 1024 * 1024 || time - starts.at(-1) > 12) return;
  }
  cuts.push(samples.length);
  track.boxes = track.boxes.filter((b) => b.type !== "edts");
  return { id: track.tkhd.track_id, mime, samples, offset, starts, cuts };
}

async function segment(file, pages, t, n, signal) {
  const first = t.cuts[n],
    end = t.cuts[n + 1];
  try {
    for (let i = first; i < end; i++) {
      signal.throwIfAborted();
      const s = t.samples[i];
      s.data = new Uint8Array(await pages.read(s.offset, s.size));
      s.alreadyRead = s.size;
    }
    signal.throwIfAborted();
    return file.createFragment(t.id, first, end - 1).buffer;
  } finally {
    for (let i = first; i < end; i++) {
      t.samples[i].data = null;
      t.samples[i].alreadyRead = 0;
    }
  }
}

export { preload } from "./source.mjs";
export async function attachNative(v, url, signal, report, seed, stage) {
  signal.throwIfAborted();
  const pages = new MediaPages(url, signal, seed, stage),
    options = { signal };
  let source,
    objectURL,
    stopped = false;
  function dispose() {
    stopped = true;
    pages.pages.clear();
    pages.cancelPending();
    // Release both native tracks before the next episode allocates
    // a new MediaSource. An in-flight append can already be detached.
    if (source && source.readyState !== "closed") {
      for (const buffer of Array.from(source.sourceBuffers)) {
        try {
          source.removeSourceBuffer(buffer);
        } catch {}
      }
    }
    if (objectURL) URL.revokeObjectURL(objectURL);
    objectURL = null;
  }
  signal.addEventListener("abort", dispose, { once: true });
  const file = createFile(false);
  let tracks, duration, init;
  try {
    const metadata = await pages.metadata();
    signal.throwIfAborted();
    metadata.fileStart = 0;
    file.appendBuffer(metadata);
    file.flush();
    const movie = file.moov;
    const scale = movie.mvhd.timescale;
    duration = movie.mvhd.duration / scale;
    if (!Number.isFinite(duration) || duration <= 0) throw Error("duration");
    tracks = ["vide", "soun"].map((kind) => {
      const group = movie.traks.filter((t) => t.mdia.hdlr.handler === kind);
      if (group.length !== 1) throw Error("track count");
      const t = describe(group[0], scale, pages.size);
      if (!t) throw Error("track type");
      file.setSegmentOptions(t.id, null, {
        nbSamples: 48,
        rapAlignment: false,
      });
      return t;
    });
    init = file.initializeSegmentation("per-track");
  } catch (e) {
    dispose();
    if (e.kind === "network" || signal.aborted) throw e;
    // A container unsupported by the remuxer may still play via direct src.
    return false;
  }
  source = new MediaSource();
  function failure(err) {
    if (stopped) return;
    dispose();
    report(err);
  }
  function finish() {
    if (
      source.readyState === "open" &&
      tracks.every(
        (t) =>
          t.buffer &&
          !t.buffer.updating &&
          !t.busy &&
          t.loaded.has(t.starts.length - 1),
      )
    ) {
      source.endOfStream();
    }
  }
  function pump(t) {
    if (
      stopped ||
      t.busy ||
      !t.buffer ||
      t.buffer.updating ||
      source.readyState === "closed"
    )
      return;
    const time = v.currentTime;
    const first = Math.max(
      0,
      t.starts.findLastIndex((x) => x <= time),
    );
    try {
      // Evict old groups only on keyframe boundaries. A seek into a gap
      // reuses the original sample index and restarts at its preceding key.
      const expired =
        first > 0 ? t.starts.findLastIndex((x) => x <= time - 15) : -1;
      if (expired > 0 && [...t.loaded].some((i) => i < expired)) {
        for (const i of t.loaded) if (i < expired) t.loaded.delete(i);
        t.buffer.remove(0, t.starts[expired]);
        return;
      }
      const future = t.starts.findIndex((x) => x > time + 18);
      if (future > first && [...t.loaded].some((i) => i >= future)) {
        for (const i of t.loaded) if (i >= future) t.loaded.delete(i);
        t.buffer.remove(t.starts[future], Infinity);
        return;
      }
      for (
        let n = first;
        n < t.starts.length && (n === first || t.starts[n] < time + 6);
        n++
      ) {
        if (v.dataset?.standby && n > first) break;
        if (t.loaded.has(n)) continue;
        t.busy = true;
        segment(file, pages, t, n, signal)
          .then((bytes) => {
            if (stopped) return;
            t.busy = false;
            t.buffer.appendBuffer(bytes);
            t.loaded.add(n);
          })
          .catch(failure);
        return;
      }
      if (time >= duration - 6) finish();
    } catch (e) {
      failure(e);
    }
  }
  function update() {
    for (const t of tracks) pump(t);
  }
  source.addEventListener(
    "sourceopen",
    () => {
      try {
        source.duration = duration;
        for (const t of tracks) {
          const buf = (t.buffer = source.addSourceBuffer(t.mime));
          t.loaded = new Set();
          buf.timestampOffset = t.offset;
          buf.addEventListener("updateend", () => pump(t), options);
          buf.addEventListener(
            "error",
            () => failure(Error("分段媒体解码失败")),
            options,
          );
          buf.appendBuffer(init.find((s) => s.id === t.id).buffer);
        }
      } catch (e) {
        failure(e);
      }
    },
    { once: true, signal },
  );
  v.addEventListener("activated", update, options);
  v.addEventListener("timeupdate", update, options);
  v.addEventListener("seeking", update, options);
  v.src = objectURL = URL.createObjectURL(source);
  return true;
}
