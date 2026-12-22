// One outstanding fragment per Worker. A seek into a gap must request audio
// on 'seeking': the element cannot emit 'seeked' until that gap is filled.
export function attachAudio(video, worker, info, signal, fail) {
  if (!MediaSource.isTypeSupported(info.type)) throw Error('浏览器不支持本集的 AAC 分段播放');
  const { starts, duration } = info;
  const source = new MediaSource();
  const url = URL.createObjectURL(source);
  const loaded = new Set();
  const options = { signal };
  let buffer, requested = null, appending = null;
  let expired = 0;
  function pump() {
    if (signal.aborted || !buffer || buffer.updating || requested !== null) return;
    try {
      const time = video.currentTime;
      const first = Math.max(0, starts.findLastIndex(t => t <= time));
      if (time > expired + 40) {
        expired = Math.max(0, starts[first - 30] || 0);
        if (expired > 0) {
          for (const index of loaded) if (starts[index] < expired) loaded.delete(index);
          buffer.remove(0, expired);
          return;
        }
      }
      for (let i = first; i < starts.length && starts[i] < time + 5; i++) {
        if (video.dataset?.standby && i > first) break;
        if (loaded.has(i)) continue;
        requested = i;
        worker.postMessage({ type: 'audio', index: i });
        return;
      }
      if (loaded.has(starts.length - 1) && time > duration - 5 && source.readyState === 'open') {
        source.endOfStream();
      }
    } catch (e) { fail(e.message); }
  }

  source.addEventListener('sourceopen', () => {
    if (buffer) return;
    try {
      source.duration = duration;
      buffer = source.addSourceBuffer(info.type);
      buffer.timestampOffset = info.offset;
      buffer.addEventListener('error', () => fail('浏览器无法解码本集音频'), options);
      buffer.addEventListener('updateend', () => {
        if (appending !== null) loaded.add(appending);
        appending = null;
        pump();
      }, options);
      buffer.appendBuffer(info.init);
    } catch (e) { fail(e.message); }
  }, options);
  video.addEventListener('activated', pump, options);
  video.addEventListener('timeupdate', pump, options);
  video.addEventListener('seeking', pump, options);
  signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
  video.src = url;
  return ({ index, buffer: bytes }) => {
    if (signal.aborted || index !== requested) return;
    requested = null;
    appending = index;
    buffer.appendBuffer(bytes);
  };
}
