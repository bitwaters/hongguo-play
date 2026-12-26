import { ref, shallowRef, toRaw } from "vue";
import type {
  Show,
  Details,
  Episode,
} from "../../../packages/contracts/index.ts";
export class ApiError extends Error {
  status: number;
  retry: number;
  code: string;
  constructor(status: number, reason: string, code: string, retry = 0) {
    super(reason);
    this.status = status;
    this.retry = retry;
    this.code = code;
  }
}
export async function api<T>(
  path: string,
  method = "GET",
  data?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch("/api/v1/" + path, {
    method,
    signal,
    cache: "no-store",
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    keepalive: method === "DELETE" || path === "experience",
  });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok || !body)
    throw new ApiError(
      res.status,
      body?.reason ||
        (path.startsWith("series/")
          ? "剧集目录暂时不可用，请稍后重试"
          : "内容加载失败，请重试"),
      body?.errorCode,
      Math.max(
        Number(res.headers.get("retry-after")) * 1000 || 0,
        body?.retryAfterMs || 0,
      ),
    );
  return body;
}
// Only reuse a recent, complete directory. The API revalidates availability
// and resolves the media version on every playback, including cache hits.
const pending = new Map<string, Promise<Details>>();
const recent = new Map<string, { at: number; data: Details }>();
export function info(
  id: string,
  { refresh, episode }: { refresh?: boolean; episode?: string } = {},
) {
  const hit = recent.get(id);
  if (
    !refresh &&
    hit &&
    !hit.data.meta.staleAt &&
    performance.now() - hit.at < 30000 &&
    (!episode || hit.data.episodes.some((e) => e.id === episode && e.available))
  )
    return Promise.resolve(hit.data);
  recent.delete(id);
  let value = pending.get(id);
  if (!value) {
    value = Promise.all([
      api<Show>("series/" + id),
      api<{ items: Episode[] }>("series/" + id + "/episodes"),
    ])
      .then(([meta, ep]) => {
        if (meta.id !== id || !Array.isArray(ep.items))
          throw Error("剧集目录加载失败");
        const data = { meta, episodes: ep.items };
        if (recent.size >= 16) recent.delete(recent.keys().next().value!);
        recent.set(id, { at: performance.now(), data });
        return data;
      })
      .finally(() => pending.delete(id));
    pending.set(id, value);
  }
  return value;
}
let navigation: { show: string; episode: string; at: number } | undefined;
export function markPlayback(
  show: string,
  episode: string,
  at = performance.now(),
) {
  navigation = { show, episode, at };
}
export function takePlayback(show: string, episode: string) {
  const n = navigation;
  navigation = undefined;
  return n?.show === show &&
    n.episode === episode &&
    performance.now() - n.at < 60000
    ? n.at
    : undefined;
}

export type Progress = {
  episode: Episode;
  pos: number;
  length: number;
  ended: boolean;
  at: number;
};
type Recent = Progress & {
  meta: Show;
  next?: Episode;
  seq: number;
  stamp: number;
};
type Library = {
  recent: Record<string, Recent>;
  progress: Record<string, Record<string, Progress>>;
  saved: Record<string, { meta: Show; at: number }>;
  terms: string[];
  prefs: {
    auto: boolean;
    volume: number;
    speed: number;
    quality: number;
    collapsed: boolean;
  };
  epoch: number;
  serial: number;
  removed: Record<string, number>;
};
const blank = (): Library => ({
  recent: {},
  progress: {},
  saved: {},
  terms: [],
  prefs: { auto: true, volume: 0.85, speed: 1, quality: 0, collapsed: false },
  epoch: 0,
  serial: 0,
  removed: {},
});
export const library = shallowRef<Library>(blank());
export const notice = ref("");
let db: IDBDatabase | undefined;
const events =
  typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("hg-library-v1")
    : null;
