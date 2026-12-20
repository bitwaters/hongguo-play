'use strict';

// A producer publishes only a contiguous, readable prefix. A range request
// for later bytes sleeps until the producer arrives or the client goes away.
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const Mp4 = require('../core/mp4');
const Spade = require('../core/spade');

class GrowingFile {
  constructor(file, size) {
    this.file = file;
    this.size = size;
    this.available = 0;
    this.finished = false;
    this.waiters = new Set();
  }

  wait(position, signal) {
    if (this.error) return Promise.reject(this.error);
    if (position < this.available) return Promise.resolve();
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const notify = () => {
        if (position >= this.available && !this.error && !signal.aborted) return;
        signal.removeEventListener('abort', notify);
        this.waiters.delete(notify);
        if (this.error || signal.aborted) reject(this.error || signal.reason);
        else resolve();
      };
      this.waiters.add(notify);
      signal.addEventListener('abort', notify, { once: true });
    });
  }

  publish(count) {
    if (count < this.available || count > this.size) throw Error('视频流长度不符');
    this.available = count;
    for (const notify of this.waiters) notify();
  }

  fail(error) {
    this.error = error;
    for (const notify of this.waiters) notify();
  }
}

function writeAll(fd, data, pos) {
  let offset = 0;
  while (offset < data.length) {
    const n = fs.writeSync(fd, data, offset, data.length - offset, pos + offset);
    if (!n) throw Error('缓存写入失败');
    offset += n;
  }
}

// Process each indexed sample only when its entire extent has been written.
// Preserve the offline reader's validation, track order and transformation.
function prepare(input, temp, raw, size, track) {
  let header;
  try { header = Mp4.stripHeader(raw, temp, size); } catch { return null; }
  if (!header) return null;
  const store = new Mp4.RafStore(input, 256 * 1024);
  const moov = store.read(header.moovStart, header.moovEnd - header.moovStart);
  const { tracks } = Mp4.analyzeEncryptedTracks(new Mp4.ByteView(moov, header.moovStart));
  const video = tracks.find(t => t.handler === 'vide');
  if (!video) return null;
  for (const t of tracks) {
    let end = header.input;
    for (let i = 0; i < t.sampleCount; i++) {
      if (t.offsets[i] < end || !Number.isSafeInteger(t.offsets[i] + t.sizes[i])) return null;
      end = t.offsets[i] + t.sizes[i];
      if (end > size) return null;
    }
  }
  const { key } = Spade.spadeToKey(track.spadeA, 0);
  if (!Spade.isValidKey(key)) throw Error('视频准备失败');
  const probe = Math.min(2, video.sampleCount - 1);
  const threshold = video.offsets[probe] + video.sizes[probe];
  const cursors = tracks.map(t => ({ t, next: 0 }));
  const checks = Mp4.pickProbeIndices(video);
  let ready = false;
  let copied = header.input;
  return {
    size: header.size,
    advance(received, fd) {
      if (received < threshold) return 0;
      if (!ready) {
        const iv = Mp4.verifyVideoIv(store, video, key, Mp4.trackBaseIvCandidates(video));
        if (!iv) throw Error('视频样本校验失败');
        for (const c of cursors) c.iv = c.t === video ? iv : Mp4.trackBaseIvCandidates(c.t)[0] || iv;
        ready = true;
      }
      let safe = received;
      for (const c of cursors) {
        const { t, next, iv } = c;
        let end = next;
        while (end < t.sampleCount && t.offsets[end] + t.sizes[end] <= received) end++;
        if (end > next) Mp4.decryptTrack(store, t, key, iv, next, end);
        // verifyVideoIv can only see probes already received at startup.
        // Check the remaining probes before exposing their decrypted bytes.
        if (t === video) {
          for (const i of checks) {
            if (i < next || i >= end) continue;
            const data = store.read(t.offsets[i], t.sizes[i]);
            if (!Mp4.avccSelfOk(data, data.length)) throw Error('视频样本校验失败');
          }
        }
        c.next = end;
        if (end < t.sampleCount) safe = Math.min(safe, t.offsets[end]);
      }
      const delta = header.input - header.output;
      while (copied < safe) {
        const n = Math.min(256 * 1024, safe - copied);
        writeAll(fd, store.read(copied, n), copied - delta);
        copied += n;
      }
      return copied - delta;
    },
  };
}

