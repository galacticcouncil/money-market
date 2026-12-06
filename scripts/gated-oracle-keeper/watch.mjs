// watches the gated oracles and their keeper from the chain; posts to discord when a state changes.
// env: RPC, ORACLES (comma list), KEEPER_ADDRESS, DISCORD_WEBHOOK_URL, INTERVAL_MS (60000), LAG_S (300),
//      MIN_BALANCE_ETH (0.005), BLIND_AFTER (5 failed ticks), STATE_FILE (/data/state.json)
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";

const ABI = [
  "function previewPoke() view returns (bool ok, int256 price, uint256 updatedAt, uint256 deviationBps)",
  "function sourceUpdatedAt() view returns (uint256)",
  "function latestAnswer() view returns (int256)",
  "function latestTimestamp() view returns (uint256)",
  "function maxDiffBps() view returns (uint256)",
  "function checkPrice() view returns (bool ok, int256 price)",
  "function description() view returns (string)",
];

const usd = (v) => Number(ethers.utils.formatUnits(v, 8)).toLocaleString("en-US", { maximumSignificantDigits: 6 });
const mins = (s) => (s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * where one oracle stands: `ok` (nothing newer to copy, or the keeper still has time),
 * `unpoked` (a newer in-band round waits past the lag), `refused` (a newer round the gate refuses).
 */
export function assess(r, nowS, lagS) {
  if (r.updatedAt <= r.sourceUpdatedAt) return "ok";
  // the gate refuses a future round until the chain catches up: only a long way ahead is wrong
  if (r.updatedAt - nowS > lagS) return "refused";
  const age = nowS - r.updatedAt;
  if (age < lagS) return "ok";
  return r.ok ? "unpoked" : "refused";
}

/** the bullet for an oracle entering `state`, with why it fired and what usually causes it. */
export function describe(state, r, nowS, keeper) {
  const age = mins(Math.max(0, nowS - r.updatedAt));
  const held = `held at ${usd(r.stored)} since ${mins(Math.max(0, nowS - r.storedAt))} ago`;
  if (state === "unpoked")
    return `${r.name}: DIA round ${age} old is in band (${r.dev} bps of ±${r.band}) but not copied → keeper ${short(keeper.address)} isn't keeping (nonce ${keeper.nonce}, ${keeper.balance} WETH); price ${held}. likely: keeper down, out of gas, or its RPC failing`;
  if (state === "refused") {
    const why =
      r.updatedAt > nowS
        ? `DIA round is timestamped ${mins(r.updatedAt - nowS)} in the future`
        : `DIA ${usd(r.price)} is ${r.dev} bps from check${r.check ? ` ${usd(r.check)}` : ""} (band ±${r.band}) for ${age}`;
    return `${r.name}: ${why} → gate refusing, price ${held}. likely: a fast market the 10-min EMA hasn't caught yet (clears on its own); a bad DIA print if it persists`;
  }
  return `${r.name}: back to normal (latest DIA round copied)`;
}

/** state transitions between two ticks as bullets, each flagged bad or recovered; `prev`/`next` map key → state. */
export function transitions(prev, next, details) {
  const lines = [];
  for (const [k, s] of Object.entries(next)) {
    const was = prev[k] ?? "ok";
    if (s !== was) lines.push({ bad: s !== "ok", text: details(k, s, was) });
  }
  return lines;
}

/** one discord message: heading by worst state, bullets, cut to discord's 2000 characters. */
export function message(lines) {
  const bad = lines.filter((l) => l.bad).length;
  let out = bad ? `**gated oracles: ${bad} problem${bad > 1 ? "s" : ""}**` : "**gated oracles: recovered**";
  for (const l of [...lines].sort((a, b) => b.bad - a.bad)) {
    if (out.length + l.text.length + 3 > 1990) {
      out += "\n- …";
      break;
    }
    out += `\n- ${l.text}`;
  }
  return out;
}

async function post(url, content) {
  const r = await fetch(`${url}${url.includes("?") ? "&" : "?"}wait=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  });
  return r.status;
}

async function main() {
  const env = process.env;
  const provider = new ethers.providers.JsonRpcProvider(env.RPC ?? "https://rpc.hydradx.cloud");
  const oracles = (env.ORACLES ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  const keeperAddress = env.KEEPER_ADDRESS;
  const webhook = env.DISCORD_WEBHOOK_URL;
  const interval = Number(env.INTERVAL_MS ?? 60_000);
  const lag = Number(env.LAG_S ?? 300);
  const minBalance = ethers.utils.parseEther(env.MIN_BALANCE_ETH ?? "0.005");
  const blindAfter = Number(env.BLIND_AFTER ?? 5);
  const stateFile = env.STATE_FILE ?? "/data/state.json";
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  if (!keeperAddress || !webhook) throw new Error("KEEPER_ADDRESS and DISCORD_WEBHOOK_URL are required");

  let prev = {};
  try {
    prev = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {}
  const save = (s) => {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(s));
    } catch (e) {
      log(`state not saved: ${e.message}`);
    }
  };
  const contracts = oracles.map((a) => new ethers.Contract(a, ABI, provider));
  const names = new Map();
  let failures = 0;
  log(`watching ${oracles.length} oracles, keeper ${keeperAddress}, lag ${lag}s, state ${JSON.stringify(prev)}`);

  for (;;) {
    try {
      const nowS = Math.floor(Date.now() / 1000);
      const [balance, nonce] = await Promise.all([provider.getBalance(keeperAddress), provider.getTransactionCount(keeperAddress)]);
      const keeper = { address: keeperAddress, nonce, balance: Number(ethers.utils.formatEther(balance)).toFixed(4) };
      const readings = await Promise.all(
        contracts.map(async (c) => {
          if (!names.has(c.address)) names.set(c.address, await c.description());
          const [[ok, price, updatedAt, dev], src, stored, storedAt, band, [hasCheck, check]] = await Promise.all([
            c.previewPoke(),
            c.sourceUpdatedAt(),
            c.latestAnswer(),
            c.latestTimestamp(),
            c.maxDiffBps(),
            c.checkPrice(),
          ]);
          return {
            key: c.address,
            name: names.get(c.address),
            ok,
            price,
            updatedAt: updatedAt.toNumber(),
            sourceUpdatedAt: src.toNumber(),
            dev: dev.toString(),
            band: band.toString(),
            stored,
            storedAt: storedAt.toNumber(),
            check: hasCheck ? check : null,
          };
        })
      );
      const next = {};
      for (const r of readings) next[r.key] = assess(r, nowS, lag);
      next.balance = oracles.length && balance.lt(minBalance) ? "low" : "ok";
      next.chain = "ok";
      const byKey = new Map(readings.map((r) => [r.key, r]));
      const lines = transitions(prev, next, (k, s) => {
        if (k === "balance")
          return s === "low"
            ? `keeper ${short(keeperAddress)} has ${keeper.balance} WETH, under ${ethers.utils.formatEther(minBalance)} → top it up before pokes start failing`
            : `keeper ${short(keeperAddress)} balance recovered (${keeper.balance} WETH)`;
        if (k === "chain") return `watcher can read the chain again`;
        return describe(s, byKey.get(k), nowS, keeper);
      });
      if (lines.length) {
        const status = await post(webhook, message(lines));
        log(`alert sent (${status}): ${lines.length} line(s)`);
        if (status >= 300) throw new Error(`discord ${status}`);
      }
      prev = next;
      save(prev);
      failures = 0;
    } catch (e) {
      failures++;
      log(`tick failed (${failures}): ${String(e?.reason ?? e?.message ?? e).slice(0, 200)}`);
      if (failures === blindAfter && prev.chain !== "blind") {
        const text = `watcher can't read the chain: ${blindAfter} ticks failed in a row (${String(e?.message ?? e).slice(0, 160)}). likely: RPC down or rate limiting — the gates may be fine`;
        const status = await post(webhook, message([{ bad: true, text }])).catch(() => 0);
        log(`blind alert sent (${status})`);
        prev = { ...prev, chain: "blind" };
        save(prev);
      }
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
