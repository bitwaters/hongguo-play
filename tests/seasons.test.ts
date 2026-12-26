import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { production } from "../apps/api/catalog/index.ts";
import {
  matchSeasons,
  parse,
  seasonLookup,
  seriesFields,
  type Candidate,
} from "../apps/api/catalog/seasons.ts";
const require = createRequire(import.meta.url);
const albumId = "7698946793580530750";
function item(
  n: number,
  title = "长安行第" + n + "季",
  extra: Partial<Candidate> = {},
): Candidate {
  return {
    id: String(52000 + n),
    title,
    count: 80,
    season: n,
    albumId,
    producer: "甲",
    ...extra,
  };
}
const numbers = (r: { season: number }[]) => r.map((x) => x.season);
const noSearch = async () => {
  throw Error("unexpected search");
};

test("detail and the series plan preserve adjacent 64 bit IDs, ignore other cells and preannouncements", async (t) => {
  const http = require("../packages/source/util/http.js");
  const paths: string[] = [];
  const id = "7720199285920238654";
  t.mock.method(http, "send", async (req: { url: string }) => {
    const path = new URL(req.url).pathname;
    paths.push(path);
    const raw = path.includes("directory")
      ? '{"code":0,"data":{"book_info":{"book_id":7720199285920238654,"book_name":"长安行2","album_book_order":"2","serial_count":"1"},"item_data_list":[{"item_id":7720199285920238655,"title":"第1集"}]}}'
      : '{"code":0,"data":[{"show_type":12,"video_data":[{"title":"长安行第4季","series_id":123456,"season_index":4,"episode_cnt":10}]},{"show_type":547,"video_data":[{"series_id":7720199285920238653,"season_index":1,"episode_cnt":98,"title":"长安行"},{"series_id":7720199285920238654,"season_index":2,"episode_cnt":1,"title":"长安行2"},{"series_id":"7720199285920238655","season_index":3,"episode_cnt":0,"title":"长安行3"}]}]}';
    return { text: () => raw, status: 200 };
  });
  const source = production();
  const { meta, episodes } = await source.detail(id);
  assert.equal(episodes[0].id, "7720199285920238655");
  assert.equal(meta.albumId, undefined);
  assert.equal(meta.season, 2);
  const group = await source.seasons!(id);
  assert.deepEqual(
    group.map((r) => r.id),
    ["7720199285920238653", id],
  );
  assert.deepEqual(paths, [
    "/reading/bookapi/directory/all_items/v/",
    "/reading/bookapi/plan/v1/",
  ]);
});

test("title hints never turn dates or ordinary phrases into confirmed seasons", () => {
  for (const title of [
    "守山人的四季",
    "长安行（2024）",
    "长安行2024季",
    "长安行10",
    "长安行三",
    "长安行第3季解说版",
    "2024年",
  ])
    assert.equal(parse(title).explicit, false, title);
  assert.equal(parse("长安行第三季完结篇").season, 3);
  assert.equal(parse("长安行（第二季）").season, 2);
  assert.equal(parse("长安行第二季：故人").base, "长安行:故人");
  assert.equal(seriesFields("长安行10", 10).family, "长安行");
  assert.equal(seriesFields("长安行三", 3).family, "长安行");
  assert.equal(seriesFields("长安行第2季", 3).season, 3);
});

test("one album request covers multiple entries, renamed installments stay manual, no gap renumbering", async () => {
  const first = item(1, "长安行", { genre: "short_play" }),
    second = item(2, "长安行2", { genre: "comic_series", producer: "乙" });
  const last = item(4, "故人归");
  let plans = 0;
  const fetch = seasonLookup(noSearch, {
    plan: async () => {
      plans++;
      return [last, item(3, undefined, { count: 0 }), second, first, first];
    },
    verify: async () => [],
  });
  const [a, b] = await Promise.all([fetch(first), fetch(last)]);
  assert.deepEqual(numbers(a), [1, 2, 4]);
  assert.deepEqual(a, b);
  assert.equal(a[2].showTitle, true);
  assert.equal(a[2].trusted, false);
  assert.equal(a[1].trusted, true);
  assert.deepEqual(await fetch(second), a);
  assert.equal(plans, 1);
});