const fallback = () => {
  db?.close();
  db = undefined;
  notice.value = "本次记录可能无法保存";
};
export async function initialize() {
  try {
    db = await new Promise<IDBDatabase>((yes, no) => {
      const req = indexedDB.open("hongguo-desktop", 1);
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        no();
      }, 3000);
      req.onblocked = () => {
        notice.value = "请关闭旧页面以完成存储升级";
      };
      req.onupgradeneeded = () => req.result.createObjectStore("local");
      req.onerror = () => {
        clearTimeout(timer);
        no();
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        if (expired) req.result.close();
        else yes(req.result);
      };
    });
    db.onversionchange = fallback;
    await update();
    if (events) events.onmessage = () => void update();
  } catch {
    fallback();
  }
}
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(toRaw(v)));
export async function update(change?: (s: Library) => void) {
  if (!db) {
    if (change) {
      const s = clean(library.value);
      change(s);
      library.value = s;
    }
    return;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction("local", change ? "readwrite" : "readonly");
      const source = tx.objectStore("local"),
        req = source.get("v1");
      let snapshot: Library;
      req.onsuccess = () => {
        snapshot = req.result ?? blank();
        if (
          !snapshot.prefs ||
          !snapshot.progress ||
          !snapshot.saved ||
          !snapshot.removed ||
          !snapshot.recent ||
          !Array.isArray(snapshot.terms) ||
          !Number.isSafeInteger(snapshot.serial) ||
          !Number.isSafeInteger(snapshot.epoch)
        ) {
          tx.abort();
          fallback();
          return;
        }
        if (change) {
          try {
            change(snapshot);
            source.put(clean(snapshot), "v1");
          } catch (e) {
            reject(e);
            tx.abort();
          }
        }
      };
      tx.oncomplete = () => {
        library.value = clean(snapshot);
        if (change) events?.postMessage("refresh");
        resolve();
      };
      tx.onabort = () => reject(tx.error);
    });
  } catch (e) {
    if ((e as any)?.name === "QuotaExceededError")
      notice.value = "本地空间不足，请清理记录后重试";
    else {
      fallback();
      if (change) {
        const s = clean(library.value);
        change(s);
        library.value = s;
      }
    }
  }
}
export function toggle(meta: Show) {
  return update((s) => {
    if (s.saved[meta.id]) delete s.saved[meta.id];
    else s.saved[meta.id] = { meta: clean(meta), at: Date.now() };
  });
}
export function clear(id?: string) {
  return update((s) => {
    if (id) {
      delete s.progress[id];
      delete s.recent[id];
      s.removed[id] = (s.removed[id] || 0) + 1;
    } else {
      s.epoch++;
      s.recent = {};
      s.progress = {};
      s.removed = {};
    }
  });
}
export function prefs(x: Partial<Library["prefs"]>) {
  return update((s) => {
    Object.assign(s.prefs, x);
  });
}
export type Owner = {
  seq: number;
  epoch: number;
  removed: number;
  stamp: number;
};
export async function claim(id: string) {
  let token: Owner | undefined;
  await update((s) => {
    token = {
      seq: ++s.serial,
      epoch: s.epoch,
      removed: s.removed[id] || 0,
      stamp: 0,
    };
  });
  return token;
}
export function save(
  d: Details,
  ep: Episode,
  token: Owner,
  pos: number,
  length: number,
  ended: boolean,
) {
  if (!Number.isFinite(pos + length) || length <= 0) return;
  const { id } = d.meta,
    stamp = ++token.stamp;
  const p: Progress = {
    episode: clean(ep),
    pos: Math.round(pos),
    length: Math.round(length),
    ended,
    at: Date.now(),
  };
  const next = d.episodes.find((x) => x.index === ep.index + 1 && x.available);
  return update((s) => {
    const prev = s.recent[id];
    if (
      token.epoch !== s.epoch ||
      (s.removed[id] || 0) !== token.removed ||
      (prev &&
        (prev.seq > token.seq ||
          (prev.seq === token.seq && prev.stamp >= stamp)))
    )
      return;
    (s.progress[id] ??= {})[ep.id] = p;
    s.recent[id] = {
      ...p,
      meta: clean(d.meta),
      next: next && clean(next),
      seq: token.seq,
      stamp,
    };
  });
}
export function resume(meta: Show, eps?: Episode[]) {
  const last = library.value.recent[meta.id];
  const first = eps?.find((e) => e.index === 1 && e.available);
  if (!last)
    return { label: eps && !first ? "请选择剧集" : "开始观看", target: first };
  const old = eps
    ? eps.find((e) => e.id === last.episode.id && e.available)
    : last.episode;
  if (!old) return { label: "重新选集" };
  const next = eps
    ? eps.find((e) => e.index === old.index + 1 && e.available)
    : last.next;
  if (last.ended && (meta.partial || meta.staleAt))
    return { label: "重新选集" };
  const target = last.ended ? next : old;
  if (target)
    return { label: "继续第 " + target.index + " 集", target, continue: true };
  if (
    eps?.some((e) => e.index > old.index) ||
    (meta.count && old.index < meta.count)
  )
    return { label: "重新选集" };
  if (meta.status === "完结")
    return { label: "重新观看", target: first, restart: true };
  return { label: meta.status ? "已追至最新" : "暂无下一集" };
}
export function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000) || 0);
  return [Math.floor(s / 60), s % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}
