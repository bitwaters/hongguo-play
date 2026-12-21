import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { server } from "../apps/api/server.ts";

const host = "192.0.2.10";
const headers = { host, "x-real-ip": "198.51.100.10" };
const url = "/api/v1/instance";
function setup(t: TestContext, cloudflareHost?: string) {
  const root = mkdtempSync(join(tmpdir(), "hg-public-"));
  const { app } = server({
    root,
    webRoot: root,
    publicIp: host,
    cloudflareHost,
  });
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

const domain = "watch.example.com";
const edge = {
  host: domain,
  "x-real-ip": "173.245.48.8",
  "x-forwarded-proto": "http",
  "cf-connecting-ip": "2001:db8::64",
  "cf-visitor": '{"scheme":"https"}',
};

test("Cloudflare HTTPS over HTTP issues a secure cookie and validates the exact browser origin", async (t) => {
  const app = setup(t, domain);
  const page = await app.inject({ url, headers: edge });
  assert.equal(page.statusCode, 200);
  const [cookie] = page.cookies;
  assert.equal(cookie.name, "__Host-hg_view");
  assert.ok(cookie.secure && cookie.httpOnly && cookie.path === "/");
  const request = (origin: string, host = domain) =>
    app.inject({
      method: "DELETE",
      url: "/api/v1/prewarm/unused",
      headers: { ...edge, host, origin },
      cookies: { [cookie.name]: cookie.value },
    });
  assert.equal((await request("https://" + domain)).statusCode, 204);
  assert.equal((await request("http://" + domain)).statusCode, 403);
  assert.equal(
    (await request("https://" + domain + ".invalid")).statusCode,
    403,
  );
  assert.equal(
    (await request("https://" + domain, "another.example.com")).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ url: "/health", headers: edge })).statusCode,
    404,
  );
});

test("Cloudflare HTTP redirects to the configured HTTPS domain with the original path and query", async (t) => {
  const app = setup(t, domain);
  const path = "/search?q=test&limit=1";
  const page = await app.inject({
    url: path,
    headers: {
      ...edge,
      "cf-visitor": '{"scheme":"http"}',
      "x-forwarded-host": "example.invalid",
    },
  });
  assert.equal(page.statusCode, 308);
  assert.equal(page.headers.location, "https://" + domain + path);
  assert.equal(page.cookies.length, 0);
});

test("unverified Cloudflare headers are rejected and cannot affect direct IP access", async (t) => {
  const app = setup(t, domain);
  for (const patch of [
    { "x-real-ip": "198.51.100.7" },
    { "cf-visitor": "invalid" },
    { "cf-visitor": '{"scheme":"ftp"}' },
    { "cf-connecting-ip": "invalid" },
  ]) {
    assert.equal(
      (await app.inject({ url, headers: { ...edge, ...patch } })).statusCode,
      403,
    );
  }
  const local = await app.inject({
    url,
    headers: { ...edge, host: host + ":3100", "x-real-ip": "198.51.100.7" },
  });
  assert.equal(local.statusCode, 200);
  assert.equal(local.cookies[0].name, "hg_view");
});

test("Cloudflare visitors sharing a proxy receive separate rate limits", async (t) => {
  const saved = process.env.API_RPM;
  process.env.API_RPM = "1";
  t.after(() => {
    if (saved === undefined) delete process.env.API_RPM;
    else process.env.API_RPM = saved;
  });
  const app = setup(t, domain);
  const get = (ip: string) =>
    app.inject({ url, headers: { ...edge, "cf-connecting-ip": ip } });
  assert.equal((await get("2001:db8::1")).statusCode, 200);
  assert.equal((await get("2001:db8::1")).statusCode, 429);
  assert.equal((await get("192.0.2.1")).statusCode, 200);
});

test("Cloudflare requires a valid host and public mode", () => {
  assert.throws(() => server({ cloudflareHost: domain }), /CLOUDFLARE_HOST/);
  for (const value of [
    "https://watch.example.com",
    "*.example.com",
    "watch.example.com:80",
    "watch.example.com/",
  ]) {
    assert.throws(
      () => server({ publicIp: host, cloudflareHost: value }),
      /CLOUDFLARE_HOST/,
    );
  }
});

