import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Journey,
  Scheduler,
  type Send,
  type Route,
} from "../apps/api/media/nodes.ts";

const media = "v5-reading-video-b.qznovelvod.com";
const alive = (role: "hk" | "sh", path = "direct") => ({
  role,
  path,
  active: 0,
  limit: role === "sh" ? 1 : 5,
  mbps: 0,
  cap: 4,
  to_sv: 0,
  from_sv: 0,
  month: "test",
});

test("V2 chooses by CDN and throttles failed paths only on the same host", () => {
  const s = new Scheduler();
  for (const h of [
    media,
    "v26-reading-videocdn302.qznovelvod.com",
    "v5-ex-reading-video-a.qznovelvod.com",
  ])
    assert.deepEqual(s.routes(h), ["hk", "sh", "sv"]);
  for (const h of ["v3", "v11", "v9", "v6", "other"])
    assert.deepEqual(s.routes(h + "-x.qznovelvod.com"), ["sv", "hk", "sh"]);
  s.note("hk", media, 3000, false, 500);
  assert.equal(s.routes(media, false, 550)[0], "sh");
  assert.equal(s.routes(media, true, 550).includes("sh"), true);
  assert.equal(s.routes(media, false, 91000)[0], "hk");
  s.note("hk", media, 3000, true);
  assert.equal(s.routes(media)[0], "sh");
  s.update("sh", { ...alive("sh"), active: 1 });
  assert.equal(s.routes(media).includes("sh"), true);
});
test("V2 skips offline nodes, deprioritizes relays, verifies recovery", () => {
  const s = new Scheduler();
  s.update("hk", alive("hk", "relay"), 1000);
  s.update("sh", alive("sh", "offline"), 1000);
  assert.deepEqual(s.routes(media, false, 32000), ["sv", "hk"]);
  s.update("hk", alive("hk"), 33000);
  assert.deepEqual(s.routes(media, false, 34000), ["hk", "sv"]);
  s.update("sh", alive("sh"), 34000);
  assert.equal(s.state("sh"), "probing");
  s.update("sh", alive("sh"), 34500);
  assert.deepEqual(s.routes(media, false, 35000), ["hk", "sh", "sv"]);
  assert.deepEqual(s.routes(media, false, 80000), ["sv"]);
});
test("V2.1 monthly alerts and busy meters never cap routes", () => {
  const s = new Scheduler(1, true);
  s.update("hk", {
    ...alive("hk"),
    to_sv: 515000000,
    active: 35,
    mbps: 100,
    cap: 0,
    limit: 0,
    unlimited: true,
  });
  s.update("sh", { ...alive("sh"), active: 10, mbps: 5.8 });
  assert.equal(s.usage(), 1.03);
  assert.deepEqual(s.routes(media), ["hk", "sh", "sv"]);
  assert.deepEqual(s.routes(media, true), ["hk", "sv", "sh"]);
  assert.throws(() => s.update("hk", { ...alive("hk"), limit: 0 }));
  s.note("hk", media, 300, true);
  s.throughput("hk", media, 0.4);
  assert.equal(s.routes(media)[0], "sh");
});
test("V2.1 gateway outages need two misses and two healthy probes", () => {
  const s = new Scheduler();
  s.update("hk", alive("hk"));
  s.miss("hk");
  assert.deepEqual(s.routes(media), ["sh", "sv", "hk"]);
  s.miss("hk");
  assert.deepEqual(s.routes(media), ["sh", "sv"]);
  s.update("hk", alive("hk"));
  assert.deepEqual(s.routes(media), ["sh", "sv", "hk"]);
  s.update("hk", alive("hk"));
  assert.equal(s.routes(media)[0], "hk");
});

const driver = (j: Journey, budget = { used: 0 }, p = new AbortController()) =>
  j.run(media, p.signal, (send) => send("https://" + media + "/a", {}), budget);
