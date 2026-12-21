import test from "node:test";
import assert from "node:assert/strict";
import {
  dayOf,
  mix,
  homeFeed,
  matchSeasons,
  parse,
  seasonLookup,
} from "../apps/api/catalog/discovery.ts";
import type { Show } from "../packages/contracts/index.ts";
const clock = Date.parse("2026-03-20T15:59:59Z");
const pools = Array.from({ length: 5 }, (_, i) =>
  Array.from({ length: 36 }, (_, j) => {
    const id = (10000 + i * 100 + j).toString();
    return {
      id,
      title: "测试" + id,
      cover: "image",
      intro: "",
      count: 5,
      hero: "",
      actors: [],
      tags: [],
      plays: 1,
      status: "",
    } as Show;
  }),
);
test("daily picks balance channels, shift at midnight China time and exclude series duplicates", () => {
  const one = mix(pools, clock);
  assert.equal(dayOf(clock) + 1, dayOf(clock + 1000));
  assert.equal(one.slides.length, 6);
  assert.deepEqual(one, mix(pools, clock));
  assert.notDeepEqual(one.batches[0], mix(pools, clock + 1000).batches[0]);
  assert.notDeepEqual(one.slides, mix(pools, clock + 7200000).slides);
  const items = structuredClone(pools);
  items[2].forEach((s, i) => {
    s.family = "comic" + Math.trunc(i / 2);
    s.season = (i % 2) + 1;
  });
  items[0][4] = items[1][4];
  const r = mix(items, clock);
  const keys = [
    ...r.slides,
    ...r.batches.flat(),
    ...r.rows.flatMap((x) => x.items),
  ].map((x) => x.family || x.id);
  assert.equal(keys.length, new Set(keys).size);
  assert.equal(r.batches.length, 3);
});
test("pool requests coalesce and keep their last good rows on transient failure", async (t) => {
  let at = clock,
    calls = 0,
    fail = false;
  t.mock.method(Date, "now", () => at);
  const fetch = homeFeed(async (q) => {
    calls++;
    if (fail) throw Error("offline");
    return q.cursor
      ? pools[0].slice(18)
      : q.limit === "18"
        ? pools[0].slice(0, 18)
        : pools[q.sort ? 1 : q.status ? 4 : q.genre === "ai_series" ? 3 : 2];
  });
  const views = await Promise.all(Array.from({ length: 10 }, () => fetch()));
  assert.ok(views.every((v) => v.slides.length));
  await new Promise((resolve) => setImmediate(resolve));
  const full = await fetch();
  assert.ok(!full.updating && full.rows.length >= 4);
  assert.equal(calls, 6);
  fail = true;
  at += 7200001;
  assert.ok((await fetch()).slides.length);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    (await fetch()).rows.map((x) => x.title),
    full.rows.map((x) => x.title),
  );
});
const row = (title: string, id: number, producer = "甲") => ({
  title,
  id: String(id + 10000),
  producer,
  count: 9,
});
test("exact titles, distinct season IDs, no derivatives, studio conflicts manual only", () => {
  const now = row("万妖图录传第十六季", 16);
  assert.equal(parse(now.title).season, 16);
  const entries = [
    now,
    row("万妖图录传第十五季", 15),
    row("万妖图录传第一季", 1, "乙"),
    row("万妖图录传之云州异客", 51),
    row("万妖图录传第4季解说版", 30),
    row("万妖图录传（2025）", 5),
    row("万妖图录传第2季", 22, "乙"),
    row("万妖图录传第二季", 23, "丙"),
  ];
  assert.deepEqual(
    matchSeasons(now, entries).map((x) => [x.season, x.trusted]),
    [
      [1, false],
      [15, true],
      [16, true],
    ],
  );
  assert.deepEqual(
    matchSeasons({ ...now, genre: "comic_series" }, [
      now,
      { ...entries[1], genre: "short_play" },
    ]),
    [],
  );
  assert.equal(matchSeasons(now, [entries[1]])[0].trusted, false);
});
test("season lookup shares in-flight search across seasons and backs off failed requests", async (t) => {
  const first = row("风云第一季", 1),
    second = row("风云第二季", 2);
  let now = 0,
    n = 0;
  t.mock.method(Date, "now", () => now);
  const fetch = seasonLookup(async (q) => {
    assert.equal(q, "风云第");
    if (++n === 1) throw Error("network");
    return [first, second];
  });
  await assert.rejects(fetch(first), { code: "SEASON_RETRY" });
  now += 30000;
  await assert.rejects(fetch(second), { code: "SEASON_RETRY" });
  now += 30001;
  const result = await Promise.all([fetch(first), fetch(second)]);
  assert.equal(n, 2);
  assert.deepEqual(result[0], result[1]);
  assert.equal(result[1].length, 2);
  now += 12 * 3600000;
  await fetch(second);
  assert.equal(n, 2);
});

test("rank cursors, channel routing and mixed pages preserve their separate positions", async (t) => {
  const { createRequire } = await import("node:module");
  const client = createRequire(import.meta.url)(
    "../packages/source/service/client.js",
  );
  const { production } = await import("../apps/api/catalog/index.ts");
  const items = [{ series_id: "123456", title: "万妖图录传第十六季" }];
  const rank = t.mock.method(client, "rankPage", async () => ({
    items,
    nextOffset: 48,
    hasMore: true,
  }));
  const calls: string[] = [];
  t.mock.method(
    client,
    "browsePage",
    async (g: string, o: { limit: number }, _: string[], skip: number) => {
      calls.push(g + "@" + skip + "+" + o.limit);
      return {
        items: items.map((row) => ({ ...row, series_id: g + skip })),
        nextSkip: skip + 1,
        hasMore: g !== "comic_series",
      };
    },
  );
  const source = production();
  const page = await source.list({
    genre: "comic_series",
    board: "hot",
    cursor: "24",
    limit: "24",
  });
  assert.equal(page.next, 48);
  assert.equal(page.items[0].season, 16);
  assert.equal(page.items[0].genre, "comic_series");
  assert.equal(
    (await source.list({ genre: "short_play", board: "hot" })).items[0].genre,
    "short_play",
  );
  assert.equal(rank.mock.callCount(), 1);
  const first = await source.list({ genre: "all", limit: "3" });
  assert.equal(first.offsets, "1,-1,1");
  await source.list({
    genre: "all",
    limit: "3",
    cursor: "3",
    offsets: first.offsets!,
  });
  assert.deepEqual(calls.slice(-2), ["short_play@1+2", "ai_series@1+1"]);
  await assert.rejects(source.list({ genre: "all", offsets: "0,-2,1" }), {
    code: "BAD_INPUT",
  });
});

test("no upstream data returns a retryable error and partial feeds recover", async (t) => {
  let now = clock,
    ok = false;
  t.mock.method(Date, "now", () => now);
  const home = homeFeed(async () => (ok ? [pools[1][2]] : []));
  await assert.rejects(home(), { code: "FEED_RETRY" });
  now += 61000;
  ok = true;
  const partial = await home();
  assert.equal(partial.slides.length, 1);
  assert.equal(partial.batches.flat().length, 1);
});
