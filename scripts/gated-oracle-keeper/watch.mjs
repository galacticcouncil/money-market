// watches the gated oracles and their keeper from the chain; posts to discord when a state changes.
// env: RPC, ORACLES (comma list, required), KEEPER_ADDRESS, DISCORD_WEBHOOK_URL, INTERVAL_MS (60000),
//      LAG_S (300), MAX_STALE_S (172800), MIN_BALANCE_ETH (0.005), BLIND_AFTER (5 failed ticks),
//      MIN_MOVE_BPS (5) and HEARTBEAT_S (21600) as the keeper's, STATE_FILE (/data/state.json)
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
  "function source() view returns (address)",
];

const usd = (v) =>
  Number(ethers.utils.formatUnits(v, 8)).toLocaleString("en-US", {
    maximumSignificantDigits: 6,
  });
const span = (s) => {
  const n = Number(s < 0n ? -s : s);
  return n < 120
    ? `${n}s`
    : n < 7200
    ? `${Math.round(n / 60)}m`
    : `${(n / 3600).toFixed(1)}h`;
};
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const abs = (x) => (x < 0n ? -x : x);

/** |a − b| / b in bps, one decimal, rounded up — so a refusal never reads as inside its band. */
export function bps(a, b) {
  if (b <= 0n) return "?";
  const tenths = (abs(a - b) * 100_000n + b - 1n) / b;
  return `${tenths / 10n}.${tenths % 10n}`;
}

/**
 * where one gate stands, against what the watcher saw before. `pendingSince` belongs to the gate's
 * accepted cursor: it starts when a newer round first appears and is kept until the cursor moves,
 * so a source publishing faster than the lag can't keep resetting it.
 *
 * states: ok, source-down, check-down, unpoked (keeper), refused (gate), stale (source silent).
 */
export function assess(r, prev, nowS, cfg) {
  const now = BigInt(nowS);
  const sourceLive = r.updatedAt > 0n && r.price > 0n;
  let pending = false;
  if (sourceLive && r.updatedAt > r.cursor) {
    if (!r.derived) pending = true;
    else {
      const move =
        r.stored > 0n
          ? (abs(r.price - r.stored) * 10_000n) / r.stored
          : 10_000n;
      pending =
        move >= BigInt(cfg.minMoveBps) ||
        now - r.storedAt >= BigInt(cfg.heartbeatS);
    }
  }
  const sameCursor =
    prev?.cursor !== undefined && BigInt(prev.cursor) === r.cursor;
  const since = pending
    ? sameCursor && prev.pendingSince != null
      ? BigInt(prev.pendingSince)
      : now
    : null;

  let state = "ok";
  if (!sourceLive) state = "source-down";
  else if (pending && now - since >= BigInt(cfg.lagS))
    state = !r.checkOk ? "check-down" : r.ok ? "unpoked" : "refused";
  else if (now - r.storedAt >= BigInt(cfg.maxStaleS)) state = "stale";
  return {
    state,
    cursor: r.cursor.toString(),
    pendingSince: since === null ? null : since.toString(),
  };
}

/** the bullet for a gate entering `state`: what was seen, why it fired, what usually causes it. */
export function describe(state, r, nowS, keeper, cfg) {
  const now = BigInt(nowS);
  const held = `price held at ${usd(r.stored)} since ${span(
    now - r.storedAt
  )} ago`;
  const waited =
    r.pendingSince != null ? span(now - BigInt(r.pendingSince)) : "?";
  switch (state) {
    case "unpoked":
      return `${
        r.name
      }: a round the gate would accept has waited ${waited} and nobody copied it (${bps(
        r.price,
        r.check
      )} bps of ±${r.band}) → keeper ${short(
        keeper.address
      )} isn't keeping (nonce ${keeper.nonce}, ${
        keeper.balance
      } WETH); ${held}. likely: keeper down, out of gas, or its RPC failing`;
    case "refused":
      return r.updatedAt > now
        ? `${r.name}: the source's round is timestamped ${span(
            r.updatedAt - now
          )} in the future → gate refusing, ${held}. likely: a source clock or updater fault`
        : `${r.name}: source ${usd(r.price)} is ${bps(
            r.price,
            r.check
          )} bps from check ${usd(r.check)} (band ±${
            r.band
          }) for ${waited} → gate refusing, ${held}. likely: a fast market the check hasn't caught yet (clears on its own); a bad source print if it persists`;
    case "check-down":
      return `${r.name}: the check feed hasn't answered for ${waited} while a newer round waits → nothing can pass, ${held}. likely: its quote gate (USDT/USD) waiting to be poked, or the EMA oracle not answering`;
    case "source-down":
      return `${r.name}: the source isn't answering → nothing to copy, ${held}. likely: the DIA adapter, or one leg of a pool adapter, failing`;
    case "stale":
      return `${r.name}: nothing newer from the source for ${span(
        now - r.storedAt
      )} (limit ${span(
        BigInt(cfg.maxStaleS)
      )}) → ${held}. likely: DIA's updater stopped writing this key`;
    case "unreadable":
      return `${r.name}: can't read the gate (${r.error}) → state unknown. likely: RPC trouble or a malformed answer`;
    default:
      return `${r.name}: ${state}`;
  }
}

