import type {
  Genre,
  Home,
  Season,
  Show,
} from "../../../packages/contracts/index.ts";
import { createRequire } from "node:module";
import { Memo, Fault } from "../common.ts";
const util = createRequire(import.meta.url)(
  "../../../packages/source/util/season.js",
);
type Parsed = { base: string; season: number; explicit: boolean };
export function parse(title: string): Parsed {
  const parsed: Parsed = util.parseSeason(title);
  // A date or a word ending in 季 is not enough evidence of a sequel.
  if (!parsed.base || (/^\d+$/.test(parsed.base) && !title.includes("第")))
    return { base: title, season: 1, explicit: false };
  return parsed;
}
const clean = (title: string): string =>
  util.normalizeTitle(title.normalize("NFKC"));
export function seriesFields(title: string) {
  const { base, season, explicit } = parse(title);
  return explicit ? { season, family: clean(base) } : {};
}
type Candidate = {
  id: string;
  title: string;
  count: number | null;
  producer: string;
  genre?: Genre;
};
export function matchSeasons(current: Candidate, rows: Candidate[]): Season[] {
  const cur = parse(current.title),
    key = clean(cur.base);
  if (!key) return [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const indexed = byId.get(current.id);
  const genre = current.genre || indexed?.genre;
  const norm = (t: string) =>
    t.normalize("NFKC").replace(/\s/g, "").toLowerCase();
  const producer = norm(current.producer || indexed?.producer || "");
  byId.set(current.id, { ...current, producer });
  const groups = new Map<number, Candidate[]>();
  for (const item of byId.values()) {
    const part = parse(item.title);
    if (
      !/^\d{5,22}$/.test(item.id) ||
      clean(part.base) !== key ||
      (genre && item.genre && item.genre !== genre)
    )
      continue;
    if (
      !part.explicit &&
      item.id !== current.id &&
      (!producer || norm(item.producer) !== producer)
    )
      continue;
    const group = groups.get(part.season) ?? [];
    group.push(item);
    groups.set(part.season, group);
  }
  const result: Season[] = [];
  for (const [season, group] of groups) {
    const same = group.filter((r) => producer && norm(r.producer) === producer);
    const row =
      season === cur.season
        ? current
        : same.length === 1
          ? same[0]
          : group.length === 1
            ? group[0]
            : null;
    if (!row) continue;
    // Different studios may publish a new season. Never auto-play an uncertain link.
    const trusted =
      !!producer &&
      same.length === 1 &&
      same[0].id === row.id &&
      !!indexed &&
      norm(indexed.producer) === producer &&
      clean(indexed.title) === clean(current.title) &&
      (cur.explicit || parse(row.title).explicit);
    result.push({
      id: row.id,
      title: row.title,
      count: row.count,
      season,
      trusted,
    });
  }
  return result.length > 1 ? result.sort((a, b) => a.season - b.season) : [];
}
export function seasonLookup(search: (q: string) => Promise<Candidate[]>) {
  const memo = new Memo<Candidate[] | null>();
  return async (current: Candidate) => {
    const { base } = parse(current.title);
    const word = util.seasonKeyword(base) as string;
    if (!word || word.length > 60) return [];
    const key = clean(base);

    const rows = await memo.get(key, 86400000, async () => {
      try {
        return await search(word);
      } catch {
        return null;
      }
    });
    const hits = rows ? matchSeasons(current, rows) : [];
    const entry = memo.entries.get(key);
    if (entry && !hits.length)
      entry.end = Math.min(
        entry.end,
        Date.now() + (rows === null ? 60000 : 1800000),
      );
    if (rows === null)
      throw new Fault(503, "SEASON_RETRY", "其他季暂时不可用", 60000);
    return hits;
  };
}
export const dayOf = (now: number) =>
  Math.floor((now + 8 * 3600000) / 86400000);
const period = 7200000;
export function mix(pools: Show[][], now: number): Home {
  const day = dayOf(now),
    slot = Math.floor(now / period);
  const [hot, fresh, comic, ai, finished] = pools;
  const seen = new Set<string>();
  const family = (s: Show) => s.family || clean(s.title);
  const rotate = (list: Show[], at: number) => {
    const from = list.length ? at % list.length : 0;
    return list.slice(from).concat(list.slice(0, from));
  };
  function take(list: Show[], n: number) {
    const out: Show[] = [];
    for (const s of list) {
      if (!s.title || seen.has(s.id) || seen.has("f:" + family(s))) continue;
      seen.add(s.id);
      seen.add("f:" + family(s));
      out.push(s);
      if (out.length >= n) break;
    }
    return out;
  }
  const candidates = [hot, fresh, comic, ai];
  const ordered = candidates.map((a, i) => rotate(a, day * [7, 6, 4, 3][i]));
  const batches: Show[][] = [];
  for (let round = 0; round < 3; round++) {
    const source = ordered.map((a, i) => take(a, [7, 6, 4, 3][i]));
    const batch: Show[] = [];
    for (const i of [
      0, 2, 1, 3, 0, 1, 2, 0, 1, 3, 0, 1, 2, 0, 1, 0, 3, 2, 1, 0,
    ]) {
      const x = source[i].shift();
      if (x) batch.push(x);
    }
    if (batch.length) batches.push(batch);
  }
  // Keep the day stable while rotating the spotlight independently.
  const daily = new Set(seen);
  seen.clear();
  const priority = [hot, comic, fresh, ai].map((a) =>
    rotate(a, slot * 2).filter((s) => s.hero || s.cover),
  );
  const slides = [0, 1, 2, 3, 0, 1].flatMap((i) => take(priority[i], 1));
  // Small directories need at least one recommendation, even with a single cover.
  if (daily.size > 0 && slides.length * 2 >= daily.size) {
    slides.splice(Math.max(1, Math.floor(daily.size / 4)));
    seen.clear();
    take(slides, slides.length);
  }
  if (slides.length < 6 && daily.size > 12)
    slides.push(...take(priority.flat(), 6 - slides.length));
  if (daily.size > 2)
    for (const b of batches) {
      for (let i = b.length - 1; i >= 0; i--)
        if (seen.has(b[i].id) || seen.has("f:" + family(b[i]))) b.splice(i, 1);
    }
  for (const key of daily) seen.add(key);
  // Reserve a desktop row before series and completed picks compete for the same shows.
  const hotRow = take(hot, 8);
  const series = take(
    [...comic, ...ai, ...hot, ...fresh].filter((x) => x.season && x.season > 1),
    8,
  );
  const completed = take(finished, 10);
  const rows = [
    {
      title: "真人剧热播",
      to: "/rank?genre=short_play",
      items: [...hotRow, ...take(hot, 12 - hotRow.length)],
    },
    {
      title: "漫剧热播",
      to: "/rank?genre=comic_series",
      items: take(comic, 12),
    },
    { title: "最近上新", to: "/browse?sort=最新上架", items: take(fresh, 12) },
    {
      title: "AI 短剧精选",
      to: "/browse?genre=ai_series",
      items: take(ai, 12),
    },
    { title: "热门完结", to: "/browse?status=完结", items: completed },
    { title: "热门系列", to: "", items: series },
  ].filter((x) => x.items.length);
  return { day, slot, slides, batches: batches.filter((b) => b.length), rows };
}
export const poolQueries = [
  { genre: "short_play", limit: "36" },
  { genre: "short_play", limit: "36", sort: "最新上架" },
  { genre: "comic_series", limit: "36" },
  { genre: "ai_series", limit: "36" },
  { genre: "short_play", limit: "36", status: "完结" },
] as const;
export function homeFeed(load: (q: Record<string, string>) => Promise<Show[]>) {
  const pools = poolQueries.map(() => [] as Show[]);
  let current: Home | undefined,
    pending: Promise<void> | undefined,
    expires = 0;
  let first: Promise<void> | undefined, signal: (() => void) | undefined;
  async function refresh() {
    let partial = false;
    // Separate warm pools from per-request pagination. Bound concurrent upstream lists.
    let index = 0;
    const work = async () => {
      while (index < pools.length) {
        const i = index++;
        try {
          const q = poolQueries[i];
          const data = await load({ ...q, limit: i === 0 ? "18" : q.limit });
          if (data.length) {
            pools[i] = data;
            if (!current) {
              current = { ...mix(pools, Date.now()), updating: true };
              signal?.();
            }
            if (i === 0 && data.length === 18) {
              const extra = await load({ ...q, cursor: "18", limit: "18" });
              pools[i] = [
                ...new Map(
                  [...data, ...extra].map((item) => [item.id, item]),
                ).values(),
              ];
            }
          } else partial = true;
        } catch {
          partial = true;
        }
      }
    };
    await Promise.all([work(), work(), work()]);
    const now = Date.now();
    if (pools.some((x) => x.length)) current = mix(pools, now);
    expires = now + (partial ? 60000 : period);
  }
  return async () => {
    const now = Date.now();
    if (now >= expires && !pending) {
      first = new Promise((resolve) => {
        signal = resolve;
      });
      pending = refresh().finally(() => {
        signal?.();
        signal = undefined;
        pending = undefined;
      });
    }
    if (!current) await first;
    if (pending && current) return { ...current, updating: true };
    if (!current)
      throw new Fault(503, "FEED_RETRY", "推荐暂时不可用，请稍后重试", 60000);
    if (current.day !== dayOf(now) || current.slot !== Math.floor(now / period))
      current = mix(pools, Date.now());
    return current;
  };
}
