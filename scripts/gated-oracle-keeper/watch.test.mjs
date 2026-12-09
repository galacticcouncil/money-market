import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assess,
  bps,
  commit,
  describe,
  initGates,
  message,
  pages,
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

test("only changes alert, and the message leads with problems", () => {
  const details = (k, s) => `${k} ${s}`;
  assert.deepEqual(
    transitions({ a: "unpoked" }, { a: "unpoked" }, details),
    []
  );
  assert.deepEqual(transitions({}, { a: "unpoked", b: "ok" }, details), [
    { key: "a", bad: true, text: "a unpoked" },
  ]);
  assert.equal(
    message([
      { key: "x", bad: false, text: "x back" },
      { key: "y", bad: true, text: "y down" },
    ]),
    "**gated oracles: 1 problem**\n- y down\n- x back"
  );
});

test("a voided round isn't pending; a composite's silent USD input is stale-leg", () => {
  const prev = { cursor: String(NOW - 900), pendingSince: String(NOW - 600) };
  assert.equal(
    assess(reading({ voided: BigInt(NOW - 60) }), prev, NOW, {
      ...CFG,
      legMaxStaleS: 129_600,
    }).state,
    "ok"
  );
  const pool = reading({
    derived: true,
    updatedAt: BigInt(NOW),
    price: 1_580_000_500n,
    legUpdatedAt: BigInt(NOW - 200_000),
    leg: "0x4b32bffc6acd751446e79e8687ef3815fd7924fd",
  });
  assert.equal(
    assess(pool, prev, NOW, { ...CFG, legMaxStaleS: 129_600 }).state,
    "stale-leg"
  );
  assert.match(
    describe("stale-leg", { ...pool, pendingSince: null }, NOW, keeper, {
      ...CFG,
      legMaxStaleS: 129_600,
    }),
    /USD input 0x4b32…24fd last published 55.6h ago \(limit 36.0h\)/
  );
});

test("one gate failing to initialize leaves the others served", async () => {
  const r = await initGates(["0xgood", "0xbad"], async (a) => {
    if (a === "0xbad") throw new Error("call revert exception");
    return { meta: { key: a } };
  });
  assert.deepEqual(r[0], { key: "0xgood", gate: { meta: { key: "0xgood" } } });
  assert.equal(r[1].key, "0xbad");
  assert.match(r[1].error, /call revert exception/);
});

test("many alerts page across messages, every line whole and exactly once", () => {
  const lines = Array.from({ length: 40 }, (_, i) => ({
    key: `k${i}`,
    bad: i % 3 !== 0,
    text: `feed ${i}: ${"z".repeat(180)}`,
  }));
  const p = pages(lines);
  assert.ok(p.length > 1);
  for (const page of p)
    assert.ok(page.content.length <= 2000, `${page.content.length}`);
  assert.deepEqual(
    p.flatMap((x) => x.keys).sort(),
    lines.map((l) => l.key).sort()
  );
  assert.match(p[0].content, /^\*\*gated oracles: 26 problems\*\* \(1\/\d\)/);
  for (const l of lines)
    assert.equal(p.filter((x) => x.content.includes(l.text)).length, 1);
});

test("a page that didn't go out is alerted again on the next tick", () => {
  const prev = {
    feeds: { a: { state: "ok", cursor: "1" }, b: { state: "ok", cursor: "1" } },
    balance: "ok",
    chain: "ok",
  };
  const next = {
    feeds: {
      a: { state: "unpoked", cursor: "1", pendingSince: "9" },
      b: { state: "refused", cursor: "1", pendingSince: "9" },
    },
    balance: "low",
    chain: "ok",
  };
  const lines = [
    { key: "a", bad: true },
    { key: "b", bad: true },
    { key: "balance", bad: true },
  ];
  const kept = commit(prev, next, lines, new Set(["a"]));
  assert.equal(kept.feeds.a.state, "unpoked");
  assert.equal(kept.feeds.b.state, "ok");
  assert.equal(kept.feeds.b.pendingSince, "9"); // the lag clock still moves on
  assert.equal(kept.balance, "ok");
  const again = transitions(
    { a: kept.feeds.a.state, b: kept.feeds.b.state, balance: kept.balance },
    { a: "unpoked", b: "refused", balance: "low" },
    (k) => k
  );
  assert.deepEqual(
    again.map((l) => l.key),
    ["b", "balance"]
  );
});
