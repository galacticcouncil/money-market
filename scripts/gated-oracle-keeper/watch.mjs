// watches the gated oracles and their keeper from the chain; posts to discord when a state changes.
// env: RPC, ORACLES (comma list, required), KEEPER_ADDRESS, DISCORD_WEBHOOK_URL, INTERVAL_MS (60000),
//      LAG_S (300), MAX_STALE_S (172800), LEG_MAX_STALE_S (129600), MIN_BALANCE_ETH (0.005),
//      BLIND_AFTER (5 failed ticks), MIN_MOVE_BPS (5) and HEARTBEAT_S (21600) as the keeper's,
//      STATE_FILE (/data/state.json)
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
  "function checkOracle() view returns (address)",
];
const ROUND_ABI = [
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
];
const LIMIT = 1990;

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

const LEGS_ABI = [
  "function assetToX() view returns (address)",
  "function xToUsd() view returns (address)",
];

/**
 * Reads what a gate is once: its name, whether its source is a block-round composite (it has an
 * EMA leg, `assetToX`) and, for a composite check, the USD leg whose own age the block round hides.
 */
export async function initGate(address, provider) {
  const c = new ethers.Contract(address, ABI, provider);
  const [name, src, check] = await Promise.all([
    c.description(),
    c.source(),
    c.checkOracle(),
    c.previewPoke(),
  ]);
  const derived = await new ethers.Contract(src, LEGS_ABI, provider)
    .assetToX()
    .then(
      () => true,
      () => false
    );
  const leg = await new ethers.Contract(check, LEGS_ABI, provider)
    .xToUsd()
    .catch(() => null);
  return { c, meta: { key: address, name, derived, leg } };
}

/** Initializes each gate on its own: a broken one is reported and retried, never fatal to the rest. */
export async function initGates(addresses, init) {
  const settled = await Promise.allSettled(addresses.map((a) => init(a)));
  return settled.map((s, i) =>
    s.status === "fulfilled"
      ? { key: addresses[i], gate: s.value }
      : {
          key: addresses[i],
          error: String(
            s.reason?.reason ?? s.reason?.message ?? s.reason
          ).slice(0, 120),
        }
  );
}

/**
 * where one gate stands, against what the watcher saw before. `pendingSince` belongs to the gate's
 * accepted cursor: it starts when a newer round first appears and is kept until the cursor moves,
 * so a source publishing faster than the lag can't keep resetting it.
 *
 * states: ok, source-down, check-down, unpoked (keeper), refused (gate), stale-leg (a composite check's
 * USD input silent), stale (source silent).
 */
export function assess(r, prev, nowS, cfg) {
  const now = BigInt(nowS);
  const sourceLive = r.updatedAt > 0n && r.price > 0n;
  let pending = false;
  if (sourceLive && r.updatedAt > r.cursor && r.updatedAt !== r.voided) {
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
  else if (
    r.legUpdatedAt != null &&
    now - r.legUpdatedAt >= BigInt(cfg.legMaxStaleS)
  )
    state = "stale-leg";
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
  const held =
    r.stored != null
      ? `price held at ${usd(r.stored)} since ${span(now - r.storedAt)} ago`
      : "";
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
    case "stale-leg":
      return `${r.name}: its check's USD input ${short(
        r.leg
      )} last published ${span(now - r.legUpdatedAt)} ago (limit ${span(
        BigInt(cfg.legMaxStaleS)
      )}) → the gate vetoes against an old rate. likely: DIA's updater stopped writing that rate`;
    case "stale":
      return `${r.name}: nothing newer from the source for ${span(
        now - r.storedAt
      )} (limit ${span(
        BigInt(cfg.maxStaleS)
      )}) → ${held}. likely: DIA's updater stopped writing this key`;
    case "unreadable":
      return `${r.name}: can't read the gate (${r.error}) → state unknown. likely: RPC trouble, a wrong address in ORACLES, or a malformed answer`;
    default:
      return `${r.name}: ${state}`;
  }
}

/** the bullet for a gate leaving a problem, saying what changed rather than assuming. */
export function recovery(was, r) {
  if (was === "source-down") return `${r.name}: source answering again`;
  if (was === "stale") return `${r.name}: source published again`;
  if (was === "stale-leg")
    return `${r.name}: check's USD input published again`;
  if (was === "unreadable") return `${r.name}: readable again`;
  return `${r.name}: caught up — the gate copied a newer round (price ${usd(
    r.stored
  )})`;
}

/** state transitions between two ticks as bullets, each with its key and flagged bad or recovered. */
export function transitions(prev, next, details) {
  const lines = [];
  for (const [k, s] of Object.entries(next)) {
    const was = prev[k] ?? "ok";
    if (s !== was)
      lines.push({ key: k, bad: s !== "ok", text: details(k, s, was) });
  }
  return lines;
}

/**
 * discord messages for a set of lines: problems first, every line whole and in exactly one page,
 * each page under discord's 2000 characters.
 */
export function pages(lines) {
  const bad = lines.filter((l) => l.bad).length;
  const sorted = [...lines].sort((a, b) => b.bad - a.bad);
  const out = [];
  let cur = null;
  for (const l of sorted) {
    const text =
      l.text.length > LIMIT - 80 ? `${l.text.slice(0, LIMIT - 81)}…` : l.text;
    if (!cur || cur.body.length + text.length + 3 > LIMIT - 60) {
      cur = { keys: [], body: "" };
      out.push(cur);
    }
    cur.keys.push(l.key);
    cur.body += `\n- ${text}`;
  }
  const head = bad
    ? `**gated oracles: ${bad} problem${bad > 1 ? "s" : ""}**`
    : "**gated oracles: recovered**";
  return out.map((p, i) => ({
    keys: p.keys,
    content: `${head}${out.length > 1 ? ` (${i + 1}/${out.length})` : ""}${
      p.body
    }`,
  }));
}