function make(send: Send, timeout = 1000) {
  return new Journey(new Scheduler(), send, false, () => {}, 1500, timeout);
}
test("V2 refusal switches once, keeps the complete first body and pins future reads", async () => {
  const calls: Route[] = [];
  const j = make(async (route) => {
    calls.push(route);
    if (route === "hk")
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    return new Response("payload", { headers: { etag: '"strong"' } });
  });
  const budget = { used: 0 };
  const r = await driver(j, budget);
  assert.equal(r.headers.get("etag"), '"strong"');
  assert.equal(await r.text(), "payload");
  assert.equal(await (await driver(j, budget)).text(), "payload");
  assert.deepEqual(calls, ["hk", "sh", "sh"]);
  assert.equal(budget.used, 1);
});
test("V2 never changes paths on auth denial, invalid TLS, rate limit or caller cancellation", async () => {
  for (const status of [401, 403, 429, 503]) {
    let calls = 0;
    const j = make(async () => {
      calls++;
      return new Response(null, { status });
    });
    assert.equal((await driver(j)).status, status);
    assert.equal(calls, 1);
  }
  for (const code of [
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "ERR_MEDIA_ADDRESS",
    "CERT_HAS_EXPIRED",
    "UND_ERR_ABORTED",
  ]) {
    let calls = 0;
    await assert.rejects(
      driver(
        make(async () => {
          calls++;
          throw Object.assign(new Error("Proxy response (403)"), { code });
        }),
      ),
    );
    assert.equal(calls, 1);
  }
  const p = new AbortController();
  p.abort();
  await assert.rejects(
    driver(
      make(async () => assert.fail()),
      { used: 0 },
      p,
    ),
  );
});
test("V2 bounds time to the first payload and attempts across origins", async () => {
  const calls: Route[] = [];
  const j = make(async (route, u, init) => {
    calls.push(route);
    if (route === "hk")
      return new Response(
        new ReadableStream({
          start(c) {
            init.signal!.addEventListener("abort", () =>
              c.error(init.signal!.reason),
            );
          },
        }),
      );
    return new Response("ok");
  }, 25);
  assert.equal(await (await driver(j)).text(), "ok");
  assert.deepEqual(calls, ["hk", "sh"]);
  const b = { used: 0 };
  const down = make(async () => {
    throw Object.assign(new Error(), { code: "ETIMEDOUT" });
  });
  await assert.rejects(driver(down, b), { code: "MEDIA_ENDPOINTS_FAILED" });
  assert.equal(b.used, 2);
});

