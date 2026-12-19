import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTracks } from "../apps/api/catalog/kid.ts";
import type { Source } from "../apps/api/catalog/index.ts";
import type { Job, Store } from "../apps/api/media/store.ts";
import { Sessions } from "../apps/api/media/sessions.ts";
import { Fault } from "../apps/api/common.ts";
import { download } from "../apps/api/media/transport.ts";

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
test("only a failed pair invalidates the memo on connection errors", async () => {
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
  ]) {
    sessions.failed({ failure: new Fault(502, code, "test"), ep: code } as Job);
  }
  assert.deepEqual(invalidated, ["MEDIA_ENDPOINTS_FAILED"]);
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
