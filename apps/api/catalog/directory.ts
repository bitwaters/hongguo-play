import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
  readdir,
  stat,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Details, Show } from "../../../packages/contracts/index.ts";
import { Fault, bad } from "../common.ts";

const valid = (v: unknown): v is string =>
  typeof v === "string" && /^\d{5,22}$/.test(v);
const hour = 3600000,
  maxAge = 72 * hour,
  minute = 60000;
const fail = (code: string, delay = minute) =>
  new Fault(503, "DIRECTORY_" + code, "剧集目录暂时不可用，请稍后重试", delay);
type Response = {
  status: number;
  bytes: number;
  retryAfter?: string;
  parse: () => any;
};
type Stamp = { at: number; data: Details };
type Read = (id: string) => Promise<Response>;
type Card = (v: Record<string, unknown>) => Show;

function retry(value?: string) {
  if (!value) return minute;
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(minute, ms) : minute;
}
function refusal(status: number) {
  return status === 404 || status === 410
    ? new Fault(404, "DIRECTORY_REMOVED", "该剧暂未上架或已下架")
    : new Fault(403, "DIRECTORY_DENIED", "该剧目前无法访问");
}
export function parseDirectory(id: string, res: Response, show: Card): Details {
  const { status, bytes } = res;
  if (status === 429)
    throw new Fault(
      429,
      "DIRECTORY_LIMIT",
      "目录请求过多，请稍后重试",
      retry(res.retryAfter),
    );
  if (status >= 500 || status === 408)
    throw fail("UPSTREAM", retry(res.retryAfter));
  if (status !== 200) throw refusal(status);
  if (!bytes) throw fail("EMPTY");
  let j;
  try {
    j = res.parse();
  } catch {
    throw fail("JSON");
  }
  if (j?.code == null) throw fail("FORMAT");
  if (j.code !== 0 && j.code !== "0") throw refusal(Number(j.code));
  const b = j.data?.book_info,
    rows = j.data?.item_data_list;
  if (!b) throw fail("FORMAT");
  if (b.disable_play || Number(b.remove_type) > 0 || b.has_permission === false)
    throw refusal(403);
  if (b.book_id !== id) throw fail("MISMATCH");
  if (!Array.isArray(rows)) throw fail("FORMAT");
  if (!rows.length) throw fail("NO_ITEMS");
  const n = Number(b.serial_count);
  const count = Number.isSafeInteger(n) && n > 0 ? n : rows.length;
  if (count > 10000 || rows.length > 10000) throw fail("FORMAT");
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  const positions = new Map<number, string[]>();
  let previous = 0,
    ordered = true;
  for (const row of rows) {
    if (row?.book_id != null && row.book_id !== id) throw fail("MISMATCH");
    const vid = row?.item_id;
    if (valid(vid)) {
      if (seen.has(vid)) duplicates.add(vid);
      seen.add(vid);
    }
    const index = Number(
      /^第\s*(\d+)\s*集$/.exec(
        String(row?.title || "")
          .normalize("NFKC")
          .trim(),
      )?.[1],
    );
    if (!index || index <= previous || index > count) ordered = false;
    previous = index;
    if (!index || index > count) continue;
    const ids = positions.get(index) ?? [];
    ids.push(
      valid(vid) && !row.disable_play && row.has_permission !== false
        ? vid
        : "",
    );
    positions.set(index, ids);
  }
  // A strictly increasing list may have holes. With conflicting titles keep
  // only unique labels that also agree with their position in the response.
  const episodes = Array.from({ length: count }, (_, i) => {
    const index = i + 1,
      ids = positions.get(index);
    const vid = ids?.length === 1 ? ids[0] : "";
    const available =
      !!vid && !duplicates.has(vid) && (ordered || rows[i]?.item_id === vid);
    return {
      id: available ? vid : "",
      index,
      title: "第" + index + "集",
      available,
      duration: null,
    };
  });
  if (!episodes.some((e) => e.available)) throw fail("UNMAPPED");
  const state = String(b.creation_status);
  const meta = show({
    series_id: id,
    title: b.book_name,
    episode_cnt: count,
    season_index:
      Number(b.album_book_order) > 1 ? b.album_book_order : undefined,
    status:
      state === "1"
        ? "连载中"
        : state === "0" && !(Number(b.final_chapter_number) > count)
          ? "完结"
          : "",
    cover: b.thumb_url,
    horiz_cover: b.horiz_thumb_url,
    abstract: b.abstract,
    category: b.category,
    tags: b.pure_category_tags,
  });
  if (!meta.title) throw fail("FORMAT");
  if (
    n !== count ||
    rows.length !== count ||
    episodes.some((e) => !e.available)
  )
    meta.partial = true;
  return { meta, episodes };
}
function safeStamp(id: string, s: Stamp, now: number) {
  if (!s || !Number.isSafeInteger(s.at) || s.at > now || now - s.at >= maxAge)
    return false;
  const { meta, episodes } = s.data;
  const ids = new Set<string>();
  return (
    meta.id === id &&
    typeof meta.title === "string" &&
    !!meta.title &&
    Array.isArray(meta.tags) &&
    Array.isArray(meta.actors) &&
    [meta.hero, meta.cover].every(
      (v) =>
        typeof v === "string" &&
        (!v || /^\/api\/v1\/images\/[0-9a-f]{64}$/.test(v)),
    ) &&
    Array.isArray(episodes) &&
    episodes.length === meta.count &&
    episodes.length > 0 &&
    episodes.length <= 10000 &&
    episodes.every(
      (e, i) =>
        e.index === i + 1 &&
        (e.available === true
          ? valid(e.id) && !ids.has(e.id) && ids.add(e.id)
          : e.available === false && e.id === "" && meta.partial),
    ) &&
    ids.size > 0
  );
}
const ttl = (s: Stamp) =>
  s.data.meta.partial || s.data.meta.status !== "完结" ? 10 * minute : 6 * hour;