/** the bullet for a gate leaving a problem, saying what changed rather than assuming. */
export function recovery(was, r) {
  if (was === "source-down") return `${r.name}: source answering again`;
  if (was === "stale") return `${r.name}: source published again`;
  if (was === "unreadable") return `${r.name}: readable again`;
  return `${r.name}: caught up — the gate copied a newer round (price ${usd(
    r.stored
  )})`;
}

/** state transitions between two ticks as bullets, each flagged bad or recovered. */
export function transitions(prev, next, details) {
  const lines = [];
  for (const [k, s] of Object.entries(next)) {
    const was = prev[k] ?? "ok";
    if (s !== was) lines.push({ bad: s !== "ok", text: details(k, s, was) });
  }
  return lines;
}

/** one discord message: heading by worst state, problems first, cut to discord's 2000 characters. */
export function message(lines) {
  const bad = lines.filter((l) => l.bad).length;
  let out = bad
    ? `**gated oracles: ${bad} problem${bad > 1 ? "s" : ""}**`
    : "**gated oracles: recovered**";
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

async function read(c, meta) {
  const [
    [ok, price, updatedAt],
    cursor,
    stored,
    storedAt,
    band,
    [checkOk, check],
  ] = await Promise.all([
    c.previewPoke(),
    c.sourceUpdatedAt(),
    c.latestAnswer(),
    c.latestTimestamp(),
    c.maxDiffBps(),
    c.checkPrice(),
  ]);
  return {
    ...meta,
    ok,
    price: price.toBigInt(),
    updatedAt: updatedAt.toBigInt(),
    cursor: cursor.toBigInt(),
    stored: stored.toBigInt(),
    storedAt: storedAt.toBigInt(),
    band: band.toString(),
    checkOk,
    check: check.toBigInt(),
  };
}

async function main() {
  const env = process.env;
  const provider = new ethers.providers.JsonRpcProvider(
    env.RPC ?? "https://rpc.hydradx.cloud"
  );
  const oracles = (env.ORACLES ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const keeperAddress = env.KEEPER_ADDRESS;
  const webhook = env.DISCORD_WEBHOOK_URL;
  const cfg = {
    lagS: Number(env.LAG_S ?? 300),
    maxStaleS: Number(env.MAX_STALE_S ?? 172_800),
    minMoveBps: Number(env.MIN_MOVE_BPS ?? 5),
    heartbeatS: Number(env.HEARTBEAT_S ?? 21_600),
  };
  const interval = Number(env.INTERVAL_MS ?? 60_000);
  const minBalance = ethers.utils.parseEther(env.MIN_BALANCE_ETH ?? "0.005");
  const blindAfter = Number(env.BLIND_AFTER ?? 5);
  const stateFile = env.STATE_FILE ?? "/data/state.json";
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  if (!keeperAddress || !webhook)
    throw new Error("KEEPER_ADDRESS and DISCORD_WEBHOOK_URL are required");
  if (!oracles.length) throw new Error("ORACLES is empty: nothing to watch");
  const invalid = oracles.filter((a) => !ethers.utils.isAddress(a));
  if (invalid.length)
    throw new Error(`ORACLES has invalid addresses: ${invalid.join(", ")}`);

  // every gate must answer as one at start; a block-round source has an EMA leg (`assetToX`)
  const gates = await Promise.all(
    oracles.map(async (a) => {
      const c = new ethers.Contract(a, ABI, provider);
      const [name, src] = await Promise.all([
        c.description(),
        c.source(),
        c.previewPoke(),
      ]);
      const derived = await new ethers.Contract(
        src,
        ["function assetToX() view returns (address)"],
        provider
      )
        .assetToX()
        .then(
          () => true,
          () => false
        );
      return { c, meta: { key: a, name, derived } };
    })
  );

  let saved = { feeds: {}, balance: "ok", chain: "ok" };
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (s && s.feeds) saved = s;
  } catch {}
  const save = (s) => {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(s));
    } catch (e) {
      log(`state not saved: ${e.message}`);
    }
  };
  let failures = 0;
  log(
    `watching ${gates.length} gates (${
      gates.filter((g) => g.meta.derived).length
    } block-round), keeper ${keeperAddress}, lag ${cfg.lagS}s`
  );

  for (;;) {
    try {
      const nowS = Math.floor(Date.now() / 1000);
      const [balance, nonce] = await Promise.all([
        provider.getBalance(keeperAddress),
        provider.getTransactionCount(keeperAddress),
      ]);
      const keeper = {
        address: keeperAddress,
        nonce,
        balance: Number(ethers.utils.formatEther(balance)).toFixed(4),
      };
      const settled = await Promise.allSettled(
        gates.map((g) => read(g.c, g.meta))
      );

      const feeds = {};
      const prevStates = {};
      const nextStates = {};
      const byKey = new Map();
      settled.forEach((s, i) => {
        const { key, name } = gates[i].meta;
        const prev = saved.feeds[key] ?? {};
        prevStates[key] = prev.state ?? "ok";
        if (s.status === "rejected") {
          feeds[key] = { ...prev, state: "unreadable" };
          byKey.set(key, {
            name,
            error: String(
              s.reason?.reason ?? s.reason?.message ?? s.reason
            ).slice(0, 120),
          });
        } else {
          const a = assess(s.value, prev, nowS, cfg);
          feeds[key] = a;
          byKey.set(key, { ...s.value, pendingSince: a.pendingSince });
        }
        nextStates[key] = feeds[key].state;
      });
      prevStates.balance = saved.balance ?? "ok";
      nextStates.balance = balance.lt(minBalance) ? "low" : "ok";
      prevStates.chain = saved.chain ?? "ok";
      nextStates.chain = "ok";

      const lines = transitions(prevStates, nextStates, (k, s, was) => {
        if (k === "balance")
          return s === "low"
            ? `keeper ${short(keeperAddress)} has ${
                keeper.balance
              } WETH, under ${ethers.utils.formatEther(
                minBalance
              )} → top it up before pokes start failing`
            : `keeper ${short(keeperAddress)} balance recovered (${
                keeper.balance
              } WETH)`;
        if (k === "chain") return "watcher can read the chain again";
        const r = byKey.get(k);
        return s === "ok"
          ? recovery(was, r)
          : describe(s, r, nowS, keeper, cfg);
      });
      if (lines.length) {
        const status = await post(webhook, message(lines));
        log(`alert sent (${status}): ${lines.length} line(s)`);
        if (status >= 300) throw new Error(`discord ${status}`);
      }
      saved = { feeds, balance: nextStates.balance, chain: "ok" };
      save(saved);
      failures = 0;
    } catch (e) {
      failures++;
      log(
        `tick failed (${failures}): ${String(
          e?.reason ?? e?.message ?? e
        ).slice(0, 200)}`
      );
      if (failures >= blindAfter && saved.chain !== "blind") {
        const text = `watcher can't read the chain: ${failures} ticks failed in a row (${String(
          e?.message ?? e
        ).slice(
          0,
          160
        )}). likely: RPC down or rate limiting — the gates may be fine`;
        const status = await post(
          webhook,
          message([{ bad: true, text }])
        ).catch(() => 0);
        log(`blind alert (${status})`);
        if (status >= 200 && status < 300) {
          saved = { ...saved, chain: "blind" };
          save(saved);
        }
      }
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
