export const genres = {
  short_play: "真人剧",
  comic_series: "漫剧",
  ai_series: "AI 短剧",
} as const;
export type Genre = keyof typeof genres;
export type Season = {
  id: string;
  title: string;
  season: number;
  count: number | null;
  trusted: boolean;
  /** Show the original title for a differently named installment. */
  showTitle?: boolean;
};
export type Home = {
  updating?: boolean;
  day: number;
  slot: number;
  slides: Show[];
  batches: Show[][];
  rows: { title: string; to: string; items: Show[] }[];
};
export type Show = {
  partial?: boolean;
  staleAt?: number;
  genre?: Genre;
  season?: number;
  family?: string;
  albumId?: string;
  id: string;
  title: string;
  cover: string;
  hero: string;
  intro: string;
  count: number | null;
  status: string;
  tags: string[];
  plays: number;
  actors: string[];
};
export type Episode = {
  id: string;
  index: number;
  title: string;
  duration: number | null;
  available: boolean;
};
export type Details = { meta: Show; episodes: Episode[] };
export type Filters = { theme: string[]; status: string[]; sort: string[] };
export type Catalog = {
  offsets?: string;
  items: Show[];
  next: number | null;
  filters: Filters;
};
export type Track = {
  trackId: string;
  codec: "hevc" | "h264";
  width: number;
  height: number;
  audioCodec?: string | null;
  duration?: number | null;
  bitrate: number | null;
  bytes: number | null;
  resourceVersion: string;
};
export type Ability = {
  hevc: boolean;
  h264: boolean;
  soft: boolean;
  samples: number[];
};
export const side = (t: Track) => Math.min(t.width, t.height);
export type Failure = {
  revision: number;
  requestId: string;
  stage: string;
  httpStatus: number | null;
  errorCode: string;
  reason: string;
  retryable: boolean;
  retryAfterMs?: number;
};
export type Playback = {
  sessionId: string;
  instance: string;
  requestId?: string;
  awaitingBytes?: boolean;
  /** Retries already spent on this operation, including upstream media recovery. */
  retryCount?: number;
  expiresAt: string;
  track: Track;
  tracks: Track[];
  path: string;
  state: "preparing" | "ready" | "failed" | "closed" | "expired";
  delivery: "pending" | "full" | "progressive";
  revision: number;
  resourceVersion: string;
  lastError: Failure | null;
  cacheHit: boolean;
};
export function usable(t: Track, a: Ability) {
  return a[t.codec] || (t.codec === "hevc" && a.soft);
}
export function median(a: number[]) {
  const s = a
    .filter((x) => Number.isFinite(x) && x > 0)
    .slice(-3)
    .sort((x, y) => x - y);
  return s.length === 3 ? s[1] : 0;
}
export function choose(tracks: Track[], a: Ability, quality = 0) {
  const all = tracks.filter((t) => usable(t, a));
  const compare = (x: Track, y: Track) =>
    +a[y.codec] - +a[x.codec] ||
    side(y) - side(x) ||
    +(y.codec === "h264") - +(x.codec === "h264");
  const manual =
    quality && all.filter((t) => side(t) === quality).sort(compare)[0];
  if (manual) return manual;
  const speed = median(a.samples),
    known = all.filter((t) => t.bitrate);
  if (speed && known.length) {
    const safe = known.filter((t) => t.bitrate! <= speed * 0.7);
    return safe.length
      ? safe.sort(compare)[0]
      : known.sort((x, y) => x.bitrate! - y.bitrate! || compare(x, y))[0];
  }
  const max = Math.max(...all.map(side).filter((x) => x <= 720 && x > 0));
  const target =
    max > 0 ? max : Math.min(...all.map(side).filter(Boolean), Infinity);
  return (
    all.filter((x) => side(x) === target).sort(compare)[0] ??
    all.sort(compare)[0]
  );
}
