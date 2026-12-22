// Both tracks read the same aligned pages. A pending read also occupies one
// slot so concurrent AAC and HEVC misses share the same network request.
export const PAGE = 256 * 1024;
const MAX_PAGES = 16;
const MAX_BOX = 16 * 1024 * 1024;

export class MediaPages {
  constructor(url, signal, seed, stage) {
    this.signal = signal;
    this.url = url;
    this.pages = new Map();
    this.size = null;
    this.etag = null;
    this.pending = new Map();
    this.serial = 0;
    this.failure = null;
    this.stage = stage;
    if (seed && seed.url === url && seed.etag && seed.size > 0) {
      this.size = seed.size;
      this.etag = seed.etag;
      this.tailPage = seed.tailPage;
      this.pages = new Map(seed.pages);
    }
    signal?.addEventListener('abort', () => this.cancelPending(), {once:true});
  }

  async fetchPage(start, slot) {
    const signal = slot.ctrl.signal;
    const serial = ++this.serial;
    const end = Math.min(start + PAGE, this.size ?? Infinity) - 1;
    const started = performance.now();
    const response = await fetch(this.url, { headers: { Range: 'bytes=' + start + '-' + end }, signal });
    if (response.status !== 206) {
      const error = await (response.headers.get('content-type')?.includes('application/json')
        ? response.json().catch(()=>null) : response.body?.cancel());
      const delay=Math.max(Number(response.headers.get('retry-after'))*1000||0,Number(error?.retryAfterMs)||0);
      throw Object.assign(Error(error?.reason||'媒体读取失败'), {kind:'network',http:response.status,retry:delay});
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range'));
    const size = Number(range?.[3]);
    const etag = response.headers.get('etag');
    if (!range || !Number.isSafeInteger(size) || size <= start ||
        Number(range[1]) !== start || Number(range[2]) !== Math.min(end, size - 1) ||
        (this.size !== null && (this.size !== size || this.etag !== etag))) {
      await response.body?.cancel();
      throw Object.assign(Error('视频分段无效或文件已变化'),{kind:'network',http:410});
    }
    this.size = size;
    this.etag = etag;
    const length = Number(range[2]) + 1 - start;
    const data = new Uint8Array(length);
    const reader = response.body.getReader();
    const worker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value.byteLength) continue;
        if (value.byteLength > length - slot.received) throw Error('媒体分段超出请求范围');
        if (!this.sawBytes) { this.sawBytes = true; this.stage?.('rangeMs'); }
        data.set(value, slot.received);
        slot.received += value.byteLength;
        // Report bytes consumed by this reader, even if the range is later cancelled.
        // Do not sample throughput until the entire response has been validated.
        if (worker) postMessage({ type: 'progress', serial, start, received: slot.received, size, length });
        if (slot.received < length) {
          slot.data = data;
          for (const wake of slot.waiting) wake();
          slot.waiting.clear();
        }
      }
      if (slot.received !== length) throw Error('视频分段未传输完整');
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      reader.releaseLock();
    }
    const ms = performance.now() - started;
    if (ms>0 && worker) postMessage({type:"rate", bps:data.length * 8000 / ms});
    return data;
  }

  page(start, need = PAGE) {
    if (this.signal?.aborted) return Promise.reject(this.signal.reason);
    if (this.failure) return Promise.reject(this.failure);
    if (this.pages.has(start)) {
      const hit = this.pages.get(start);
      this.pages.delete(start);
      this.pages.set(start, hit);
      return Promise.resolve(hit);
    }
    let slot = this.pending.get(start);
    if (!slot) {
      slot = { ctrl: new AbortController(), received: 0, waiting: new Set() };
      this.pending.set(start, slot);
      slot.promise = this.fetchPage(start, slot).then(data => {
        if (this.pending.get(start) === slot) {
          this.pages.set(start, data);
          if (this.pages.size > MAX_PAGES) {
            // A tail index may have brought in the last page before playback.
            // Keep that page within the same budget until the track reaches it.
            const keys = this.pages.keys();
            const first = keys.next().value;
            this.pages.delete(first === this.tailPage ? keys.next().value : first);
          }
        }
        return data;
      }).catch(error => {
        error.kind ||= 'network';
        // If only prefix consumers were active, surface a late transfer error
        // on the next read instead of silently fetching the same range again.
        if (this.pending.get(start) === slot && !slot.ctrl.signal.aborted) this.failure = error;
        throw error;
      }).finally(() => {
        slot.done = true;
        if (this.pending.get(start) === slot) this.pending.delete(start);
        for (const wake of slot.waiting) wake();
        slot.waiting.clear();
      });
      // A consumer may already have read the prefix when the tail fails.
      // Preserve the rejected promise for waiting readers, including short reads.
      slot.promise.catch(() => {});
    }
    // Start parsing a complete box or sample as soon as it has arrived.
    // Never publish a partial page to the shared LRU or expose unwritten bytes.
    const prefix = async () => {
      while (!slot.done && slot.received < need) {
        await new Promise(resolve => slot.waiting.add(resolve));
      }
      if (slot.done || !slot.data) return slot.promise;
      return slot.data.subarray(0, slot.received);
    };
    return need < PAGE ? prefix() : slot.promise;
  }

  cancelPending() {
    for (const { ctrl } of this.pending.values()) ctrl.abort();
    this.pending.clear();
  }

  async read(offset, size) {
    if (this.size === null) await this.page(0, 8);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) ||
        offset < 0 || size < 1 || size > MAX_BOX || offset + size > this.size) {
      throw Error('MP4 索引越界或数据块过大');
    }
    const start = Math.floor(offset / PAGE) * PAGE;
    if (offset + size <= start + PAGE) {
      const page = await this.page(start, offset + size - start);
      return page.subarray(offset - start, offset - start + size);
    }
    const out = new Uint8Array(size);
    let written = 0;
    for (let pos = start; written < size; pos += PAGE) {
      const page = await this.page(pos, Math.min(PAGE, offset + size - pos));
      const piece = page.subarray(Math.max(0, offset - pos), offset + size - pos);
      out.set(piece, written);
      written += piece.length;
    }
    return out;
  }

  // Skip mdat by its declared length, including for tail-indexed files.
  // MP4Box needs only ftyp + moov. Sample offsets still refer to the real file.
  async metadata() {
    await this.page(0, 8);
    let offset = 0, ftyp;
    for (let i = 0; i < 128 && offset + 8 <= this.size; i++) {
      const head = await this.read(offset, Math.min(16, this.size - offset));
      const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
      const type = String.fromCharCode(...head.subarray(4, 8));
      const len = view.getUint32(0);
      const size = len === 1 ? Number(view.getBigUint64(8)) : len || this.size - offset;
      if (!Number.isSafeInteger(size) || size < (len === 1 ? 16 : 8) || offset + size > this.size) {
        throw Error('MP4 盒长度无效');
      }
      if (type === 'ftyp') ftyp = await this.read(offset, size);
      if (type === 'moov' && ftyp) {
        if (offset >= PAGE && offset + size === this.size)
          this.tailPage = Math.floor((this.size - 1) / PAGE) * PAGE;
        const moov = await this.read(offset, size);
        const joined = new Uint8Array(ftyp.length + moov.length);
        joined.set(ftyp);
        joined.set(moov, ftyp.length);
        this.stage?.('indexMs');
        return joined.buffer;
      }
      offset += size;
    }
    throw Error('找不到视频索引');
  }
}

// Byte-only preparation for constrained devices. Transfer complete validated
// pages, never partial prefixes, and only to the same authorized stream.
export async function preload(url, signal, stage) {
  const reader = new MediaPages(url, signal, undefined, stage);
  try {
    await reader.metadata();
    await Promise.all([...reader.pending.values()].map(slot => slot.promise));
    signal.throwIfAborted();
    const {etag, size, pages, tailPage} = reader;
    if (etag && pages.has(0)) return {url, etag, size, pages, tailPage};
  } finally {
    reader.cancelPending();
  }
}