// Read only the box headers. Return null for unknown/incompatible layouts,
// false while waiting, true when the entire fast-start index is available.
function headerReady(fd, received, total) {
  const read = new Mp4.FileHeadReader(fd);
  let pos = 0;
  for (let i = 0; i < 128; i++) {
    if (pos > 16 * 1024 * 1024) return null;
    if (pos + 8 > received) return false;
    const b = read(pos, 8);
    const size = b.readUInt32BE(0);
    if (size < 8 || pos + size > total) return null;
    if (b.toString('latin1',4,8) === 'mdat') return pos + size === total ? true : null;
    pos += size;
  }
  return null;
}

async function produce(track, paths, notify, fallback, controls) {
  const response = await controls.open(track, {
    headers: { 'user-agent': 'Mozilla/5.0', 'accept-encoding': 'identity' },
    signal: controls.signal, redirect: "error",
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw Error('下载失败 HTTP ' + response.status);
  }
  const size = Number(response.headers.get('content-length'));
  const known = Number.isSafeInteger(size) && size > 0 &&
    (response.headers.get('content-encoding') || 'identity') === 'identity';
  if (known && track.track.bytes && size !== track.track.bytes) {
    await response.body.cancel();
    throw Object.assign(new Error("Source size changed"), { code: "MEDIA_CHANGED" });
  }
  const temp = paths.out + '.' + randomUUID() + '.part';
  const raw = temp + '.raw.part';
  let output, input, growing, transform, announced = false;
  let received = 0;
  let probe = known && track.encrypt;
  const close = () => {
    if (input != null) { fs.closeSync(input); input = null; }
    if (output != null) { fs.closeSync(output); output = null; }
  };
  try {
    controls.start(known ? size : 0);
    if (track.encrypt) input = fs.openSync(raw,'wx+');
    else {
      output = fs.openSync(temp,'wx');
      if (known) growing = new GrowingFile(temp,size);
    }
    for await (const chunk of response.body) {
      controls.signal.throwIfAborted();
      controls.account(received + chunk.length,chunk.length);
      writeAll(input ?? output, chunk, received);
      received += chunk.length;
      if (probe) {
        const state = headerReady(input, received, size);
        if (state !== false) {
          probe = false;
          if (state) transform = prepare(input, temp, raw, size, track);
          if (transform) {
            output = fs.openSync(temp, 'r+');
            growing = new GrowingFile(temp, transform.size);
          }
        }
      }
      if (growing) {
        growing.publish(transform ? transform.advance(received, output) : received);
        if (growing.available && !announced) {
          announced = true;
          notify(growing);
        }
      }
    }
    close();
    if (!received || (known && received !== size)) throw Error('视频下载不完整');
    if (track.encrypt && !transform) {
      // Layouts without a complete leading index retain the offline path.
      return await fallback(raw);
    }
    if (growing && growing.available !== growing.size) throw Error('视频处理不完整');
    const dest = track.encrypt ? paths.play : paths.out;
    controls.validate(temp);
    controls.signal.throwIfAborted();
    fs.renameSync(temp, dest);
    if (growing) {
      growing.file = dest;
      growing.finished = true;
    }
    return dest;
  } catch (error) {
    // A reservation or temporary-file error can happen before iteration
    // takes ownership of the response. Release the route even on that path.
    await response.body.cancel().catch(() => {});
    growing?.fail(error);
    throw error;
  } finally {
    close();
    for (const f of [raw,temp]) {
      try { fs.unlinkSync(f); } catch { /* already published or absent */ }
    }
  }
}

module.exports = { GrowingFile, produce };
