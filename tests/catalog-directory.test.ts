import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  Directory,
  monitorDirectory,
  parseDirectory,
} from "../apps/api/catalog/directory.ts";
import type { Show } from "../packages/contracts/index.ts";
const id = "7690209679858732056";
const show = (v: Record<string, unknown>): Show => ({
  id: String(v.series_id),
  title: String(v.title),
  status: String(v.status),
  count: Number(v.episode_cnt),
  intro: "",
  cover: "",
  hero: "",
  actors: [],
  tags: [],
  plays: 0,
});
function response(labels = [1, 2, 3], fields = {}, sid = id) {
  const data = {
    book_info: {
      book_id: sid,
      book_name: "月光",
      serial_count: "3",
      creation_status: "0",
      thumb_url: "https://example.org/?secret=x",
      ...fields,
    },
    item_data_list: labels.map((index, i) => ({
      title: "第" + index + "集",
      item_id: String(70001 + i),
    })),
  };
  return { status: 200, bytes: 500, parse: () => ({ code: 0, data }) };
}
test("holes, duplicate numbers and duplicate IDs do not shift the next episode", () => {
  const a = parseDirectory(id, response([1, 3]), show);
  assert.deepEqual(
    a.episodes.map((e) => e.id),
    ["70001", "", "70002"],
  );
  assert.equal(a.meta.partial, true);
  assert.equal(a.episodes[0].duration, null);
  assert.equal(
    parseDirectory(
      id,
      response(undefined, { creation_status: undefined }),
      show,
    ).meta.status,
    "",
  );
  assert.deepEqual(
    parseDirectory(id, response([1, 2, 2]), show).episodes.map(
      (e) => e.available,
    ),
    [true, false, false],
  );
  const r = response();
  r.parse().data.item_data_list[1].item_id = "70001";
  assert.deepEqual(
    parseDirectory(id, r, show).episodes.map((e) => e.available),
    [false, false, true],
  );
  assert.throws(() => parseDirectory("11111", r, show), {
    code: "DIRECTORY_MISMATCH",
  });
  assert.throws(() => parseDirectory(id, response([3, 1, 2]), show), {
    code: "DIRECTORY_UNMAPPED",
  });
});
test("coalesced cold load, restart, partial snapshot isolation, refusal invalidation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.now(),
    calls = 0,
    r = response();
  t.mock.method(Date, "now", () => now);
  const read = async () => {
    calls++;
    return r;
  };
  const cache = new Directory(read, show, root);
  await Promise.all(Array.from({ length: 30 }, () => cache.get(id)));
  assert.equal(calls, 1);
  assert.equal(cache.stats.merged, 29);
  const folder = join(root, "directory-v1"),
    file = join(folder, id + ".json");
  const raw = await readFile(file, "utf8");
  assert.doesNotMatch(raw, /secret|https:/);
  const restart = new Directory(read, show, root);
  await restart.get(id);
  assert.equal(restart.stats.disk, 1);
  now += 6 * 3600000;
  r = response([1, 3]);
  const partial = await restart.get(id);
  assert.equal(partial.meta.partial, true);
  assert.equal(partial.episodes[2].available, false);
  assert.equal(await readFile(file, "utf8"), raw);
  assert.equal(
    (await new Directory(read, show, root).get(id)).meta.partial,
    true,
  );
  now += 600001;
  r = { ...response(), status: 403 };
  await assert.rejects(restart.get(id), { code: "DIRECTORY_DENIED" });
  assert.deepEqual(await readdir(folder), []);
  await assert.rejects(restart.get(id), { status: 403 });
  assert.equal(calls, 3);
  await writeFile(file, "{");
  await assert.rejects(new Directory(read, show, root).get(id), {
    status: 403,
  });
});
test("transient failures allow only time-bounded stale data and never mask real probes", async (t) => {
  let now = Date.now(),
    calls = 0;
  t.mock.method(Date, "now", () => now);
  const start = now;
  const cache = new Directory(
    async () => (++calls === 1 ? response() : { ...response(), bytes: 0 }),
    show,
  );
  await cache.get(id);
  now += 6 * 3600000;
  assert.equal((await cache.get(id)).meta.staleAt, start);
  assert.equal((await cache.get(id)).meta.staleAt, start);
  assert.equal(calls, 2);
  const monitor = monitorDirectory(cache, async () => "12345");
  for (const expected of [false, true]) {
    now += 600000;
    await monitor.probe();
    assert.equal(monitor.status.alert, expected);
    assert.equal(monitor.status.code, "DIRECTORY_EMPTY");
  }
  assert.equal(calls, 4);
  now = start + 72 * 3600000;
  await assert.rejects(cache.get(id), { code: "DIRECTORY_EMPTY" });
});
test("rate limits respect Retry-After across IDs, expiry and short TTL for serials", async (t) => {
  let now = Date.now(),
    calls = 0;
  t.mock.method(Date, "now", () => now);
  const cache = new Directory(async (sid) => {
    calls++;
    const r = response(undefined, { creation_status: "1" }, sid);
    return calls === 2 ? { ...r, status: 429, retryAfter: "180" } : r;
  }, show);
  assert.equal((await cache.get(id)).meta.status, "连载中");
  now += 599999;
  await cache.get(id);
  assert.equal(calls, 1);
  now += 1;
  await assert.rejects(cache.get(id), { status: 429, delay: 180000 });
  now += 70000;
  await assert.rejects(cache.get("12345"), { status: 429, delay: 110000 });
  assert.equal(calls, 2);
  now += 110000;
  await cache.get("12345");
  assert.equal(calls, 3);
});
test("malformed JSON, business refusal, HTTP removal and timeout remain distinct", async () => {
  assert.throws(
    () =>
      parseDirectory(
        id,
        { ...response(), parse: () => JSON.parse("<html>") },
        show,
      ),
    { code: "DIRECTORY_JSON" },
  );
  assert.throws(
    () =>
      parseDirectory(id, { ...response(), parse: () => ({ code: 123 }) }, show),
    { code: "DIRECTORY_DENIED" },
  );
  assert.throws(
    () => parseDirectory(id, { ...response(), status: 410 }, show),
    { code: "DIRECTORY_REMOVED" },
  );
  const cache = new Directory(async () => {
    throw Object.assign(Error(), { code: "ETIMEDOUT" });
  }, show);
  await assert.rejects(cache.get(id), { code: "DIRECTORY_TIMEOUT" });
  await assert.rejects(cache.get("../bad"), { code: "BAD_INPUT" });
});