test("anonymous sessions slide with activity, expire after 24 hours and can be renewed from the site", async (t) => {
  const app = setup(t);
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const [first] = (await app.inject({ url, headers })).cookies;
  const touch = (value: string) =>
    app.inject({
      method: "DELETE",
      url: "/api/v1/prewarm/unused",
      headers: { ...headers, origin: "https://" + host },
      cookies: { [first.name]: value },
    });
  const day = 86400000;
  now += day - 1;
  assert.equal((await touch(first.value)).statusCode, 204);
  now += 1000;
  assert.equal((await touch(first.value)).statusCode, 204);
  now += day;
  assert.equal((await touch(first.value)).statusCode, 401);
  const refreshed = await app.inject({
    url,
    headers,
    cookies: { [first.name]: first.value },
  });
  const [second] = refreshed.cookies;
  assert.notEqual(second.value, first.value);
  assert.equal((await touch(second.value)).statusCode, 204);
  assert.equal((await touch(first.value)).statusCode, 401);
});

test("cover bursts stay limited independently of catalog and playback requests", async (t) => {
  const saved = process.env.API_RPM;
  process.env.API_RPM = "1";
  t.after(() => {
    if (saved === undefined) delete process.env.API_RPM;
    else process.env.API_RPM = saved;
  });
  const root = mkdtempSync(join(tmpdir(), "hg-budget-"));
  const { app } = server({
    root,
    webRoot: root,
    publicIp: host,
    source: {
      image: async () => ({ type: "image/png", data: Buffer.from([1]) }),
    } as unknown as import("../apps/api/catalog/index.ts").Source,
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const path of ["/api/v1/images/cover", url]) {
    assert.equal((await app.inject({ url: path, headers })).statusCode, 200);
    assert.equal((await app.inject({ url: path, headers })).statusCode, 429);
  }
});

test("only public cover images without a new cookie allow private browser caching", async (t) => {
  for (const publicIp of [host, undefined]) {
    const root = mkdtempSync(join(tmpdir(), "hg-cover-"));
    const { app } = server({
      root,
      webRoot: root,
      publicIp,
      source: {
        image: async () => ({ type: "image/png", data: Buffer.from([1]) }),
      } as unknown as import("../apps/api/catalog/index.ts").Source,
    });
    t.after(async () => {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    });
    const image = "/api/v1/images/cover";
    const initial = await app.inject({ url: image, headers });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.headers["cache-control"], "private, no-store");
    const [cookie] = initial.cookies;
    const cookies = { [cookie.name]: cookie.value };
    const next = await app.inject({ url: image, headers, cookies });
    assert.equal(next.statusCode, 200);
    assert.equal(
      next.headers["cache-control"],
      publicIp ? "private, max-age=300" : "private, no-store",
    );
    const api = await app.inject({ url, headers, cookies });
    assert.equal(api.headers["cache-control"], "private, no-store");
  }
});

test("versioned modules cache only for an existing viewer, local diagnostics stay private", async (t) => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "hg-version-"));
  const dir = "hevc/9eaebd418de7a2473c9f";
  mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, dir, "player.mjs"), "export {}");
  const { app } = server({ root, webRoot: root, publicIp: host });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const url = "/" + dir + "/player.mjs";
  const a = await app.inject({ headers, url });
  assert.equal(a.headers["cache-control"], "private, no-store");
  const [v] = a.cookies;
  const cookies = { [v.name]: v.value };
  const b = await app.inject({ headers, cookies, url });
  assert.equal(
    b.headers["cache-control"],
    "private, max-age=31536000, immutable",
  );
  const absent = await app.inject({
    headers,
    cookies,
    url: "/" + dir + "/worker.mjs",
  });
  assert.equal(absent.statusCode, 404);
  assert.equal(absent.headers["cache-control"], "private, no-store");
  const health = async (h: Record<string, string>) =>
    app.inject({ url: "/health", headers: { ...h, "x-hongguo-monitor": "1" } });
  assert.equal((await health(headers)).statusCode, 404);
  const internal = (await health({ host: "127.0.0.1:3100" })).json();
  assert.ok(internal.recent);
  assert.equal(internal.experience.attempts, 0);
  assert.equal(internal.warm.adopted, 0);
  assert.equal(
    (await health({ host: "127.0.0.1", "x-forwarded-for": "192.0.2.3" })).json()
      .experience,
    undefined,
  );
  assert.equal(
    (await health({ host: "127.0.0.1", "x-real-ip": "192.0.2.3" })).json()
      .recent,
    undefined,
  );
});

