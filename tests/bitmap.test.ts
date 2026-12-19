import { test } from "node:test";
import assert from "node:assert/strict";
import { toRGBA } from "../packages/player/bitmap.mjs";

test("bitmap fallback converts limited-range BT.709 and clamps to opaque RGB", () => {
  const pixels = new Uint8ClampedArray(16);
  toRGBA(Uint8Array.of(16, 235, 63, 63, 128, 102, 128, 240), 4, 1, pixels);
  assert.deepEqual([...pixels], [
    0, 0, 0, 255, 255, 255, 255, 255,
    255, 1, 0, 255, 255, 1, 0, 255,
  ]);
});

test("odd picture dimensions keep the last chroma row and column", () => {
  const pixels = new Uint8ClampedArray(3 * 3 * 4);
  const packed = new Uint8Array(9 + 4 + 4).fill(128);
  packed[16] = 240;
  toRGBA(packed, 3, 3, pixels);
  assert.equal(pixels[4 * 5], 130);
  assert.equal(pixels[4 * 7], 130);
  assert.equal(pixels[4 * 8], 255);
  assert.equal(pixels[4 * 8 + 3], 255);
});
