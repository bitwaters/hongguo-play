import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTracks } from "../apps/api/catalog/kid.ts";
import type { Source } from "../apps/api/catalog/index.ts";
import type { Job, Store } from "../apps/api/media/store.ts";
import { Sessions } from "../apps/api/media/sessions.ts";
import { Fault } from "../apps/api/common.ts";
import { download, EndpointHistory } from "../apps/api/media/transport.ts";

const primary = "https://primary.fqnovelvod.com/episode?slot=1";
const backup = "https://backup.fqnovelvod.com/episode?slot=2";
function tracks(alternate: string) {
  const item = {
    main_url: primary,
    backup_url: alternate,
    video_meta: {
      codec_type: "hevc",
      vwidth: 720,
      vheight: 1280,
      definition: "720p",
    },
  };
  return parseTracks(
    JSON.stringify({ data: { ep: { video_model: { video_list: [item] } } } }),
    "ep",
  );
}
function connectionError(code = "ECONNRESET") {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error(), { code }),
  });
}
function mock(...steps: (Response | Error)[]) {
  const calls: string[] = [];
  const request = async (url: string) => {
    calls.push(url);
    const result = steps.shift();
    if (result instanceof Error) throw result;
    assert.ok(result, "unexpected request");
    return result;
  };
  return {
    calls,
    options: { request, backupUrl: backup, backoffMs: 0, budget: { used: 0 } },
  };
}
const signal = new AbortController().signal;

test("optional URL must be a distinct, valid media endpoint", () => {
  assert.equal(tracks(backup)[0].backupUrl, backup);
  for (const value of [
    "",
    primary,
    "http://backup.fqnovelvod.com/a",
    "https://example.org/a",
  ]) {
    const [row] = tracks(value);
    assert.equal(row.url, primary);
    assert.equal(row.backupUrl, undefined);
  }
});

for (const code of ["ECONNRESET", "ECONNREFUSED"]) {
  test(
    code + " uses one same-track alternative before any response",
    async () => {
      const { calls, options } = mock(
        connectionError(code),
        new Response("abcd"),
      );
      const result = await download(primary, signal, options);
      assert.equal(await result.text(), "abcd");
      assert.deepEqual(calls, [primary, backup]);
      assert.equal(options.budget.used, 1);
    },
  );
}
test("successful primary needs no alternate", async () => {
  const { calls, options } = mock(new Response("primary"));
  assert.equal(
    await (await download(primary, signal, options)).text(),
    "primary",
  );
  assert.deepEqual(calls, [primary]);
});
test("no extra attempts when both connections fail or budget is spent", async () => {
  for (const used of [0, 1, 2]) {
    const { calls, options } = mock(connectionError(), connectionError());
    options.budget.used = used;
    await assert.rejects(download(primary, signal, options), {
      code: used === 2 ? "MEDIA_CONNECT" : "MEDIA_ENDPOINTS_FAILED",
    });
    assert.deepEqual(calls, used === 2 ? [primary] : [primary, backup]);
    assert.equal(options.budget.used, Math.min(2, used + 1));
  }
});
test("invalidate on connection errors only after a failed pair or backup cooldown", async () => {
  const invalidated: string[] = [];
  const source = {
    invalidate(id: string) {
      invalidated.push(id);
    },
  } as Source;
  const sessions = new Sessions(source, {} as Store);
  for (const code of [
    "MEDIA_CONNECT",
    "MEDIA_READ",
    "MEDIA_DENIED",
    "MEDIA_WAIT",
    "MEDIA_TLS",
    "MEDIA_ENDPOINTS_FAILED",
    "MEDIA_BACKUP_COOLDOWN",
  ]) {
    sessions.failed({ failure: new Fault(502, code, "test"), ep: code } as Job);
  }
  assert.deepEqual(invalidated, [
    "MEDIA_ENDPOINTS_FAILED",
    "MEDIA_BACKUP_COOLDOWN",
  ]);
});
test("failure after a backup redirect is not an unreachable pair", async () => {
  const edge = "https://edge.fqnovelvod.com/file";
  const { calls, options } = mock(
    connectionError(),
    new Response(null, { status: 302, headers: { location: edge } }),
    connectionError(),
  );
  await assert.rejects(download(primary, signal, options), {
    code: "MEDIA_CONNECT",
  });
  assert.deepEqual(calls, [primary, backup, edge]);
});