test("a pinned HTTPS proxy accepts same-origin viewers only from known peers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-edge-"));
  const origin = "https://watch.example.org:8443";
  const { app } = server({
    root,
    webRoot: root,
    siteUrl: origin,
    trustedProxies: "192.0.2.2,2001:db8:1::/64",
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const edge = {
    "x-forwarded-proto": "https",
    host: "watch.example.org:8443",
    "x-real-ip": "203.0.113.8",
  };
  const get = (
    patch: Record<string, string | undefined> = {},
    remoteAddress = "192.0.2.2",
    path = url,
  ) => app.inject({ url: path, remoteAddress, headers: { ...edge, ...patch } });
  const page = await get();
  assert.equal(page.statusCode, 200);
  const [c] = page.cookies;
  assert.ok(c.secure && c.httpOnly && c.name === "__Host-hg_view");
  for (const patch of [
    { host: "untrusted.example.org:8443" },
    { host: "watch.example.org" },
    { "x-forwarded-proto": "http" },
    { "x-forwarded-proto": "https,http" },
    { "x-real-ip": "bad" },
  ])
    assert.equal((await get(patch)).statusCode, 403);
  assert.equal((await get({}, "192.0.2.3")).statusCode, 403);
  assert.equal((await get({}, "2001:db8:1::5")).statusCode, 200);
  assert.equal((await get({}, "192.0.2.2", "/health")).statusCode, 404);
  assert.equal(
    (
      await app.inject({ url: "/health", headers: { host: "127.0.0.1:3100" } })
    ).json().ready,
    false,
  );
  for (const [source, code] of [
    [origin, 204],
    ["https://other.example.org", 403],
    ["http://watch.example.org:8443", 403],
  ] as const) {
    const resp: { statusCode: number } = await app.inject({
      method: "DELETE",
      url: "/api/v1/prewarm/unused",
      remoteAddress: "::ffff:192.0.2.2",
      headers: { ...edge, origin: source },
      cookies: { [c.name]: c.value },
    });
    assert.equal(resp.statusCode, code);
  }
});
test("proxy setup fails closed on an ambiguous origin, an open trust list, or conflicting modes", () => {
  for (const siteUrl of [
    "https://abc.example/user",
    "http://abc.example",
    "https://login@abc.example",
    "https://a/?x",
    "https://foo#bar",
  ])
    assert.throws(() => server({ siteUrl }), /SITE_URL/);
  const siteUrl = "https://watch.example.org";
  for (const trustedProxies of ["0.0.0.0/0", "::/0", "none"])
    assert.throws(() => server({ siteUrl, trustedProxies }), /TRUSTED_PROXIES/);
  for (const extra of [
    { publicIp: host },
    { secret: "abc" },
    { cloudflareHost: "cf.example.org" },
  ])
    assert.throws(() => server({ siteUrl, ...extra }), /SITE_URL/);
});
test("public HTTP with a custom listener uses the browser origin", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-port-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const port of [80, 8248]) {
    const { app } = server({
      root,
      webRoot: root,
      publicIp: host,
      publicPort: port,
    });
    try {
      const edge = { ...headers, host: host + ":" + port };
      const [cookie] = (await app.inject({ url, headers: edge })).cookies;
      const origin = new URL("http://" + edge.host).origin;
      const resp: { statusCode: number } = await app.inject({
        method: "DELETE",
        url: "/api/v1/prewarm/unused",
        headers: { ...edge, origin },
        cookies: { [cookie.name]: cookie.value },
      });
      assert.equal(resp.statusCode, 204);
    } finally {
      await app.close();
    }
  }
});
