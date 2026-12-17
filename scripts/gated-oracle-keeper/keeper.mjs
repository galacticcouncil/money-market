// pokes every GatedOracle whose source has a newer in-band round; logs rounds the gate refuses.
// env: RPC, PRIVATE_KEY (or KEY_FILE holding it), ORACLES (comma list, required), INTERVAL_MS (30000),
//      GAS_LIMIT (400000), RECEIPT_TIMEOUT_MS (90000), STATUS_EVERY (ticks, 120), and for block-round
//      sources (pool shares): MIN_MOVE_BPS (5), HEARTBEAT_S (21600)
import fs from "node:fs";
import { ethers } from "ethers";

import { bps, initGate, initGates } from "./watch.mjs";

const env = process.env;
const provider = new ethers.providers.JsonRpcProvider(
  env.RPC ?? "https://rpc.hydradx.cloud"
);
const wallet = new ethers.Wallet(
  (env.PRIVATE_KEY ?? fs.readFileSync(env.KEY_FILE, "utf8")).trim(),
  provider
);
const interval = Number(env.INTERVAL_MS ?? 30_000);
const gasLimit = Number(env.GAS_LIMIT ?? 400_000);
const receiptTimeout = Number(env.RECEIPT_TIMEOUT_MS ?? 90_000);
const minMoveBps = BigInt(env.MIN_MOVE_BPS ?? 5);
const heartbeatS = BigInt(env.HEARTBEAT_S ?? 21_600);
const statusEvery = Number(env.STATUS_EVERY ?? 120);
const abi = [
  "function previewPoke() view returns (bool ok, int256 price, uint256 updatedAt, uint256 deviationBps)",
  "function sourceUpdatedAt() view returns (uint256)",
  "function latestAnswer() view returns (int256)",
  "function latestTimestamp() view returns (uint256)",
  "function maxDiffBps() view returns (uint256)",
  "function description() view returns (string)",
  "function source() view returns (address)",
  "function checkPrice() view returns (bool ok, int256 price)",
  "function voidedSourceAt() view returns (uint256)",
  "function poke() returns (int256)",
];
const log = (...a) => console.log(new Date().toISOString(), ...a);

const addresses = (env.ORACLES ?? "")
  .split(",")
  .map((a) => a.trim())
  .filter(Boolean);
if (!addresses.length) {
  console.error("ORACLES is empty: nothing to keep");
  process.exit(1);
}
const bad = addresses.filter((a) => !ethers.utils.isAddress(a));
if (bad.length) {
  console.error(`ORACLES has invalid addresses: ${bad.join(", ")}`);
  process.exit(1);
}

// USDT/USD first (other gates' checks wait on it), USDC/USD next, pool gates last
const rank = (n) =>
  n === "USDT/USD" ? 0 : n === "USDC/USD" ? 1 : n.startsWith("2-Pool-") ? 3 : 2;

// each gate initializes on its own; one that fails is retried every tick, the rest are kept
const oracles = [];
const pending = new Map(addresses.map((a) => [a, null]));
async function initPending() {
  if (!pending.size) return;
  for (const r of await initGates([...pending.keys()], (a) =>
    initGate(a, provider)
  )) {
    if (r.gate) {
      pending.delete(r.key);
      oracles.push({
        c: new ethers.Contract(r.key, abi, wallet),
        name: r.gate.meta.name,
        derived: r.gate.meta.derived,
      });
      log(
        `gate ${r.gate.meta.name}${r.gate.meta.derived ? "*" : ""} ${
          r.key
        } ready`
      );
    } else if (pending.get(r.key) !== r.error) {
      pending.set(r.key, r.error);
      log(`gate ${r.key} not readable, retrying each tick: ${r.error}`);
    }
  }
  oracles.sort((a, b) => rank(a.name) - rank(b.name));
}
await initPending();
log(
  `keeper ${wallet.address}, ${oracles.length}/${addresses.length} gates ready`
);

const refused = new Map();
let inflight = null; // { nonce, hash, gasPrice, at }
let pokes = 0;

