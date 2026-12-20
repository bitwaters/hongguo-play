import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Source } from "../apps/api/catalog/index.ts";
import { server } from "../apps/api/server.ts";
import { hash } from "../apps/api/common.ts";

test("independent API, media and state quotas survive cookie rotation and reset each minute", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-limits-"));
  const source = {
    detail: async () => ({ episodes: [{ id: "ep", available: true }] }),
    resolve: async () => [
      {
        url: "",
        cachedOnly: true,
        track: {
          codec: "h264",
          trackId: "track",
          resourceVersion: "v1",
          width: 720,
          height: 1280,
          bytes: 36,
          bitrate: null,
        },
      },
    ],
  } as unknown as Source;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { app, sessions, store } = server({
    root,
    source,
    publicIp: "192.0.2.10",
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const box = (type: string) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, 12]),
      Buffer.from(type),
      Buffer.alloc(4),
    ]);
  writeFileSync(
    join(store.root, hash("show:ep:track:v1") + ".mp4"),
    Buffer.concat([box("ftyp"), box("moov"), box("mdat")]),
  );
  const headers = {
    host: "192.0.2.10",
    origin: "https://192.0.2.10",
    "x-real-ip": "198.51.100.1",
  };
  const instance = "/api/v1/instance";
  const first = await app.inject({ url: instance, headers });
  const [viewer] = first.cookies;
  const cookies = { [viewer.name]: viewer.value };
  const open = await app.inject({
    method: "POST",
    url: "/api/v1/playbacks",
    headers,
    cookies,
    payload: {
      seriesId: "show",
      episodeId: "ep",
      quality: 720,
      ability: { h264: true, hevc: false, soft: false, samples: [] },
    },
  });
  assert.equal(open.statusCode, 200);
  const { path, sessionId, cacheHit } = open.json();
  assert.equal(cacheHit, true);
  const state = "/api/v1/playbacks/" + sessionId;
  const get = (url: string) =>
    app.inject({ url, headers: { ...headers, range: "bytes=0-0" }, cookies });
  const rejected = (r: typeof first) => {
    assert.equal(r.statusCode, 429);
    assert.equal(r.headers["retry-after"], "60");
  };
  const api = Number(process.env.API_RPM || 180);
  const media = Number(process.env.MEDIA_RPM || 1200);
  const statuses = Number(process.env.STATE_RPM || 180);
  for (let i = 2; i < api; i++)
    assert.equal((await get(instance)).statusCode, 200);
  rejected(await app.inject({ url: instance, headers }));
  assert.equal(
    (
      await app.inject({
        url: instance,
        headers: { ...headers, "x-real-ip": "198.51.100.2" },
      })
    ).statusCode,
    200,
  );
  for (let i = 0; i < media; i++) {
    const piece = await get(path);
    assert.equal(piece.statusCode, 206);
    assert.equal(piece.rawPayload.length, 1);
  }
  rejected(await get(path));
  for (let i = 0; i < statuses; i++)
    assert.equal((await get(state)).statusCode, 200);
  rejected(await get(state));
  assert.equal(sessions.count, 1);
  now += 60000;
  assert.equal((await get(instance)).statusCode, 200);
  assert.equal((await get(path)).statusCode, 206);
  assert.equal((await get(state)).statusCode, 200);
  assert.equal(
    (await app.inject({ method: "DELETE", url: state, headers, cookies }))
      .statusCode,
    204,
  );
  assert.equal(sessions.count, 0);
});
