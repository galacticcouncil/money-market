import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assess,
  bps,
  describe,
  message,
  recovery,
  transitions,
} from "./watch.mjs";

const NOW = 1_800_000_000;
const CFG = {
  lagS: 300,
  maxStaleS: 172_800,
  minMoveBps: 5,
  heartbeatS: 21_600,
};
const reading = (over = {}) => ({
  key: "0xg",
  name: "DOT/USD",
  derived: false,
  ok: true,
  price: 1_600_000_000n,
  updatedAt: BigInt(NOW - 60),
  cursor: BigInt(NOW - 900),
  stored: 1_580_000_000n,
  storedAt: BigInt(NOW - 900),
  band: "600",
  checkOk: true,
  check: 1_595_000_000n,
  ...over,
});
const keeper = {
  address: "0x397e9C0F5D660F90c8de26a6AAeD4e8F8af464bF",
  nonce: 12,
  balance: "0.0200",
};

test("nothing newer than the cursor is fine", () => {
  assert.equal(
    assess(reading({ updatedAt: BigInt(NOW - 900) }), {}, NOW, CFG).state,
    "ok"
  );
});

test("an unavailable source is never fine, whatever the cursor says", () => {
  // previewPoke answers (false, 0, 0, 0) when the source can't be read
  const r = reading({ ok: false, price: 0n, updatedAt: 0n });
  assert.equal(
    assess(r, { state: "refused", cursor: r.cursor.toString() }, NOW, CFG)
      .state,
    "source-down"
  );
});

test("the lag runs from the first pending round of a cursor, not the latest publication", () => {
  // DOT replay: nine publications over 24 min, each under the 5-min lag, keeper down
  let prev = {};
  let state;
  for (let i = 0; i <= 8; i++) {
    const t = NOW + i * 180;
    const a = assess(reading({ updatedAt: BigInt(t - 10) }), prev, t, CFG);
    prev = a;
    state = a.state;
    if (i === 1) assert.equal(state, "ok"); // 3 min in: still the keeper's
  }
  assert.equal(state, "unpoked");
  assert.equal(prev.pendingSince, String(NOW));
});

test("a problem clears only when the cursor moves", () => {
  const prev = {
    state: "unpoked",
    cursor: String(NOW - 900),
    pendingSince: String(NOW - 600),
  };
  assert.equal(assess(reading(), prev, NOW, CFG).state, "unpoked");
  const moved = assess(
    reading({
      cursor: BigInt(NOW - 60),
      updatedAt: BigInt(NOW - 60),
      storedAt: BigInt(NOW - 30),
    }),
    prev,
    NOW,
    CFG
  );
  assert.equal(moved.state, "ok");
  assert.equal(moved.pendingSince, null);
});

test("an out-of-band round past the lag is the gate refusing; a dead check is its own state", () => {
  const prev = { cursor: String(NOW - 900), pendingSince: String(NOW - 600) };
  assert.equal(assess(reading({ ok: false }), prev, NOW, CFG).state, "refused");
  assert.equal(
    assess(reading({ ok: false, checkOk: false, check: 0n }), prev, NOW, CFG)
      .state,
    "check-down"
  );
});

test("a block-round source is pending only on a real move or a heartbeat", () => {
  const prev = { cursor: String(NOW - 900), pendingSince: String(NOW - 600) };
  const quiet = reading({
    derived: true,
    updatedAt: BigInt(NOW),
    price: 1_580_000_500n,
  });
  assert.equal(assess(quiet, prev, NOW, CFG).state, "ok");
  assert.equal(
    assess({ ...quiet, price: 1_581_000_000n }, prev, NOW, CFG).state,
    "unpoked"
  );
  assert.equal(
    assess({ ...quiet, storedAt: BigInt(NOW - 30_000) }, prev, NOW, CFG).state,
    "unpoked"
  );
});

test("a source silent past the limit is stale", () => {
  const r = reading({
    updatedAt: BigInt(NOW - 200_000),
    cursor: BigInt(NOW - 200_000),
    storedAt: BigInt(NOW - 200_000),
  });
  assert.equal(assess(r, {}, NOW, CFG).state, "stale");
});

test("timestamps past the safe integer range don't throw", () => {
  const huge = 2n ** 200n;
  const prev = { cursor: String(NOW - 900), pendingSince: String(NOW - 600) };
  assert.equal(
    assess(reading({ ok: false, updatedAt: huge }), prev, NOW, CFG).state,
    "refused"
  );
  assert.match(
    describe(
      "refused",
      {
        ...reading({ ok: false, updatedAt: huge }),
        pendingSince: String(NOW - 600),
      },
      NOW,
      keeper,
      CFG
    ),
    /in the future/
  );
});

test("refusals round their deviation up", () => {
  assert.equal(bps(1_050_050n, 1_000_000n), "500.5");
  assert.equal(bps(1_050_000_01n, 1_000_000_00n), "500.1");
  assert.equal(bps(100n, 0n), "?");
});

test("alerts say why and what usually causes it; recoveries say what changed", () => {
  const r = { ...reading(), pendingSince: String(NOW - 600) };
  const unpoked = describe("unpoked", r, NOW, keeper, CFG);
  assert.match(unpoked, /has waited 10m and nobody copied it/);
  assert.match(
    unpoked,
    /keeper 0x397e…64bF isn't keeping \(nonce 12, 0.0200 WETH\)/
  );
  assert.match(
    describe("refused", { ...r, ok: false }, NOW, keeper, CFG),
    /bps from check 15.95 \(band ±600\).*likely: a fast market/
  );
  assert.match(
    describe("source-down", r, NOW, keeper, CFG),
    /source isn't answering/
  );
  assert.equal(recovery("source-down", r), "DOT/USD: source answering again");
  assert.match(
    recovery("unpoked", r),
    /caught up — the gate copied a newer round/
  );
});

test("only changes alert, and the message leads with problems under discord's limit", () => {
  const details = (k, s) => `${k} ${s}`;
  assert.deepEqual(
    transitions({ a: "unpoked" }, { a: "unpoked" }, details),
    []
  );
  assert.deepEqual(transitions({}, { a: "unpoked", b: "ok" }, details), [
    { bad: true, text: "a unpoked" },
  ]);
  assert.equal(
    message([
      { bad: false, text: "x back" },
      { bad: true, text: "y down" },
    ]),
    "**gated oracles: 1 problem**\n- y down\n- x back"
  );
  const long = message(
    Array.from({ length: 40 }, (_, i) => ({
      bad: true,
      text: `${i} ${"z".repeat(80)}`,
    }))
  );
  assert.ok(long.length <= 2000 && long.endsWith("- …"));
});
