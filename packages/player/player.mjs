// AAC stays in the media element. Its currentTime is the only playback clock.
// A bounded queue keeps decoding off the UI thread and caps memory on pause.
import { attachAudio } from './audio.mjs';
// RGBA bitmaps use more memory than the original I420 frames.
const CAPACITY = globalThis.VideoFrame ? 12 : 6;
const START_FRAMES = 5;
const EARLY_US = 5000;
// Use a spare refresh to present the previous frame when it is still within the A/V budget.
const MAX_LAG_US = 32500;

// One compiled module per page. Each worker still owns its instance, memory,
// frame queue and lifetime. Never fetch the decoder on the native path.
let compiled;
function compileDecoder() {
  if (!compiled) {
    const url = new URL('./vendor/hevc-decode.wasm', import.meta.url);
    compiled = fetch(url).then(async response => {
      if (!response.ok) throw Error('无法加载 HEVC 解码器');
      if (WebAssembly.compileStreaming && response.headers.get('content-type')?.split(';')[0] === 'application/wasm')
        return WebAssembly.compileStreaming(response);
      return WebAssembly.compile(await response.arrayBuffer());
    }).catch(error => { compiled = undefined; throw error; });
  }
  return compiled;
}

export function startSoftwareVideo(video, canvas, resume, status, fail, url, native, measure = () => {}, seed) {
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw Error('浏览器不支持 Canvas');
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const queue = [];
  let decoded = 0;
  let ready = false, done = false, waiting = true, stopped = false;
  let appendAudio;
  let converting = false, staging, pixels, surface;
  let renderMs = 3;
  let direct = typeof OffscreenCanvas === 'undefined';
  let epoch = 0, raf = 0, lastEnd = -1;
  const previous = { controls: video.controlsList?.value, pip: video.disablePictureInPicture };
  video.controlsList?.add('nofullscreen');
  video.disablePictureInPicture = true;
  video.parentElement.classList.add('is-soft');
  canvas.hidden = false;

  function release() {
    for (const frame of queue) frame.close();
    queue.length = 0;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    controller.abort();
    cancelAnimationFrame(raf);
    worker.terminate();
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (staging) staging.width = staging.height = 1;
    staging = surface = pixels = null;
    release();
    canvas.hidden = true;
    canvas.width = canvas.height = 1;
    video.parentElement.classList.remove('is-soft');
    if (video.controlsList) video.controlsList.value = previous.controls;
    video.disablePictureInPicture = previous.pip;
  }

  function error(message, kind) {
    if (stopped) return;
    stop();
    fail(message, kind);
  }

  function buffer(label) {
    if (!waiting) resume = !video.paused;
    waiting = true;
    video.pause();
    status(label);
  }

  function seek() {
    if (!ready) return;
    buffer('定位画面…');
    epoch++;
    done = false;
    lastEnd = -1;
    release();
    worker.postMessage({ type: 'seek', epoch, target: Math.round(video.currentTime * 1e6), credit: video.dataset?.standby ? START_FRAMES : CAPACITY });
  }

  // Chromium can retain a distinct RGB surface for every drawImage(VideoFrame).
  // Convert into one reusable staging surface and scale only at presentation.
  async function draw(frame, width, height, current) {
    if (!direct && frame.copyTo) {
      const w = frame.displayWidth, h = frame.displayHeight;
      if (!staging || staging.width !== w || staging.height !== h) {
        staging = new OffscreenCanvas(w, h);
        surface = staging.getContext('2d', { alpha: false, willReadFrequently: true });
        pixels = new ImageData(w, h);
      }
      try {
        await frame.copyTo(pixels.data, { format: 'RGBA' });
      } catch {
        // Some implementations support only a copy in the original format.
        direct = true;
      }
      if (stopped || epoch !== current) return;
      if (!direct) {
        surface.putImageData(pixels, 0, 0);
        staging.timestamp = frame.timestamp;
        ctx.drawImage(staging, 0, 0, width, height);
        return;
      }
    }
    ctx.drawImage(frame, 0, 0, width, height);
  }

  function paint(time) {
    let count = 0;
    // Skip obsolete pictures after main-thread stalls. Never advance a frame
    // merely because the decoder has finished early.
    // Choose a frame for the anticipated canvas submission, not the start of copying.
    // Bound the adjustment so temporary main-thread stalls cannot force a leap.
    const predicted = time + (video.paused ? 0 : Math.min(10000, renderMs * video.playbackRate * 1000));
    while (count < queue.length && queue[count].timestamp <= predicted + EARLY_US) count++;
    if (count === 0) return;
    if (count > 1 && predicted - queue[count - 2].timestamp <= MAX_LAG_US) count--;
    const frame = queue[count - 1];
    const scale = Math.min(1, devicePixelRatio * Math.min(
      canvas.clientWidth / frame.displayWidth, canvas.clientHeight / frame.displayHeight));
    const width = Math.max(1, Math.round(frame.displayWidth * scale));
    const height = Math.max(1, Math.round(frame.displayHeight * scale));
    if (width !== canvas.width || height !== canvas.height) {
      canvas.width = width;
      canvas.height = height;
    }
    const current = epoch;
    lastEnd = frame.timestamp + frame.duration;
    for (const used of queue.splice(0, count - 1)) used.close();
    queue.shift();
    converting = true;
    const started = performance.now();
    draw(frame, width, height, current).then(() => {
      renderMs = .8 * renderMs + .2 * Math.min(12, performance.now()-started);
      if (!stopped && epoch === current) measure({type:'frame',pts:frame.timestamp,missed:count-1});
    }).catch(() => {
      if (!stopped && current === epoch) error('画面绘制失败');
    }).finally(() => {
      frame.close();
      converting = false;
      if (!stopped && epoch === current) worker.postMessage({ type: 'credit', epoch, count });
    });
  }

  function tick() {
    if (stopped) return;
    raf = requestAnimationFrame(tick);
    if (converting || !ready || !epoch || video.seeking || video.ended || video.readyState < 2) return;
    const time = Math.round(video.currentTime * 1e6);
    if (waiting && !done && queue.length < START_FRAMES) return;
    if (!waiting && !video.paused && !done && !queue.length && time > lastEnd + 40000) {
      buffer('正在缓冲画面…');
      return;
    }
    try { paint(time); } catch { error('画面绘制失败'); return; }
    if (waiting) {
      waiting = false;
      status('');
      if (resume) {
        const current = epoch;
        video.play().catch(() => {
          if (!stopped && epoch === current && !waiting) status('点击播放继续');
        });
      }
    }
  }

  // Background tabs may suppress rAF for seconds while AAC keeps playing.
  // Reuse the active Worker and reader. Discard stale video frames and start
  // decoding at the keyframe preceding the current audio sample.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || stopped || waiting || !ready || video.seeking ||
        video.paused || video.ended || lastEnd < 0) return;
    if (video.currentTime * 1e6 - lastEnd > 100000) seek();
  }, options);
  video.addEventListener('loadeddata', () => measure({type:'stage',name:'audioMs'}), options);
  video.addEventListener('seeking', seek, options);
  // While paused on the prepared frame only five queued frames are
  // needed. Restore the normal playback window after the handoff.
  if (video.dataset?.standby) video.addEventListener('activated', () => {
    if (!stopped && CAPACITY > START_FRAMES)
      worker.postMessage({type:'credit', epoch, count:CAPACITY - START_FRAMES});
  }, {signal:controller.signal,once:true});
  video.addEventListener('play', () => {
    if (waiting) { resume = true; video.pause(); }
    else status('');
  }, options);
  worker.onerror = () => error('无法加载 HEVC 解码器');
  worker.onmessage = ({ data }) => {
    if (stopped) { data.frame?.close(); return; }
    if (data.type === 'rate' || data.type === 'stage') { measure(data); return; }
    if (data.type === 'progress') {
      if (!ready) measure({type:'stage',name:'rangeMs'});
      measure(data);
      return;
    }
    if (data.type === 'error') { error(data.message, data.kind==='network'?{http:data.http||502,retry:data.retry||0}:undefined); return; }
    if (data.type === 'native') {
      stop();
      native();
      return;
    }
    if (data.type === 'audio' || data.type === 'ready') {
      try {
        if (data.type === 'audio') return appendAudio(data);
        if (data.audio) appendAudio = attachAudio(video, worker, data.audio, controller.signal, error);
      } catch (e) { error(e.message); return; }
      ready = true;
      seek();
      return;
    }
    if (data.epoch !== epoch) { data.frame?.close(); return; }
    if (data.type === 'frame') {
      const frame = data.frame;
      if (frame.timestamp === undefined) {
        frame.timestamp = data.pts;
        frame.duration = data.duration;
        frame.displayWidth = frame.width;
        frame.displayHeight = frame.height;
      }
      queue.push(frame);
      decoded++;
      if (decoded === 1 || decoded === START_FRAMES)
        measure({type:'stage',name:decoded === 1 ? 'firstDecodedMs' : 'fifthDecodedMs'});
    }
    if (data.type === 'end') {
      done = true;
      if (!queue.length && lastEnd < 0 && video.duration - video.currentTime > 0.1) error('没有可显示的视频帧');
    }
  };
  const parallel = typeof __PARALLEL_DECODER__ !== 'undefined' && __PARALLEL_DECODER__;
  worker.postMessage({ type: 'open', parallel, seed, url: url || video.currentSrc || video.src });
  if (parallel) {
    compileDecoder().then(module => {
      if (!stopped) worker.postMessage({ type: 'module', module });
    }).catch(e => {
      if (stopped) return;
      // Old runtimes may support Worker and WASM but not cloning modules.
      if (e.name === 'DataCloneError') worker.postMessage({ type: 'module' });
      else error('无法加载 HEVC 解码器');
    });
  }
  raf = requestAnimationFrame(tick);
  return stop;
}