test("different album, wrong anchor, contradictory IDs and duplicate slots cannot recruit another version", async () => {
  const one = item(1),
    other = item(2, undefined, { albumId: "7698946793580530751" });
  assert.deepEqual(matchSeasons(one, [one, other]), []);
  for (const rows of [
    [one, other],
    [item(2), item(3)],
    [one, item(2), item(2, undefined, { id: "67891" })],
    [one, item(2, undefined, { id: one.id })],
  ]) {
    const fetch = seasonLookup(async () => [one, other], {
      plan: async () => rows,
      verify: async () => [other],
    });
    assert.deepEqual(await fetch(one), []);
  }
});

test("a sparse page still expands, only matching details repair holes and partial results expire", async (t) => {
  let now = 0,
    plans = 0;
  t.mock.method(Date, "now", () => now);
  const first = item(1),
    second = item(2),
    third = item(3);
  const sizes: number[] = [];
  const fetch = seasonLookup(
    async (_, limit) => {
      sizes.push(limit);
      const noise = Array.from({ length: 18 }, (_, n) =>
        item(n + 30, "另一个剧" + n),
      );
      return [first, third, ...noise, ...(limit === 40 ? [second] : [])];
    },
    {
      plan: async () => {
        plans++;
        return [first, third];
      },
      verify: async (ids) => {
        assert.deepEqual(ids, [second.id]);
        return [second];
      },
    },
  );
  assert.deepEqual(numbers(await fetch(third)), [1, 2, 3]);
  assert.deepEqual(sizes, [20, 40]);
  await fetch(second);
  assert.equal(plans, 1);
  now += 301000;
  await fetch(first);
  assert.equal(plans, 2);
});
test("unmarked names and bare numbers share a bounded fallback, without crossing studios or auto-playing", async () => {
  const rows = ["杳春诀", "杳春诀2", "杳春诀三", "杳春诀4"].map((title, i) =>
    item(i + 1, title, {
      albumId: undefined,
      season: undefined,
      producer: i === 3 ? "乙" : "甲",
    }),
  );
  const calls: string[] = [];
  const fetch = seasonLookup(
    async (word) => {
      calls.push(word);
      return rows;
    },
    {
      plan: noSearch,
      verify: async (ids) => rows.filter((r) => ids.includes(r.id)),
    },
  );
  const list = await fetch(rows[0]);
  assert.deepEqual(numbers(list), [1, 2, 3]);
  assert.deepEqual(numbers(await fetch(rows[2])), [1, 2, 3]);
  assert.equal(
    list.some((r) => r.trusted),
    false,
  );
  assert.deepEqual(calls, ["杳春诀", "杳春诀"]);
});
test("new members refresh the album immediately, network failure does not cache an empty day", async (t) => {
  let now = 0,
    n = 0;
  t.mock.method(Date, "now", () => now);
  const fetch = seasonLookup(noSearch, {
    plan: async () => {
      n++;
      if (n === 2) throw Error("offline");
      return n === 1 ? [item(1), item(2)] : [item(1), item(2), item(3)];
    },
    verify: async () => [],
  });
  assert.equal((await fetch(item(1))).length, 2);
  await assert.rejects(fetch(item(3)), { code: "SEASON_RETRY" });
  now += 61000;
  assert.equal((await fetch(item(3))).length, 3);
});

test("albumless same-name series use independent plan anchors and retain announced gaps", async () => {
  const rows = [
    item(1, "长安行", { albumId: undefined }),
    item(2, "长安行2", { albumId: undefined }),
  ];
  const other = rows.map((r) => ({ ...r, id: String(Number(r.id) + 10) }));
  let calls = 0;
  const fetch = seasonLookup(noSearch, {
    plan: async (id) => {
      calls++;
      return rows.some((r) => r.id === id) ? rows : other;
    },
    verify: async () => [],
  });
  for (const list of [rows, other]) {
    const a = await fetch(list[0]);
    assert.deepEqual(
      a.map((r) => r.id),
      list.map((r) => r.id),
    );
    assert(a.every((r) => r.trusted));
  }
  assert.equal(calls, 2);
});

test("an empty plan on a numbered sequel retries separately from standalone titles", async () => {
  const empty = seasonLookup(noSearch, {
    plan: async () => [],
    verify: async () => [],
  });
  assert.deepEqual(
    await empty(
      item(1, "月光", { albumId: undefined, producer: "", season: undefined }),
    ),
    [],
  );
  await assert.rejects(
    empty(item(2, "月光第二季", { albumId: undefined, producer: "" })),
    { code: "SEASON_RETRY" },
  );
});
