import { createRequire } from "node:module";
import type { Genre, Season } from "../../../packages/contracts/index.ts";
import { Memo, Fault } from "../common.ts";
const util = createRequire(import.meta.url)(
  "../../../packages/source/util/season.js",
);

type Parsed = {
  base: string;
  season: number;
  explicit: boolean;
  weak?: boolean;
};
export const parse = (title: string): Parsed => util.parseSeason(title);
const hint = (title: string): Parsed => util.seasonHint(title);
export const clean = (s: string): string =>
  util.normalizeTitle(s.normalize("NFKC"));
const studio = (s: string) =>
  s.normalize("NFKC").replace(/\s/g, "").toLowerCase();
const validId = (id: string) => /^\d{5,22}$/.test(id);
const validSeason = (n?: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 999;

export function seriesFields(title: string, index?: number, album?: string) {
  const albumId = album && validId(album) ? album : undefined;
  const part = validSeason(index) ? hint(title) : parse(title);
  const season = validSeason(index)
    ? index
    : part.explicit
      ? part.season
      : undefined;
  return { albumId, season, family: season ? clean(part.base) : undefined };
}

export type Candidate = {
  id: string;
  title: string;
  count: number | null;
  producer: string;
  genre?: Genre;
  season?: number;
  albumId?: string;
};
type Sources = {
  plan: (id: string) => Promise<Candidate[]>;
  verify: (ids: string[]) => Promise<Candidate[]>;
};
const usable = (r: Candidate) =>
  validId(r.id) && !!r.title && (r.count === null || r.count > 0);

// Only a row anchored by the requested ID can establish album membership.
// Zero-count announcements still occupy their slot, but are never links.
function confirmed(current: Candidate, rows: Candidate[]) {
  const anchor = rows.find((r) => r.id === current.id);
  if (
    !anchor ||
    !usable(anchor) ||
    clean(anchor.title) !== clean(current.title) ||
    !validSeason(anchor.season) ||
    (current.season && anchor.season !== current.season)
  )
    return [];
  const seen = new Map<string, number>();
  const slots = new Map<number, string>();
  for (const r of rows) {
    if (
      !validId(r.id) ||
      !validSeason(r.season) ||
      (r.albumId && r.albumId !== current.albumId) ||
      (seen.has(r.id) && seen.get(r.id) !== r.season) ||
      (slots.has(r.season) && slots.get(r.season) !== r.id)
    )
      return [];
    seen.set(r.id, r.season);
    slots.set(r.season, r.id);
  }
  return rows.map((r) => ({ ...r, albumId: current.albumId }));
}

export function matchSeasons(
  current: Candidate,
  rows: Candidate[],
  planned = false,
): Season[] {
  const cur = hint(current.title),
    key = clean(cur.base);
  if (!key || !usable(current)) return [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const indexed = byId.get(current.id);
  const genre = current.genre || indexed?.genre;
  const producer = studio(current.producer || indexed?.producer || "");
  const album = current.albumId;
  const anchored = planned || !!album;
  if (anchored && !current.season && !indexed?.season && !cur.explicit)
    return [];
  const number = current.season || indexed?.season || cur.season;
  if (indexed?.albumId && indexed.albumId !== album) return [];
  if (anchored && indexed?.season && indexed.season !== number) return [];
  byId.set(current.id, { ...current, producer, season: number });
  const groups = new Map<number, Candidate[]>();
  for (const r of byId.values()) {
    if (!usable(r) || r.albumId !== album) continue;
    const p = hint(r.title);
    if (!anchored) {
      if (clean(p.base) !== key || (genre && r.genre && r.genre !== genre))
        continue;
      // A bare number or an unnumbered first installment needs corroboration.
      if (
        r.id !== current.id &&
        (!p.explicit || cur.weak || p.weak) &&
        (!producer || studio(r.producer) !== producer)
      )
        continue;
    }
    const num = r.season || (anchored && !p.explicit ? undefined : p.season);
    if (!validSeason(num)) continue;
    const group = groups.get(num) ?? [];
    group.push(r);
    groups.set(num, group);
  }
  const first = groups.get(1);
  const primary = first?.length === 1 ? clean(hint(first[0].title).base) : key;
  const result: Season[] = [];
  for (const [season, group] of groups) {
    const same = group.filter(
      (r) => producer && studio(r.producer) === producer,
    );
    const row =
      season === number
        ? current
        : group.length === 1
          ? group[0]
          : !anchored && same.length === 1
            ? same[0]
            : null;
    if (!row) continue;
    const part = hint(row.title);
    const sameName = clean(part.base) === primary;
    const trusted = anchored
      ? sameName &&
        group.length === 1 &&
        !!byId.get(row.id)?.season &&
        !!indexed?.season &&
        (!(part.explicit || part.weak) || part.season === season)
      : !!producer &&
        same.length === 1 &&
        same[0].id === row.id &&
        !!indexed &&
        studio(indexed.producer) === producer &&
        clean(indexed.title) === clean(current.title) &&
        !cur.weak &&
        !part.weak &&
        (cur.explicit || part.explicit);
    result.push({
      id: row.id,
      title: row.title,
      count: row.count,
      season,
      trusted,
      ...(!sameName ? { showTitle: true } : {}),
    });
  }
  return result.length > 1 && result.some((r) => r.id === current.id)
    ? result.sort((a, b) => a.season - b.season)
    : [];
}

const minute = 60_000;
function hasGap(rows: Candidate[], current: Candidate) {
  const numbers = new Set(
    [...rows, current]
      .map((r) => r.season || hint(r.title).season)
      .filter(validSeason),
  );
  return numbers.size < Math.max(0, ...numbers);
}

type Pool = {
  planned?: boolean;
  rows: Candidate[];
  ttl: number;
  failed?: boolean;
};
export function seasonLookup(
  search: (q: string, limit: number) => Promise<Candidate[]>,
  sources?: Sources,
) {
  const memo = new Memo<Pool>();
  async function load(current: Candidate): Promise<Pool> {
    const { albumId } = current;
    let direct: Candidate[] = [];
    let failed = false;
    if (sources) {
      try {
        const plan = await sources.plan(current.id);
        if (!albumId && !plan.length && current.season && current.season > 1)
          return { rows: [], failed: true, ttl: minute };
        direct = confirmed(current, plan);
        // A plan is scoped to the requested ID. Never mix it with name
        // search results from a different edition when album IDs are absent.
        if (!albumId && plan.length)
          return {
            rows: direct,
            planned: true,
            ttl:
              direct.length > 1 &&
              !hasGap(direct, current) &&
              direct.every(usable)
                ? 360 * minute
                : 10 * minute,
          };
        if (direct.length > 1 && !hasGap(direct, current)) {
          return {
            rows: direct,
            ttl: direct.some((r) => !usable(r)) ? 15 * minute : 6 * 60 * minute,
          };
        }
      } catch {
        failed = true;
      }
    }
    if (sources && !albumId && !current.producer)
      return { rows: [], failed, ttl: failed ? minute : 10 * minute };
    const part = hint(current.title);
    const key = clean(part.base);
    const word = part.explicit ? util.seasonKeyword(part.base) : part.base;
    if (!word || word.length > 60) return { rows: direct, ttl: 5 * minute };
    const found = new Map<string, Candidate>();
    const add = (rows: Candidate[]) => {
      for (const r of rows)
        if (usable(r) && clean(hint(r.title).base) === key) found.set(r.id, r);
    };
    try {
      const first = await search(word, 20);
      add(first);
      if (
        first.length >= 20 &&
        (hasGap([...found.values()], current) ||
          found.size >= 19 ||
          (albumId && found.size < 2))
      )
        add(await search(word, 40));
      if (
        (part.explicit || part.weak || albumId) &&
        (found.size < 2 || hasGap([...found.values()], current))
      ) {
        const alternate = part.explicit
          ? part.base
          : util.seasonKeyword(part.base);
        if (alternate !== word && alternate.length <= 60)
          add(await search(alternate, 20));
      }
    } catch {
      failed = true;
    }
    const candidates = [...found.values()].slice(0, 40);
    let extra = candidates;
    // Search hits are suggestions only. Check their details in bounded batches
    // before mixing them with a series, including same-name remakes.
    if (sources && candidates.some((r) => r.id !== current.id)) {
      extra = [];
      const ids = candidates
        .map((r) => r.id)
        .filter((id) => id !== current.id && !direct.some((r) => r.id === id))
        .slice(0, 3);
      try {
        const verified = ids.length ? await sources.verify(ids) : [];
        if (verified.length < ids.length) failed = true;
        const checked = new Map(verified.map((r) => [r.id, r]));
        for (const r of candidates) {
          if (r.id === current.id) {
            extra.push({ ...r, albumId, season: current.season });
            continue;
          }
          const meta = checked.get(r.id);
          if (
            !meta ||
            meta.albumId !== albumId ||
            (r.albumId && r.albumId !== albumId)
          )
            continue;
          extra.push({
            ...meta,
            producer: meta.producer || r.producer,
            genre: meta.genre || r.genre,
          });
        }
      } catch {
        failed = true;
      }
    }
    const rows = [...extra, ...direct];
    const matched = matchSeasons(current, rows);
    if (failed && !matched.length && !direct.length)
      return { rows: [], failed: true, ttl: minute };
    const partial =
      albumId ||
      hasGap(rows, current) ||
      failed ||
      matched.some((r) => !r.trusted);
    return {
      rows,
      ttl: partial
        ? 5 * minute
        : !matched.length
          ? 30 * minute
          : 24 * 60 * minute,
    };
  }
  return async (current: Candidate) => {
    const base = clean(hint(current.title).base);
    if (!base || !validId(current.id)) return [];
    const key = current.albumId
      ? "album:" + current.albumId
      : sources
        ? "series:" + current.id
        : "title:" + base;
    const read = () =>
      memo.get(key, 24 * 60 * minute, async () => {
        try {
          return await load(current);
        } catch {
          return { rows: [], failed: true, ttl: minute };
        }
      });
    // Refresh once when entering through a newly released member absent from
    // the previously cached album. Never substitute a different series ID.
    const cached = memo.entries.get(key);
    if (
      current.albumId &&
      cached &&
      !cached.pending &&
      cached.end > Date.now()
    ) {
      const pool = await cached.value;
      if (
        pool.rows.length &&
        !pool.rows.some((r) => r.id === current.id && usable(r)) &&
        memo.entries.get(key) === cached
      )
        memo.entries.delete(key);
    }
    const promise = read();
    const pool = await promise;
    const entry = memo.entries.get(key);
    if (entry?.value === promise)
      entry.end = Math.min(entry.end, Date.now() + pool.ttl);
    if (pool.failed)
      throw new Fault(503, "SEASON_RETRY", "其他季暂时不可用", minute);
    if (pool.planned) return matchSeasons(current, pool.rows, true);
    const list = matchSeasons(current, pool.rows);
    if (current.albumId || !sources) return list;
    // Name-only fallbacks are manual and require matching production credits.
    const origin = studio(current.producer);
    if (!origin) return [];
    const eligible = new Set(
      pool.rows.filter((r) => studio(r.producer) === origin).map((r) => r.id),
    );
    const manual = list.filter(
      (r) => r.id === current.id || eligible.has(r.id),
    );
    return manual.length > 1
      ? manual.map((r) => ({ ...r, trusted: false }))
      : [];
  };
}