test("CONNECT busy can fall back but gateway policy denial cannot", async (t) => {
  const { createServer } = await import("node:http");
  const { ProxyAgent } = await import("undici");
  const { tunnelRequest } = await import("../apps/api/media/nodes.ts");
  const proxy = createServer();
  let status = 503;
  proxy.on("connect", (req, sock) => {
    assert.equal(req.url, media + ":443");
    sock.end("HTTP/1.1 " + status + " Rejected\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const binding = proxy.address();
  assert(binding && typeof binding !== "string");
  const agent = new ProxyAgent("http://127.0.0.1:" + binding.port);
  t.after(async () => {
    await agent.destroy();
    proxy.close();
  });
  const calls: Route[] = [];
  const create = () =>
    make(async (route, url, init) => {
      calls.push(route);
      if (route === "hk") return tunnelRequest(agent, url, init);
      return new Response("fallback");
    });
  assert.equal(await (await driver(create())).text(), "fallback");
  status = 403;
  await assert.rejects(driver(create()));
  assert.deepEqual(calls, ["hk", "sh", "hk"]);
});

test("V2.1 a broken body releases the pinned route for guarded resume", async () => {
  const seen: Route[] = [];
  const j = make(async (role) => {
    seen.push(role);
    return new Response("data");
  });
  await (await driver(j)).text();
  j.interrupted(media);
  await (await driver(j, { used: 1 })).text();
  assert.deepEqual(seen, ["hk", "sh"]);
});

test("V2.2 abandoned redirects cannot delay fallback or publish late data", async () => {
  const late = Promise.withResolvers<Response>();
  const seen: Route[] = [];
  let cancelled = false;
  const j = make(async (role) => {
    seen.push(role);
    if (role === "hk") return late.promise;
    return new Response("new");
  }, 35);
  const bailout = setTimeout(
    () => late.reject(Error("late task blocked fallback")),
    600,
  );
  try {
    const r = await driver(j);
    assert.equal(await r.text(), "new");
    assert.deepEqual(seen, ["hk", "sh"]);
    late.resolve(
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      ),
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(cancelled, true);
  } finally {
    clearTimeout(bailout);
  }
});
test("V2.2 cancels a blocked first body and never retries parent cancellation", async () => {
  let closed = false;
  const calls: Route[] = [];
  const j = make(async (role) => {
    calls.push(role);
    if (role === "hk")
      return new Response(
        new ReadableStream({
          cancel() {
            closed = true;
          },
        }),
      );
    return new Response("new");
  }, 35);
  assert.equal(await (await driver(j)).text(), "new");
  assert.equal(closed, true);
  const ctrl = new AbortController();
  const hanging = make(async (role) => {
    calls.push(role);
    return new Promise(() => {});
  }, 200);
  const pending = driver(hanging, { used: 0 }, ctrl);
  ctrl.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(calls, ["hk", "sh", "hk"]);
});
test("V2.2 scheduling adapts to measured latency then expires old samples", () => {
  const s = new Scheduler();
  for (let i = 0; i < 3; i++) {
    s.note("hk", media, 2000, true, 1000 + i);
    s.note("sh", media, 600, true, 1000 + i);
  }
  assert.equal(s.routes(media, false, 2000)[0], "sh");
  assert.equal(s.firstByteBudget("sh", media, true, 2000), 2100);
  assert.equal(s.firstByteBudget("hk", media, true, 2000), 3200);
  assert.equal(s.firstByteBudget("hk", media, false, 2000), 3500);
  assert.equal(s.routes(media, false, 310000)[0], "hk");
  s.update("hk", alive("hk"), 310000, 1900);
  assert.equal(s.routes(media, false, 310100)[0], "sh");
});

test("V2.3 shortens direct Hong Kong cold starts only with backup, retains proven slow path", () => {
  const s = new Scheduler();
  assert.equal(s.firstByteBudget("hk", media, true, 1000), 1950);
  assert.equal(s.firstByteBudget("hk", media, false, 1000), 3500);
  s.update("hk", alive("hk", "relay"), 1000);
  assert.equal(s.firstByteBudget("hk", media, true, 1100), 2600);
  s.update("hk", alive("hk"), 2000);
  s.note("hk", media, 1950, false, 2000);
  assert.equal(s.firstByteBudget("hk", media, true, 2100), 1750);
  assert.equal(s.routes(media, true, 2100)[0], "sh");
  s.note("hk", media, 2170, true, 2500);
  assert.ok(s.firstByteBudget("hk", media, true, 3000) > 2200);
  assert.equal(s.firstByteBudget("hk", media, true, 310000), 1950);
});
test("V2.3 concurrency reflects live work and 15s payload rate without excluding busy routes", () => {
  const s = new Scheduler();
  const release = s.reserve("sh");
  s.update("sh", { ...alive("sh"), mbps: 5.9, active: 1 }, 1000);
  assert.deepEqual(s.routes(media, false, 1200), ["hk", "sv", "sh"]);
  release();
  release();
  assert.equal(s.downloads.sh, 0);
  s.account("sv", 1875000, 3000);
  assert.equal(s.rates(17999).sv, 1);
  assert.equal(s.rates(18000).sv, 0);
  assert.throws(() => new Scheduler(650, true, 0));
});
test("V2.3 downloads release failed and cancelled attempts and keep the winning route until finish", async () => {
  const s = new Scheduler();
  const j = new Journey(
    s,
    async (role) => {
      if (role === "hk")
        throw Object.assign(new Error(), { code: "ECONNRESET" });
      return new Response("ok");
    },
    false,
    () => {},
  );
  const reply = await driver(j);
  assert.deepEqual(s.downloads, { hk: 0, sh: 1, sv: 0 });
  await reply.text();
  j.finish();
  j.finish();
  assert.deepEqual(s.downloads, { hk: 0, sh: 0, sv: 0 });
  const c = new AbortController();
  const k = new Journey(
    s,
    async () => {
      c.abort();
      throw new Error();
    },
    false,
    () => {},
  );
  await assert.rejects(driver(k, { used: 0 }, c));
  assert.equal(
    Object.values(s.downloads).reduce((a, b) => a + b),
    0,
  );
});

test("pinned 503 retries retain one reservation and share the first byte deadline", async () => {
  const s = new Scheduler();
  const attempts: Record<string, unknown>[] = [];
  let tries = 0;
  const j = new Journey(
    s,
    async (route) => {
      assert.equal(route, "hk");
      assert.equal(s.downloads.hk, 1);
      if (++tries === 1) return new Response(null, { status: 503 });
      return new Response(new ReadableStream());
    },
    false,
    (x) => attempts.push(x),
    180,
    1000,
  );
  try {
    assert.equal((await driver(j)).status, 503);
    await assert.rejects(driver(j, { used: 1 }), {
      code: "MEDIA_CONNECT_TIMEOUT",
    });
    assert.deepEqual(
      attempts.map((x) => [x.attempt, x.route, x.status ?? x.code]),
      [
        [1, "hk", 503],
        [2, "hk", "TIMEOUT"],
      ],
    );
    assert.ok(Number(attempts[1].budgetMs) <= 180);
    assert.equal(tries, 2);
  } finally {
    j.finish();
  }
  assert.deepEqual(s.downloads, { hk: 0, sh: 0, sv: 0 });
});

test("bounded progress grace only applies to a second hop on a direct foreground request", async () => {
  for (const [path, warm, total, extra] of [
    ["direct", false, 8200, 300],
    ["relay", false, 8200, 0],
    ["direct", true, 8200, 0],
    ["direct", false, 3800, 0],
  ] as const) {
    const s = new Scheduler();
    s.update("hk", alive("hk", path));
    s.update("sh", alive("sh", "offline"));
    const trace: Record<string, unknown>[] = [];
    let sent = 0;
    const j = new Journey(
      s,
      async () => new Response(null, { status: ++sent === 1 ? 302 : 403 }),
      warm,
      (x) => trace.push(x),
      total,
      500,
      300,
    );
    const response = await j.run(
      media,
      new AbortController().signal,
      async (send) => {
        await send("https://" + media + "/a", {});
        return send("https://" + media + "/b", {});
      },
      { used: 0 },
    );
    j.finish();
    assert.equal(response.status, 403);
    assert.equal(sent, 2);
    assert.equal(trace.length, 1);
    assert.equal(trace[0].budgetMs, 500 + extra);
    assert.equal(trace[0].extended, !!extra);
  }
});

test("experimental comparison requires two recent samples at both idle direct exits", () => {
  for (const enabled of [false, true]) {
    const s = new Scheduler(650, true, 6, enabled);
    s.update("hk", alive("hk"));
    s.update("sh", alive("sh"));
    for (let i = 0; i < 2; i++) {
      assert.equal(s.routes(media)[0], "hk");
      s.note("hk", media, 1850, true);
      s.note("sh", media, 860, true);
    }
    assert.equal(s.routes(media)[0], enabled ? "sh" : "hk");
    assert.equal(s.routes(media, true)[0], "hk");
    assert.equal(s.routes("v26-other.example")[0], "hk");
    const release = s.reserve("sh");
    assert.equal(s.routes(media)[0], "hk");
    release();
    s.update("sh", { ...alive("sh"), mbps: 4 });
    assert.equal(s.routes(media)[0], "hk");
    const later = Date.now() + 301000;
    s.update("hk", alive("hk"), later);
    s.update("sh", alive("sh"), later);
    assert.equal(s.routes(media, false, later)[0], "hk");
  }
});

test("a prewarm reaching its backup host after HK and SV errors can use idle direct SH", async () => {
  const s = new Scheduler();
  s.update("hk", alive("hk"));
  s.update("sh", alive("sh"));
  const backup = "v26-backup.example";
  const tried = new Set<Route>(["hk", "sv"]);
  assert.equal(s.routes(backup, true)[0], "hk");
  assert.equal(s.routes(backup, true, Date.now(), new Set(["hk"]))[0], "sv");
  assert.equal(s.routes(backup, true, Date.now(), tried)[0], "sh");
  const release = s.reserve("sh");
  assert.equal(s.routes(backup, true, Date.now(), tried)[0], "hk");
  release();
  for (const path of ["relay", "offline"]) {
    const t = new Scheduler();
    t.update("sh", alive("sh", path));
    assert.equal(t.routes(backup, true, Date.now(), tried)[0], "hk");
  }
  s.update("sh", { ...alive("sh"), mbps: 4 });
  assert.equal(s.routes(backup, true, Date.now(), tried)[0], "hk");
  s.update("sh", alive("sh"));
  const attempts: Route[] = [];
  const j = new Journey(
    s,
    async (route) => {
      attempts.push(route);
      if (route === "sh") return new Response("ok");
      throw Object.assign(new Error(), {
        code: route === "hk" ? "UND_ERR_CONNECT_TIMEOUT" : "ECONNRESET",
      });
    },
    true,
    () => {},
  );
  const budget = { used: 0 };
  const send = (host: string) =>
    j.run(
      host,
      new AbortController().signal,
      (request) => request("https://" + host + "/media", {}),
      budget,
      host === media,
      true,
    );
  await assert.rejects(send(media), { code: "MEDIA_ENDPOINTS_FAILED" });
  assert.equal(++budget.used, 2);
  assert.equal(await (await send(backup)).text(), "ok");
  j.finish();
  assert.deepEqual(attempts, ["hk", "sv", "sh"]);
  assert.deepEqual(s.downloads, { sv: 0, hk: 0, sh: 0 });
  s.note("sh", backup, 100, false);
  assert.equal(s.routes(backup, true, Date.now(), tried)[0], "hk");
});

import { parseOrigins } from "../apps/api/media/origins.ts";
import { Diagnostics } from "../apps/api/media/diagnostics.ts";
test("custom origins require unique names and Tailscale addresses", () => {
  const a = { name: "east", address: "100.64.0.2" };
  for (const invalid of [
    [],
    [a, a],
    [a, { ...a, address: "100.64.0.3" }],
    [a, { ...a, name: "west" }],
    [{ ...a, name: "sv" }],
    [{ ...a, name: "constructor" }],
    [{ ...a, name: "a/b" }],
    [{ ...a, address: "127.0.0.1" }],
    [{ ...a, address: "100.128.0.2" }],
    [{ ...a, bandwidth_mbps: -1 }],
    [{ ...a, monthly_traffic_gb: "6" }],
    [{ ...a, typo: true }],
  ]) {
    assert.throws(() => parseOrigins(JSON.stringify(invalid)), /MEDIA_ORIGINS/);
  }
});
test("a dual deployment and named gateways share fault, budget and metric handling", () => {
  const origins = parseOrigins(
    JSON.stringify(
      ["east", "west", "north"].map((name, i) => ({
        name,
        address: "100.64.0." + (i + 1),
        bandwidth_mbps: i === 0 ? 6 : 100,
        monthly_traffic_gb: 1,
        bidirectional: false,
      })),
    ),
  );
  const dual = new Scheduler(650, true, 6, false, origins.slice(0, 1));
  assert.deepEqual(dual.routes(media), ["east", "sv"]);
  dual.miss("east");
  dual.miss("east");
  assert.deepEqual(dual.routes(media), ["sv"]);
  const pool = new Scheduler(650, true, 6, false, origins);
  assert.deepEqual(pool.routes(media), ["east", "west", "north", "sv"]);
  pool.update("east", {
    ...alive("hk"),
    role: "east",
    mbps: 5,
    to_sv: 710000000,
    from_sv: 300000000,
  });
  assert.equal(pool.usage("east"), 0.71);
  assert.equal(pool.routes(media)[0], "west");
  pool.miss("west");
  pool.miss("west");
  assert.equal(pool.routes(media)[0], "north");
  const release = pool.reserve("north");
  pool.account("north", 100000, 500);
  assert.ok(pool.rates(1000).north > 0);
  assert.equal(pool.status().north.downloads, 1);
  release();
  release();
  assert.equal(pool.status().north.downloads, 0);
  assert.throws(() => pool.update("north", alive("hk")));
  const stats = new Diagnostics(pool.remotes);
  stats.observe({
    event: "media_request",
    stage: "route",
    route: "north",
    status: 200,
    ms: 246,
  });
  assert.equal(Reflect.get(stats.snapshot(), "north").p50, 246);
});
