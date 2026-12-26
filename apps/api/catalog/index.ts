import { Directory, monitorDirectory } from "./directory.ts";
import { seriesFields, seasonLookup, type Candidate } from "./seasons.ts";
import type { Genre, Season } from "../../../packages/contracts/index.ts";
import { kidTracks } from "./kid.ts";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type {
  Catalog,
  Details,
  Track,
  Show,
  Episode,
} from "../../../packages/contracts/index.ts";
import {
  bad,
  Fault,
  hash,
  Memo,
  type MemoState,
  unavailable,
} from "../common.ts";
export type Input = Record<string, string>;
export type Media = {
  track: Track;
  recovery?: "single";
  url: string;
  backupUrl?: string;
  encrypt?: boolean;
  spadeA?: string;
  localPath?: string;
  cachedOnly?: boolean;
};
export interface Source {
  list(q: Input): Promise<Catalog>;
  directory?: {
    stats: Directory["stats"];
    monitor: ReturnType<typeof monitorDirectory>;
  };
  seasons?(id: string): Promise<Season[]>;
  keepCovers?(items: Show[]): void;
  detail(id: string): Promise<Details>;
  resolve(
    id: string,
    ep: Episode,
    failedPair?: boolean,
    report?: (state: MemoState) => void,
  ): Promise<Media[]>;
  canPrewarm?(): boolean;
  image(key: string): Promise<{ type: string; data: Buffer }>;
  invalidate?(id: string, media?: Media): void;
}
const require = createRequire(import.meta.url);
const filters = {
  theme: [
    "都市",
    "剧情",
    "古代",
    "反转",
    "重生",
    "穿越",
    "奇幻",
    "职场",
    "豪门",
    "校园",
    "逆袭",
    "科幻",
  ],
  sort: ["最高热度", "最新上架", "最高收藏"],
  status: ["完结", "连载中"],
};
export function production(
  provider = process.env.PLAYBACK_SOURCE || "kid",
  recovery = process.env.PLAYBACK_RECOVERY || "refresh",
  root?: string,
): Source {
  if (!["kid", "rc11"].includes(provider))
    throw Error("invalid PLAYBACK_SOURCE");
  if (!["refresh", "single"].includes(recovery))
    throw Error("invalid PLAYBACK_RECOVERY");
  const client = require("../../../packages/source/service/client.js"),
    upstream = require("../../../packages/source/service/app-source.js"),
    guard = require("../../../packages/source/service/upstream-guard.js");
  const listings = new Memo<Catalog>(),
    sources = new Memo<Media[]>();
  const modelTtlMs = 300000;
  let singlePausedUntil = 0;
  const covers = new Map<string, string>(),
    pictures = new Memo<{ type: string; data: Buffer }>();
  const homeCovers = new Map<string, string>();
  function keepCovers(items: Show[]) {
    for (const item of items)
      for (const src of [item.hero, item.cover]) {
        const key = src.slice("/api/v1/images/".length),
          url = covers.get(key);
        if (!url) continue;
        homeCovers.delete(key);
        if (homeCovers.size >= 800)
          homeCovers.delete(homeCovers.keys().next().value!);
        homeCovers.set(key, url);
      }
  }
  function cover(raw: unknown) {
    if (typeof raw !== "string" || !URL.canParse(raw)) return "";
    const url = new URL(raw);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port ||
      !/(^|\.)(fqnovelpic\.com|byteimg\.com|ibytedtos\.com|pstatp\.com|zlinkk\.com|fqnovel\.com|fanqiesdk\.com)$/.test(
        url.hostname,
      )
    )
      return "";
    url.protocol = "https:";
    const key = hash(url.href);
    if (covers.size > 6000) covers.delete(covers.keys().next().value!);
    covers.set(key, url.href);
    return "/api/v1/images/" + key;
  }
  const text = (v: unknown) =>
    typeof v === "string" ? v.replace(/<[^>]*>/g, "").trim() : "";
  const cards = new Map<string, Show>();
  const registry = new Map<
    string,
    { genre?: Genre; producer: string; albumId?: string }
  >();
  function remember(v: any, channel?: Genre) {
    const key = String(v.series_id),
      prev = registry.get(key);
    const meta = {
      genre: channel || prev?.genre,
      producer: text(v.copyright) || prev?.producer || "",
      albumId: text(v.related_album_id) || prev?.albumId,
    };
    if (registry.size >= 8000) registry.delete(registry.keys().next().value!);
    registry.set(key, meta);
    return meta;
  }
  function show(v: any, channel?: Genre): Show {
    const tags = [v.tags, v.category]
      .flat(2)
      .flatMap((t) => text(t?.name || t).split(/\s*[、/|,，]\s*/))
      .filter(Boolean);
    return {
      id: String(v.series_id),
      title: text(v.title),
      genre: remember(v, channel).genre,
      ...seriesFields(
        text(v.title),
        Number(v.season_index),
        text(v.related_album_id),
      ),
      intro: text(v.abstract),
      count: Number(v.episode_cnt) || null,
      plays: Number(v.play_cnt) || 0,
      status: text(v.status),
      tags: [...new Set(tags)].slice(0, 6),
      actors: (v.celebrities || [])
        .map((x: any) => text(x.name || x))
        .filter(Boolean)
        .slice(0, 5),
      cover: cover(v.cover),
      hero: cover(v.horiz_cover),
    };
  }
  function candidate(v: any): Candidate {
    const title = text(v.title);
    const index = Number(v.season_index);
    const known = remember(v);
    return {
      id: String(v.series_id),
      title,
      count: v.disable_play === true ? 0 : Number(v.episode_cnt) || 0,
      ...known,
      season:
        Number.isInteger(index) && index > 0 && index <= 999
          ? index
          : undefined,
    };
  }
  const directory = new Directory(
    client.getDirectory,
    show,
    process.env.DIRECTORY_CACHE === "0" ? undefined : root,
  );
  const monitor = monitorDirectory(directory, async () => {
    const pg = await client.browsePage(
      "short_play",
      { sort: "最新上架", limit: 5 },
      [],
      0,
    );
    if (!pg.items.length) throw new Fault(503, "DIRECTORY_SAMPLE", "暂无新剧");
    return String(pg.items[0].series_id);
  });
  const related = seasonLookup(
    async (word, limit) => {
      const result = await client.searchPage(word, limit, 0);
      return result.items.map(candidate);
    },
    {
      async plan(id) {
        return (await client.getSeriesSeasons(id)).map(candidate);
      },
      async verify(ids) {
        const result = await Promise.allSettled(
          ids.map((id) => directory.get(id)),
        );
        return result.flatMap((r) => {
          if (r.status !== "fulfilled" || r.value.meta.staleAt) return [];
          const m = r.value.meta;
          return [
            {
              id: m.id,
              title: m.title,
              count: m.count,
              season: m.season,
              albumId: m.albumId,
              producer: registry.get(m.id)?.producer || "",
              genre: m.genre,
            },
          ];
        });
      },
    },
  );
  return {
    directory: { stats: directory.stats, monitor },
    keepCovers,
    async seasons(id) {
      const { meta } = await this.detail(id);
      return related({
        id,
        title: meta.title,
        albumId: meta.albumId,
        season: meta.season,
        count: meta.count,
        producer: registry.get(id)?.producer || "",
        genre: meta.genre,
      });
    },
    async list(q) {
      const skip = Number(q.cursor || 0),
        limit = Number(q.limit || 21);
      if (
        !Number.isInteger(skip) ||
        skip < 0 ||
        skip > 1000 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 40 ||
        q.q?.length > 60
      )
        throw bad();
      const genre = q.genre || "short_play";
      if (q.offsets && genre !== "all") throw bad();
      if (genre === "all" && !q.q && !q.board) {
        // Each channel advances by its own consumed count.
        const raw =
          q.offsets ||
          [0, 1, 2].map((i) => Math.floor((skip + 2 - i) / 3)).join(",");
        if (!/^(?:-1|[0-9]{1,4})(?:,(?:-1|[0-9]{1,4})){2}$/.test(raw))
          throw bad();
        const cursors = raw.split(",").map(Number);
        if (
          cursors.length !== 3 ||
          cursors.some((c) => !Number.isInteger(c) || c < -1 || c > 1000)
        )
          throw bad();
        const channels = Object.keys(client.GENRES);
        const total = cursors.filter((c) => c >= 0).length;
        if (!total) throw bad();
        let remaining = limit,
          active = total;
        const pages = await Promise.all(
          channels.map(async (g, i) => {
            if (cursors[i] < 0) return [];
            const n = Math.ceil(remaining / active--);
            if (n < 1) return [];
            remaining -= n;
            const result = await this.list({
              genre: g,
              limit: String(n),
              cursor: String(cursors[i]),
              theme: q.theme || "",
              sort: q.sort || "",
              status: q.status || "",
            });
            cursors[i] = result.next ?? -1;
            return result.items;
          }),
        );
        const items: Show[] = [];
        for (let i = 0; i < Math.max(...pages.map((a) => a.length)); i++)
          for (const rows of pages) if (rows[i]) items.push(rows[i]);
        return {
          items,
          filters,
          next:
            items.length &&
            skip + items.length <= 1000 &&
            cursors.some((c) => c >= 0)
              ? skip + items.length
              : null,
          offsets: cursors.join(","),
        };
      }
      if (
        !Object.hasOwn(client.GENRES, genre) ||
        (q.board && !Object.hasOwn(client.RANK_BOARDS, q.board))
      )
        throw bad();
      const board =
        q.board && (!q.genre || genre === "comic_series") ? q.board : "";
      const channel = q.q
        ? undefined
        : board
          ? "comic_series"
          : (genre as Genre);
      return listings.get(
        JSON.stringify(q),
        q.ranking === "1" || board ? 1800000 : 120000,
        async () => {
          const pg = q.q
            ? await client.searchPage(q.q.trim(), limit, skip)
            : board
              ? await client.rankPage(board, limit, skip)
              : await client.browsePage(
                  genre,
                  {
                    sort:
                      q.sort || (q.board === "new" ? "最新上架" : "最高热度"),
                    theme: q.theme || "",
                    status: q.status || "",
                    limit,
                  },
                  [],
                  skip,
                );
          const cursor = pg.nextOffset ?? pg.nextSkip;
          return {
            items: pg.items.map((v: any) => {
              const card = show(v, channel);
              if (cards.size >= 2000) cards.delete(cards.keys().next().value!);
              cards.set(card.id, card);
              return card;
            }),
            next: pg.hasMore && cursor > skip && cursor <= 1000 ? cursor : null,
            filters:
              q.board || q.q ? { theme: [], sort: [], status: [] } : filters,
          };
        },
      );
    },
    async detail(id) {
      const result = await directory.get(id);
      const card = cards.get(id),
        meta = result.meta;
      return {
        ...result,
        meta: {
          ...meta,
          genre: registry.get(id)?.genre || meta.genre,
          intro: meta.intro || card?.intro || "",
          actors: meta.actors.length ? meta.actors : card?.actors || [],
          tags: [...new Set([...meta.tags, ...(card?.tags || [])])].slice(0, 6),
          cover: covers.has(meta.cover.split("/").at(-1)!)
            ? meta.cover
            : card?.cover || "",
          hero: covers.has(meta.hero.split("/").at(-1)!)
            ? meta.hero
            : card?.hero || "",
          plays: card?.plays || meta.plays,
        },
      };
    },
    canPrewarm() {
      const state = guard.state();
      return !state.consecutive && !state.limitMs && !state.probing;
    },
    resolve(id, ep, failedPair = false, report) {
      // A blank Single response ends that attempt. For later recoveries,
      // keep usable/in-flight Single models but pause new Single lookups.
      const singleKey = "single:" + ep.id;
      const now = Date.now();
      const singleOnly =
        provider === "kid" &&
        recovery === "single" &&
        failedPair &&
        (now >= singlePausedUntil ||
          (sources.entries.get(singleKey)?.end ?? 0) > now);
      const cacheKey = singleOnly ? singleKey : ep.id;
      return sources.get(
        cacheKey,
        modelTtlMs,
        async () => {
          const rows =
            provider === "kid" && !singleOnly
              ? await kidTracks(ep.id)
              : await upstream
                  .fetch(ep.id, "best", { all: true, singleOnly })
                  .catch((e: any) => {
                    const remaining = Math.max(
                      0,
                      guard.state().openUntil - Date.now(),
                    );
                    if (e.code === "PLAYBACK_CIRCUIT_OPEN")
                      throw new Fault(
                        503,
                        "SOURCE_COOLDOWN",
                        "片源暂不可用",
                        e.retryAfterMs || remaining || 1000,
                      );
                    if (e.status === 429)
                      throw new Fault(
                        429,
                        "SOURCE_LIMIT",
                        "片源请求过多，请稍后重试",
                        e.retryAfterMs || guard.state().limitMs || 60000,
                      );
                    if (
                      [401, 403].includes(e.status) ||
                      e.code === "BUSINESS_REJECTED"
                    )
                      throw new Fault(403, "SOURCE_DENIED", "该集目前无法访问");
                    if (e.code === "PLAYBACK_EMPTY_RESPONSE") {
                      if (singleOnly)
                        singlePausedUntil = Date.now() + modelTtlMs;
                      throw new Fault(
                        502,
                        "SOURCE_EMPTY",
                        "片源没有返回可用数据",
                        e.retryAfterMs || remaining || undefined,
                      );
                    }
                    if (e.code === upstream.ERR_BVC2_ONLY)
                      throw new Fault(415, "UNSUPPORTED", "片源暂不兼容");
                    throw e;
                  });
          if (!Array.isArray(rows))
            throw new Fault(415, "UNSUPPORTED", "当前片源没有可用轨道");
          return rows.map((r: any) => {
            const codec: Track["codec"] = /^(h264|avc1?)$/i.test(r.codec)
              ? "h264"
              : "hevc";
            const trackId = hash(
              [codec, r.width, r.height, r.definition].join("-"),
            ).slice(0, 16);
            const key = singleOnly
              ? hash(["single", trackId, r.resource || r.url].join(":"))
              : r.resource || randomUUID();
            const track = {
              trackId,
              codec,
              audioCodec: r.audioCodec || null,
              duration: ep.duration,
              width: r.width,
              height: r.height,
              bytes: r.size || null,
              resourceVersion: hash([id, ep.id, key, r.size].join("-")),
              bitrate:
                r.bitrate ||
                (ep.duration && r.size
                  ? Math.round((8000 * r.size) / ep.duration)
                  : null),
            };
            return {
              track,
              ...(singleOnly && { recovery: "single" as const }),
              url: r.url,
              backupUrl: r.backupUrl,
              encrypt: r.encrypt,
              spadeA: r.spadeA,
            };
          });
        },
        report,
      );
    },
    invalidate(ep, media) {
      if (!media) {
        sources.entries.delete(ep);
        sources.entries.delete("single:" + ep);
        return;
      }
      const key = media.recovery === "single" ? "single:" + ep : ep;
      const entry = sources.entries.get(key);
      if (!entry) return;
      void entry.value.then(
        (rows) => {
          if (sources.entries.get(key) === entry && rows.includes(media))
            sources.entries.delete(key);
        },
        () => {},
      );
    },
    async image(key) {
      const url = covers.get(key) ?? homeCovers.get(key);
      if (!url) throw unavailable();
      return pictures.get(key, 300000, async () => {
        const r = await fetch(url, {
          signal: AbortSignal.timeout(10000),
          redirect: "error",
        });
        const type = r.headers.get("content-type")?.split(";")[0] || "";
        if (!r.ok || !r.body || !/^image\/(jpeg|webp|png|avif)$/.test(type)) {
          await r.body?.cancel();
          throw unavailable();
        }
        const parts: Uint8Array[] = [];
        let n = 0;
        for await (const part of r.body as any) {
          n += part.length;
          if (n > 4194304) throw unavailable();
          parts.push(part);
        }
        if (pictures.entries.size > 80)
          pictures.entries.delete(pictures.entries.keys().next().value!);
        return { type, data: Buffer.concat(parts) };
      });
    },
  };
}
