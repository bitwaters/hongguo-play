import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { server } from "../apps/api/server.ts";

const host = "192.0.2.10";
const headers = { host, "x-real-ip": "198.51.100.10" };
const url = "/api/v1/instance";
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hg-public-"));
  const { app } = server({ root, webRoot: root, publicIp: host });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  return app;
}

test("public HTTPS sessions require the proxy and matching origin", async (t) => {
  const app = setup(t);
  assert.equal((await app.inject({ url, headers: { host } })).statusCode, 403);
  const page = await app.inject({ url, headers });
  assert.equal(page.statusCode, 200);
  const [cookie] = page.cookies;
  assert.equal(cookie.name, "__Host-hg_view");
  assert.ok(cookie.secure && cookie.httpOnly && cookie.path === "/");
  const request = (origin: string, site = "same-origin") =>
    app.inject({
      method: "DELETE",
      url: "/api/v1/prewarm/unused",
      headers: { ...headers, origin, "sec-fetch-site": site },
      cookies: { [cookie.name]: cookie.value },
    });
  assert.equal((await request("http://" + host)).statusCode, 403);
  assert.equal(
    (await request("https://" + host, "cross-site")).statusCode,
    403,
  );
  assert.equal((await request("https://" + host)).statusCode, 204);
  const local = await app.inject({ url, headers: { host: "127.0.0.1:3100" } });
  assert.equal(local.cookies[0].name, "hg_view");
  assert.ok(!local.cookies[0].secure);
});

test("the public HTTP origin works independently of HTTPS certificate availability", async (t) => {
  const app = setup(t);
  const http = { ...headers, host: host + ":3100" };
  const page = await app.inject({ url, headers: http });
  assert.equal(page.statusCode, 200);
  const [cookie] = page.cookies;
  assert.equal(cookie.name, "hg_view");
  assert.ok(!cookie.secure && cookie.httpOnly);
  const request = (origin: string) =>
    app.inject({
      method: "DELETE",
      url: "/api/v1/prewarm/unused",
      headers: { ...http, origin },
      cookies: { [cookie.name]: cookie.value },
    });
  assert.equal((await request("https://" + host)).statusCode, 403);
  assert.equal((await request("http://" + http.host)).statusCode, 204);
});

test("anonymous viewers on different addresses have separate request budgets", async (t) => {
  const saved = process.env.API_RPM;
  process.env.API_RPM = "1";
  t.after(() => {
    if (saved === undefined) delete process.env.API_RPM;
    else process.env.API_RPM = saved;
  });
  const app = setup(t);
  assert.equal((await app.inject({ url, headers })).statusCode, 200);
  assert.equal((await app.inject({ url, headers })).statusCode, 429);
  const other = await app.inject({
    url,
    headers: { ...headers, "x-real-ip": "198.51.100.11" },
  });
  assert.equal(other.statusCode, 200);
});

test("public mode cannot replace the invitation gateway", () => {
  assert.throws(() => server({ publicIp: host, secret: "test" }), /受邀网关/);
  assert.throws(() => server({ publicIp: "invalid" }), /IPv4/);
});
