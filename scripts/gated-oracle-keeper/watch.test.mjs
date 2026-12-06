import assert from "node:assert/strict";
import { test } from "node:test";
import { BigNumber } from "ethers";

import { assess, describe, message, transitions } from "./watch.mjs";

const NOW = 1_800_000_000;
const reading = (over = {}) => ({
  key: "0xg",
  name: "ETH/USD",
  ok: true,
  price: BigNumber.from(160_000_000_000n),
  updatedAt: NOW - 600,
  sourceUpdatedAt: NOW - 900,
  dev: "34",
  band: "500",
  stored: BigNumber.from(158_000_000_000n),
  storedAt: NOW - 900,
  check: BigNumber.from(159_500_000_000n),
  ...over,
});
const keeper = { address: "0x397e9C0F5D660F90c8de26a6AAeD4e8F8af464bF", nonce: 12, balance: "0.0200" };

test("nothing newer to copy is fine", () => {
  assert.equal(assess(reading({ updatedAt: NOW - 900 }), NOW, 300), "ok");
});

test("a newer round inside the lag is the keeper's to take", () => {
  assert.equal(assess(reading({ updatedAt: NOW - 100 }), NOW, 300), "ok");
});

test("an in-band round left past the lag means the keeper isn't keeping", () => {
  assert.equal(assess(reading(), NOW, 300), "unpoked");
});

test("an out-of-band round past the lag is the gate refusing, not the keeper", () => {
  assert.equal(assess(reading({ ok: false, dev: "612" }), NOW, 300), "refused");
});

test("a round far in the future is refused at once; a little clock skew is not", () => {
  assert.equal(assess(reading({ ok: false, updatedAt: NOW + 3600 }), NOW, 300), "refused");
  assert.equal(assess(reading({ ok: false, updatedAt: NOW + 10 }), NOW, 300), "ok");
});

test("alerts say why and what usually causes it", () => {
  const unpoked = describe("unpoked", reading(), NOW, keeper);
  assert.match(unpoked, /not copied → keeper 0x397e…64bF isn't keeping \(nonce 12, 0.0200 WETH\)/);
  assert.match(unpoked, /likely: keeper down/);
  const refused = describe("refused", reading({ ok: false, dev: "612" }), NOW, keeper);
  assert.match(refused, /612 bps from check 1,595 \(band ±500\)/);
  assert.match(refused, /likely: a fast market/);
});

test("only changes alert, recoveries included, and an unchanged problem stays quiet", () => {
  const details = (k, s) => `${k} ${s}`;
  assert.deepEqual(transitions({ a: "unpoked" }, { a: "unpoked" }, details), []);
  assert.deepEqual(transitions({}, { a: "unpoked", b: "ok" }, details), [{ bad: true, text: "a unpoked" }]);
  assert.deepEqual(transitions({ a: "unpoked" }, { a: "ok" }, details), [{ bad: false, text: "a ok" }]);
});

test("the message leads with problems and stays under discord's limit", () => {
  const m = message([{ bad: false, text: "x back" }, { bad: true, text: "y down" }]);
  assert.equal(m, "**gated oracles: 1 problem**\n- y down\n- x back");
  assert.equal(message([{ bad: false, text: "ok again" }]), "**gated oracles: recovered**\n- ok again");
  const long = message(Array.from({ length: 40 }, (_, i) => ({ bad: true, text: `${i} ${"z".repeat(80)}` })));
  assert.ok(long.length <= 2000 && long.endsWith("- …"));
});
