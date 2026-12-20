import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DownshiftMonitor,
  prewarmDue,
  NextEpisodeWarmup,
} from "../apps/web/src/quality.ts";
import { choose, type Track } from "../packages/contracts/index.ts";

const tracks: Track[] = [1080, 540, 720].map((width) => ({
  width,
  height: (width * 16) / 9,
  trackId: String(width),
  codec: "hevc",
  bitrate: width * 1000,
  bytes: null,
  resourceVersion: "1",
}));
const ability = {
  hevc: true,
  h264: true,
  soft: false,
  samples: [] as number[],
};
const fast = [4e6, 4e6, 4e6],
  slow = [2e5, 2e5, 2e5];

test("fast bandwidth keeps the current episode intact and upgrades the next one", () => {
  const current = { tracks, track: choose(tracks, ability)! };
  assert.equal(current.track.width, 720);
  const monitor = new DownshiftMonitor();
  for (let i = 0; i <= 75; i++) {
    assert.equal(
      monitor.sample(current, new Set(), fast, 5, i * 25, 0),
      undefined,
    );
  }
  const next = { ...ability, samples: fast };
  assert.equal(choose(tracks, next)?.width, 1080);
  assert.equal(choose(tracks, next, 720)?.width, 720);
});

test("low speed requires three consecutive low-buffer samples before a downgrade", () => {
  const current = { tracks, track: tracks[0] };
  const monitor = new DownshiftMonitor();
  const sample = (seconds: number) =>
    monitor.sample(current, new Set(), slow, seconds, 0, 0);
  for (const duration of [1, 1, 2, 1, 1])
    assert.equal(sample(duration), undefined);
  assert.deepEqual(sample(1), { quality: 720, slow: true });
});

test("frame loss above 5% over ten intervals skips a previously failed track", () => {
  const monitor = new DownshiftMonitor();
  const sample = (n: number, missed: number) =>
    monitor.sample(
      { tracks, track: tracks[0] },
      new Set([720]),
      fast,
      5,
      n * 20,
      missed,
    );
  for (let i = 0; i <= 10; i++) assert.equal(sample(i, i), undefined);
  assert.deepEqual(sample(11, 12), { quality: 540, slow: false });
});

test("a slow connection cannot cause an upgrade from the lowest track", () => {
  const monitor = new DownshiftMonitor();
  const sample = () =>
    monitor.sample({ tracks, track: tracks[1] }, new Set(), slow, 0, 0, 0);
  sample();
  sample();
  assert.deepEqual(sample(), { quality: undefined, slow: true });
});

test("a cancelled next-episode prewarm cannot restart on buffer recovery", () => {
  const current = new NextEpisodeWarmup();
  current.release();
  assert.equal(current.begin(), true);
  assert.equal(current.active, true);
  assert.equal(current.begin(), false);
  for (let i = 0; i < 9; i++) {
    current.release();
    assert.equal(current.active, false);
    assert.equal(current.begin(), false);
  }
  const next = new NextEpisodeWarmup();
  assert.equal(next.begin(), true);
  assert.equal(next.active, true);
});
test("adaptive prewarm protects current buffer and gives a slower line a longer lead", () => {
  assert.equal(prewarmDue(60, 44, 1, 6, 900000, fast), false);
  assert.equal(prewarmDue(60, 44, 1, 6, 900000, slow), true);
  assert.equal(prewarmDue(60, 44, 1, 1, 900000, slow), false);
  assert.equal(prewarmDue(60, 57, 1, 2.5, 900000, fast), true);
  assert.equal(prewarmDue(60, 50, 0.5, 6, 900000, fast), false);
});
test("a single burst of dropped frames must not permanently downgrade the current episode", () => {
  const m = new DownshiftMonitor();
  for (let n = 0; n < 18; n++)
    assert.equal(
      m.sample(
        { track: tracks[0], tracks },
        new Set(),
        fast,
        4,
        n * 24,
        n < 8 ? 0 : 24,
      ),
      undefined,
    );
});