/** a single message, for the blind alert. */
export const message = (lines) => pages(lines)[0]?.content ?? "";

/**
 * The state to keep after a tick: every key moves to its new entry, except one whose transition
 * wasn't delivered — that keeps its previous entry, so the next tick alerts it again.
 */
export function commit(prev, next, lines, delivered) {
  const undelivered = new Set(
    lines.filter((l) => !delivered.has(l.key)).map((l) => l.key)
  );
  const feeds = {};
  for (const [k, v] of Object.entries(next.feeds))
    feeds[k] = undelivered.has(k)
      ? { ...v, state: prev.feeds[k]?.state ?? "ok" }
      : v;
  return {
    feeds,
    balance: undelivered.has("balance") ? prev.balance ?? "ok" : next.balance,
    chain: undelivered.has("chain") ? prev.chain ?? "ok" : next.chain,
  };
}

async function post(url, content) {
  const r = await fetch(`${url}${url.includes("?") ? "&" : "?"}wait=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  });
  return r.status;
}

async function read(gate, provider, watched) {
  const { c, meta } = gate;
  const [
    [ok, price, updatedAt],
    cursor,
    stored,
    storedAt,
    band,
    [checkOk, check],
    voided,
  ] = await Promise.all([
    c.previewPoke(),
    c.sourceUpdatedAt(),
    c.latestAnswer(),
    c.latestTimestamp(),
    c.maxDiffBps(),
    c.checkPrice(),
    new ethers.Contract(
      meta.key,
      ["function voidedSourceAt() view returns (uint256)"],
      provider
    )
      .voidedSourceAt()
      .then(
        (v) => v.toBigInt(),
        () => 0n
      ),
  ]);
  // a leg that's itself a watched gate is covered by its own state
  let legUpdatedAt = null;
  if (meta.leg && !watched.has(meta.leg.toLowerCase())) {
    const [, , , u] = await new ethers.Contract(
      meta.leg,
      ROUND_ABI,
      provider
    ).latestRoundData();
    legUpdatedAt = u.toBigInt();
  }
  return {
    ...meta,
    ok,
    price: price.toBigInt(),
    updatedAt: updatedAt.toBigInt(),
    cursor: cursor.toBigInt(),
    voided,
    stored: stored.toBigInt(),
    storedAt: storedAt.toBigInt(),
    band: band.toString(),
    checkOk,
    check: check.toBigInt(),
    legUpdatedAt,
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
    legMaxStaleS: Number(env.LEG_MAX_STALE_S ?? 129_600),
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
  const watched = new Set(oracles.map((a) => a.toLowerCase()));

  // each gate initializes on its own; one that fails is retried every tick and reported unreadable
  const gates = new Map(oracles.map((a) => [a, null]));
  const initErrors = new Map();
  const initPending = async () => {
    const todo = [...gates].filter(([, g]) => !g).map(([a]) => a);
    if (!todo.length) return;
    for (const r of await initGates(todo, (a) => initGate(a, provider))) {
      if (r.gate) {
        gates.set(r.key, r.gate);
        initErrors.delete(r.key);
      } else initErrors.set(r.key, r.error);
    }
  };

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
  await initPending();
  log(
    `watching ${oracles.length} gates (${initErrors.size} not yet readable), keeper ${keeperAddress}, lag ${cfg.lagS}s`
  );

  for (;;) {
    try {
      await initPending();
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
      const keys = [...gates.keys()];
      const settled = await Promise.allSettled(
        keys.map((k) =>
          gates.get(k)
            ? read(gates.get(k), provider, watched)
            : Promise.reject(new Error(initErrors.get(k) ?? "not initialized"))
        )
      );

      const next = {
        feeds: {},
        balance: balance.lt(minBalance) ? "low" : "ok",
        chain: "ok",
      };
      const prevStates = {
        balance: saved.balance ?? "ok",
        chain: saved.chain ?? "ok",
      };
      const nextStates = { balance: next.balance, chain: "ok" };
      const byKey = new Map();
      settled.forEach((s, i) => {
        const key = keys[i];
        const name = gates.get(key)?.meta.name ?? short(key);
        const prev = saved.feeds[key] ?? {};
        prevStates[key] = prev.state ?? "ok";
        if (s.status === "rejected") {
          next.feeds[key] = { ...prev, state: "unreadable" };
          byKey.set(key, {
            name,
            error: String(
              s.reason?.reason ?? s.reason?.message ?? s.reason
            ).slice(0, 120),
          });
        } else {
          const a = assess(s.value, prev, nowS, cfg);
          next.feeds[key] = a;
          byKey.set(key, { ...s.value, pendingSince: a.pendingSince });
        }
        nextStates[key] = next.feeds[key].state;
      });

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
      const delivered = new Set();
      for (const p of pages(lines)) {
        const status = await post(webhook, p.content).catch(() => 0);
        log(`alert page sent (${status}): ${p.keys.length} line(s)`);
        if (status < 200 || status >= 300) break;
        for (const k of p.keys) delivered.add(k);
      }
      saved = commit(saved, next, lines, delivered);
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
          message([{ key: "chain", bad: true, text }])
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
