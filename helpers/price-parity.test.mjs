import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const { parity } = createRequire(import.meta.url)("./price-parity.js");

test("zero or negative on either side never passes", () => {
  assert.equal(parity(0n, 0n, 50).ok, false);
  assert.equal(parity(0n, 100n, 50).ok, false);
  assert.equal(parity(100n, 0n, 50).ok, false);
  assert.equal(parity(-1n, 100n, 50).ok, false);
  assert.match(parity(0n, 0n, 50).reason, /non-positive/);
});

test("the boundary is inclusive and exact", () => {
  assert.equal(parity(1_000_000n, 1_005_000n, 50).ok, true);
  assert.equal(parity(1_000_000n, 1_005_001n, 50).ok, false);
  assert.equal(parity(1_000_000n, 995_000n, 50).ok, true);
  assert.equal(parity(1_000_000n, 994_999n, 50).ok, false);
});

test("reports a signed deviation rounded up", () => {
  assert.equal(parity(1_000_000n, 1_000_000n, 50).bps, "+0.0");
  assert.equal(parity(1_000_000n, 1_005_001n, 50).bps, "+50.1");
  assert.equal(parity(102_662_070n, 102_288_277n, 100).bps, "-36.5");
});

test("takes ethers BigNumbers and strings", () => {
  assert.equal(
    parity({ toString: () => "160101061625" }, "160101061625", 50).ok,
    true
  );
});