/** whether an eligible round is worth a poke: always for a source round, on change or heartbeat for a block round */
function worth(o, price, stored, storedAt) {
  if (!o.derived) return true;
  const p = price.toBigInt();
  const s = stored.toBigInt();
  const move = s > 0n ? ((p > s ? p - s : s - p) * 10_000n) / s : minMoveBps;
  return (
    move >= minMoveBps ||
    BigInt(Math.floor(Date.now() / 1000)) - storedAt.toBigInt() >= heartbeatS
  );
}

/** sends one poke, never waiting past the receipt timeout; a stuck transaction is replaced at its nonce */
async function send(o, price, dev) {
  const confirmed = await wallet.getTransactionCount("latest");
  if (inflight && inflight.nonce < confirmed) inflight = null;
  let gasPrice = (await provider.getGasPrice()).mul(3).div(2);
  if (inflight) {
    if (Date.now() - inflight.at < receiptTimeout) return;
    const bumped = inflight.gasPrice.mul(13).div(10);
    if (bumped.gt(gasPrice)) gasPrice = bumped;
    log(`replacing ${inflight.hash} at nonce ${inflight.nonce}`);
  }
  const tx = await o.c.poke({ gasLimit, gasPrice, nonce: confirmed, type: 0 });
  inflight = { nonce: confirmed, hash: tx.hash, gasPrice, at: Date.now() };
  const rcpt = await provider
    .waitForTransaction(tx.hash, 1, receiptTimeout)
    .catch(() => null);
  if (!rcpt) {
    log(
      `no receipt for ${tx.hash} (${o.name}) within ${
        receiptTimeout / 1000
      }s; replacing it if still pending`
    );
    return;
  }
  inflight = null;
  pokes++;
  log(
    `poked ${o.name} ${ethers.utils.formatUnits(price, 8)} (${dev} bps) tx ${
      rcpt.transactionHash
    } status ${rcpt.status}`
  );
}

async function tick() {
  await initPending();
  for (const o of oracles) {
    try {
      const [[ok, price, updatedAt, dev], last, stored, storedAt] =
        await Promise.all([
          o.c.previewPoke(),
          o.c.sourceUpdatedAt(),
          o.c.latestAnswer(),
          o.c.latestTimestamp(),
        ]);
      if (!updatedAt.gt(last)) continue;
      if (!ok) {
        if (refused.get(o.name) !== updatedAt.toString()) {
          refused.set(o.name, updatedAt.toString());
          const [[hasCheck, check], band, voided] = await Promise.all([
            o.c.checkPrice(),
            o.c.maxDiffBps(),
            o.c.voidedSourceAt(),
          ]);
          const why = updatedAt.eq(voided)
            ? "voided by a manual price"
            : !hasCheck
            ? "check unavailable"
            : updatedAt.gt(Math.floor(Date.now() / 1000))
            ? "dated in the future"
            : `${bps(
                price.toBigInt(),
                check.toBigInt()
              )} bps from check (band ${band})`;
          log(
            `REFUSED ${o.name} ${ethers.utils.formatUnits(
              price,
              8
            )} at ${updatedAt}: ${why}`
          );
        }
        continue;
      }
      refused.delete(o.name);
      if (worth(o, price, stored, storedAt)) await send(o, price, dev);
    } catch (e) {
      log(
        `error ${o.name}: ${String(e?.reason ?? e?.message ?? e).slice(0, 200)}`
      );
    }
  }
}

for (let ticks = 1; ; ticks++) {
  await tick();
  if (ticks % statusEvery === 0) {
    const bal = await provider.getBalance(wallet.address).catch(() => null);
    log(
      `status: ${oracles.length}/${addresses.length} gates, ${pokes} pokes, ${
        refused.size
      } refusing, balance ${bal ? ethers.utils.formatEther(bal) : "?"}${
        inflight ? `, waiting on ${inflight.hash}` : ""
      }`
    );
  }
  await new Promise((r) => setTimeout(r, interval));
}