export class Directory {
  private root?: string;
  private read: Read;
  private show: Card;
  private pending = new Map<string, Promise<Details>>();
  private memory = new Map<string, Stamp>();
  private pauses = new Map<string, { until: number; error: Fault }>();
  private limitedUntil = 0;
  private cleanupAt = 0;
  stats = {
    memory: 0,
    disk: 0,
    merged: 0,
    stale: 0,
    live: 0,
    partial: 0,
    failed: 0,
    storageErrors: 0,
    last: { code: "", status: 0, bytes: 0, ms: 0, count: 0 },
  };
  constructor(read: Read, show: Card, root?: string) {
    this.read = read;
    this.show = show;
    if (root) this.root = path.join(root, "directory-v1");
  }
  private file(id: string, partial: boolean) {
    return path.join(this.root!, id + (partial ? ".partial" : "") + ".json");
  }
  private async load(id: string) {
    if (!this.root) return;
    const rows = await Promise.all(
      [false, true].map(async (partial) => {
        try {
          const s: Stamp = JSON.parse(
            await readFile(this.file(id, partial), "utf8"),
          );
          if (safeStamp(id, s, Date.now()) && !!s.data.meta.partial === partial)
            return s;
        } catch (e: any) {
          if (e.code !== "ENOENT") this.stats.storageErrors++;
        }
      }),
    );
    return rows.filter((s): s is Stamp => !!s).sort((a, b) => b.at - a.at)[0];
  }
  private async remove(id: string, partial: boolean) {
    if (this.root)
      await unlink(this.file(id, partial)).catch((e) => {
        if (e.code !== "ENOENT") this.stats.storageErrors++;
      });
  }
  private async prune() {
    if (!this.root || Date.now() < this.cleanupAt) return;
    this.cleanupAt = Date.now() + hour;
    for (const name of await readdir(this.root)) {
      if (!/^\d{5,22}(?:\.partial)?\.json(?:\.[a-f0-9-]+\.tmp)?$/.test(name))
        continue;
      const file = path.join(this.root, name);
      const info = await stat(file).catch(() => null);
      if (info && Date.now() - info.mtimeMs > maxAge)
        await unlink(file).catch(() => {});
    }
  }
  private async save(id: string, s: Stamp) {
    if (!this.root) return;
    const target = this.file(id, !!s.data.meta.partial),
      tmp = target + "." + randomUUID() + ".tmp";
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      // No upstream URL, response body, identity or request header goes to disk.
      const json = JSON.stringify(s);
      if (/https?:\/\//i.test(json)) return;
      await writeFile(tmp, json, { mode: 0o600, flag: "wx" });
      await rename(tmp, target);
      if (!s.data.meta.partial) await this.remove(id, true);
      void this.prune().catch(() => this.stats.storageErrors++);
    } catch {
      this.stats.storageErrors++;
      await unlink(tmp).catch(() => {});
    }
  }
  async probe(id: string) {
    // A normal in-flight lookup might hit disk. Do not count it as a live probe.
    while (this.pending.has(id)) await this.pending.get(id)?.catch(() => {});
    return this.get(id, true);
  }
  get(id: string, force = false): Promise<Details> {
    if (!valid(id)) return Promise.reject(bad());
    const existing = this.pending.get(id);
    if (existing) {
      this.stats.merged++;
      return existing;
    }
    const work = this.fetch(id, force).finally(() => this.pending.delete(id));
    this.pending.set(id, work);
    return work;
  }
  private async fetch(id: string, force: boolean) {
    let cached = this.memory.get(id);
    const fromMemory = !!cached;
    if (!cached) cached = await this.load(id);
    const remember = (s: Stamp) => {
      if (this.memory.size >= 500)
        this.memory.delete(this.memory.keys().next().value!);
      this.memory.set(id, s);
    };
    if (cached && !fromMemory) remember(cached);
    const now = Date.now(),
      pause = this.pauses.get(id);
    const fallback = (err: Fault) => {
      if (
        cached &&
        Date.now() - cached.at < maxAge &&
        err.status === 503 &&
        !force
      ) {
        this.stats.stale++;
        return {
          ...cached.data,
          meta: { ...cached.data.meta, staleAt: cached.at },
        };
      }
      throw err;
    };
    if (!force && cached && now - cached.at < ttl(cached)) {
      this.stats[fromMemory ? "memory" : "disk"]++;
      return cached.data;
    }
    if (pause && pause.until > now)
      return fallback(
        new Fault(
          pause.error.status,
          pause.error.code,
          pause.error.message,
          pause.until - now,
        ),
      );
    if (this.limitedUntil > now)
      throw new Fault(
        429,
        "DIRECTORY_LIMIT",
        "目录请求过多，请稍后重试",
        this.limitedUntil - now,
      );
    let res: Response | undefined;
    const report = (code: string, count = 0) => {
      this.stats.last = {
        code,
        count,
        status: res?.status || 0,
        bytes: res?.bytes || 0,
        ms: Date.now() - now,
      };
    };
    try {
      res = await this.read(id);
      const data = parseDirectory(id, res, this.show);
      if (cached && now - cached.at < maxAge) {
        const old = new Map(
          cached.data.episodes
            .filter((e) => e.available)
            .map((e) => [e.id, e.index]),
        );
        for (const e of data.episodes)
          if (e.available && old.has(e.id) && old.get(e.id) !== e.index) {
            e.id = "";
            e.available = false;
            data.meta.partial = true;
          }
        if (!data.episodes.some((e) => e.available)) throw fail("MISMATCH");
      }
      this.stats.live++;
      if (data.meta.partial) this.stats.partial++;
      report(
        data.meta.partial ? "DIRECTORY_PARTIAL" : "OK",
        data.episodes.filter((e) => e.available).length,
      );
      this.pauses.delete(id);
      const stamp = { at: Date.now(), data };
      remember(stamp);
      await this.save(id, stamp);
      return data;
    } catch (e: any) {
      const error =
        e instanceof Fault
          ? e
          : fail(e.code === "ETIMEDOUT" ? "TIMEOUT" : "NETWORK");
      report(error.code);
      this.stats.failed++;
      const until = Date.now() + (error.delay || minute);
      if (error.status === 429 || (res?.retryAfter && error.status === 503))
        this.limitedUntil = Math.max(this.limitedUntil, until);
      if (this.pauses.size >= 1000)
        this.pauses.delete(this.pauses.keys().next().value!);
      this.pauses.set(id, { until, error });
      if (
        error.status === 403 ||
        error.status === 404 ||
        ["DIRECTORY_MISMATCH", "DIRECTORY_UNMAPPED"].includes(error.code)
      ) {
        this.memory.delete(id);
        await Promise.all([this.remove(id, true), this.remove(id, false)]);
        throw error;
      }
      return fallback(error);
    }
  }
}

export function monitorDirectory(
  directory: Directory,
  recent: () => Promise<string>,
) {
  const status = { at: 0, kind: "", code: "", failures: 0, alert: false };
  let busy = false;
  return {
    status,
    async probe() {
      if (busy) return;
      busy = true;
      status.kind = status.kind === "stable" ? "recent" : "stable";
      try {
        const id =
          status.kind === "stable" ? "7690209679858732056" : await recent();
        const data = await directory.probe(id);
        status.code = data.meta.partial ? "DIRECTORY_PARTIAL" : "OK";
        status.failures = 0;
      } catch (e) {
        status.code = e instanceof Fault ? e.code : "DIRECTORY_SAMPLE";
        status.failures++;
      } finally {
        status.at = Date.now();
        status.alert = status.failures >= 2;
        busy = false;
      }
    },
  };
}