test("a delayed proxy retry can replace a failed session without reserving a slot", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const previous = process.env.FAILED_SESSION_MS;
  process.env.FAILED_SESSION_MS = "90000";
  t.after(() => {
    if (previous === undefined) delete process.env.FAILED_SESSION_MS;
    else process.env.FAILED_SESSION_MS = previous;
  });
  let detached = 0;
  const media = {
    ...tracks(backup)[0],
    track: {
      trackId: "720",
      width: 720,
      height: 1280,
      codec: "hevc" as const,
      bitrate: null,
      bytes: null,
      resourceVersion: "1",
    },
  };
  const store = {
    attach: () => ({
      media,
      retryBudget: { used: 0 },
      ready: Promise.withResolvers(),
    }),
    detach: () => {
      detached++;
    },
  } as unknown as Store;
  const sessions = new Sessions({} as Source, store);
  sessions.limit = 1;
  t.mock.method(sessions, "select", async () => ({
    media,
    tracks: [media.track],
  }));
  const input = { seriesId: "show", episodeId: "ep" };
  const first = await sessions.start("viewer", input, "open", () => true);
  const job = sessions.lookup("viewer", first.sessionId).job;
  job.failure = new Fault(502, "MEDIA_ENDPOINTS_FAILED", "test");
  sessions.failed(job);
  assert.equal(sessions.count, 0);
  assert.equal(detached, 1);
  now += 60_500;
  sessions.sweep();
  assert.throws(() => sessions.lookup("another", first.sessionId), {
    status: 404,
  });
  const next = await sessions.start(
    "viewer",
    { ...input, previous: first.sessionId, retryCount: 2 },
    "retry",
    () => true,
  );
  assert.notEqual(next.sessionId, first.sessionId);
  assert.equal(sessions.count, 1);
  assert.equal(detached, 1);
  now += 29_500;
  sessions.sweep();
  assert.throws(() => sessions.lookup("viewer", first.sessionId), {
    status: 404,
  });
  assert.equal(sessions.count, 1);
});
test("no alternate on denial, throttling, certificate or address errors", async () => {
  for (const failure of [
    ...[401, 403, 404, 410, 429].map(
      (status) => new Response(null, { status }),
    ),
    new Response(null, { status: 503, headers: { "Retry-After": "5" } }),
    connectionError("CERT_HAS_EXPIRED"),
    connectionError("ERR_MEDIA_ADDRESS"),
  ]) {
    const { calls, options } = mock(failure);
    await assert.rejects(download(primary, signal, options));
    assert.deepEqual(calls, [primary]);
    assert.equal(options.budget.used, 0);
  }
});
test("never switch hosts after receiving a redirect", async () => {
  const target = "https://edge.fqnovelvod.com/file";
  const { calls, options } = mock(
    new Response(null, { status: 302, headers: { location: target } }),
    connectionError(),
  );
  await assert.rejects(download(primary, signal, options), {
    code: "MEDIA_CONNECT",
  });
  assert.deepEqual(calls, [primary, target]);
});
test("alternate is checked independently at the transport boundary", async () => {
  const { calls, options } = mock(connectionError());
  options.backupUrl = "https://example.org/video";
  await assert.rejects(download(primary, signal, options), {
    code: "MEDIA_TARGET",
  });
  assert.deepEqual(calls, [primary]);
});
test("an incomplete body cannot switch endpoints", async () => {
  const { calls, options } = mock(
    new Response("abc", { headers: { "content-length": "5" } }),
  );
  const r = await download(primary, signal, options);
  await assert.rejects(r.text(), { code: "MEDIA_SHORT" });
  assert.deepEqual(calls, [primary]);
});
test("abort cancels a pending fallback", async () => {
  const ctrl = new AbortController();
  const { calls, options } = mock(connectionError());
  await assert.rejects(
    download(primary, ctrl.signal, {
      ...options,
      trace: (t) => {
        if (t.stage === "retry") ctrl.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(calls, [primary]);
});

test("recent connections rank only the supplied endpoints and expire", async (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const history = new EndpointHistory();
  const first = mock(connectionError(), new Response("fallback"));
  await (await download(primary, signal, { ...first.options, history })).text();
  assert.deepEqual(first.calls, [primary, backup]);
  const second = mock(new Response("ok"));
  await (
    await download(primary, signal, { ...second.options, history })
  ).text();
  assert.deepEqual(second.calls, [backup]);
  assert.equal(second.options.budget.used, 0);
  const restricted = mock(new Response(null, { status: 403 }));
  await assert.rejects(
    download(primary, signal, { ...restricted.options, history }),
    { code: "MEDIA_DENIED" },
  );
  assert.deepEqual(restricted.calls, [backup]);
  assert.equal(restricted.options.budget.used, 0);
  const unrelated = mock(new Response("new"));
  const url = "https://third.fqnovelvod.com/new";
  await (
    await download(url, signal, {
      ...unrelated.options,
      backupUrl: undefined,
      history,
    })
  ).text();
  assert.deepEqual(unrelated.calls, [url]);
  now += 300001;
  const expired = mock(new Response("fresh"));
  await (
    await download(primary, signal, { ...expired.options, history })
  ).text();
  assert.deepEqual(expired.calls, [primary]);
});
test("an alternate chosen first can only fall back once and never ignores Retry-After", async () => {
  const history = new EndpointHistory();
  history.note(new URL(primary).hostname, false);
  const transient = mock(connectionError(), new Response("back"));
  assert.equal(
    await (
      await download(primary, signal, { ...transient.options, history })
    ).text(),
    "back",
  );
  assert.deepEqual(transient.calls, [backup, primary]);
  assert.equal(transient.options.budget.used, 1);
  history.note(new URL(primary).hostname, false);
  history.note(new URL(backup).hostname, true);
  const limited = mock(
    new Response(null, { status: 429, headers: { "retry-after": "15" } }),
  );
  await assert.rejects(
    download(primary, signal, { ...limited.options, history }),
    { code: "MEDIA_WAIT", delay: 15000 },
  );
  assert.deepEqual(limited.calls, [backup]);
  const bad = mock(new Response("ok"));
  await (
    await download(primary, signal, {
      ...bad.options,
      history,
      backupUrl: "https://outside.invalid/",
    })
  ).text();
  assert.deepEqual(bad.calls, [primary]);
});
test("a repeatedly unreachable backup reserves the next attempt for fresh metadata", async (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const history = new EndpointHistory();
  const host = new URL(backup).hostname;
  for (const used of [0, 1]) {
    history.note(host, false);
    history.note(host, false);
    const pair = mock(connectionError());
    pair.options.budget.used = used;
    await assert.rejects(
      download(primary, signal, { ...pair.options, history }),
      {
        status: 503,
        code: "MEDIA_BACKUP_COOLDOWN",
        delay: (used + 1) * 1000,
      },
    );
    assert.deepEqual(pair.calls, [primary]);
    assert.equal(pair.options.budget.used, used);
  }
  for (const status of [403, 429]) {
    const denied = mock(new Response(null, { status }));
    await assert.rejects(
      download(primary, signal, { ...denied.options, history }),
      { code: status === 403 ? "MEDIA_DENIED" : "MEDIA_WAIT" },
    );
    assert.deepEqual(denied.calls, [primary]);
  }
  now += 90001;
  const restored = mock(connectionError(), new Response("restored"));
  const reply = await download(primary, signal, {
    ...restored.options,
    history,
  });
  assert.equal(await reply.text(), "restored");
  assert.deepEqual(restored.calls, [primary, backup]);
  assert.equal(history.score(host), 1);
});
test("a previous success clears failures and the last attempt never adds a retry", async () => {
  const history = new EndpointHistory();
  const host = new URL(backup).hostname;
  for (const ok of [false, false, true, false]) history.note(host, ok);
  assert.equal(history.score(host), -1);
  const pair = mock(connectionError(), new Response("ok"));
  assert.equal(
    await (
      await download(primary, signal, { ...pair.options, history })
    ).text(),
    "ok",
  );
  assert.deepEqual(pair.calls, [primary, backup]);
  history.note(host, false);
  history.note(host, false);
  const last = mock(connectionError());
  last.options.budget.used = 2;
  await assert.rejects(
    download(primary, signal, { ...last.options, history }),
    {
      code: "MEDIA_CONNECT",
    },
  );
  assert.equal(last.options.budget.used, 2);
  assert.deepEqual(last.calls, [primary]);
});

const v11 = "https://v11-reading-videocdn302.qznovelvod.com/episode?slot=11";

test("V11 preference is opt-in and only ranks complete supplied URLs", async () => {
  for (const [main, other, enabled, expected, choice] of [
    [primary, v11, false, primary, undefined],
    [primary, v11, true, v11, "promoted"],
    [v11, backup, true, v11, "primary"],
    [v11, undefined, true, v11, "primary"],
    [primary, backup, true, primary, "absent"],
    [primary, "https://v11-other.qznovelvod.com/file", true, primary, "absent"],
    [primary, v11.replace("https:", "http:"), true, primary, "absent"],
  ] as const) {
    const { calls, options } = mock(new Response("ok"));
    const traces: Record<string, unknown>[] = [];
    const result = await download(main, signal, {
      ...options,
      preferV11: enabled,
      backupUrl: other,
      trace: (e) => traces.push(e),
    });
    assert.equal(await result.text(), "ok");
    assert.deepEqual(calls, [expected]);
    assert.equal(traces[0].v11, choice);
    assert.ok(!JSON.stringify(traces).includes("slot="));
    assert.equal(options.budget.used, 0);
  }
});

test("V11 overrides a healthy alternative, yields after failure and returns after expiry", async (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const history = new EndpointHistory();
  history.note(new URL(primary).hostname, true);
  for (const [elapsed, expected, choice] of [
    [0, [v11, primary], "promoted"],
    [100, [primary], "deferred"],
    [90001, [v11], "promoted"],
  ] as const) {
    now = 100 + elapsed;
    const { calls, options } = mock(
      ...(elapsed === 0 ? [connectionError()] : []),
      new Response("ok"),
    );
    const choices: unknown[] = [];
    const res = await download(primary, signal, {
      ...options,
      backupUrl: v11,
      history,
      preferV11: true,
      trace: (row) => {
        if (row.v11) choices.push(row.v11);
      },
    });
    assert.equal(await res.text(), "ok");
    assert.deepEqual(calls, expected);
    assert.deepEqual(choices, [choice]);
    assert.equal(options.budget.used, expected.length - 1);
  }
});

test("V11 never changes host on HTTP denial or rate limit", async () => {
  for (const status of [403, 429]) {
    const { calls, options } = mock(
      new Response(null, { status, headers: { "retry-after": "5" } }),
    );
    await assert.rejects(
      download(primary, signal, {
        ...options,
        preferV11: true,
        backupUrl: v11,
      }),
      { code: status === 403 ? "MEDIA_DENIED" : "MEDIA_WAIT" },
    );
    assert.deepEqual(calls, [v11]);
  }
});
