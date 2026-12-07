// pokes every GatedOracle whose source has a newer in-band round; logs rounds the gate refuses.
// env: RPC, PRIVATE_KEY (or KEY_FILE holding it), ORACLES (comma list, default: deployments/hydration/*-GatedOracle.json
//      when run from the repo), INTERVAL_MS (default 30000), GAS_LIMIT (default 400000), STATUS_EVERY (ticks, default 120)
import fs from "node:fs";
import { ethers } from "ethers";

const provider = new ethers.providers.JsonRpcProvider(
  process.env.RPC ?? "https://rpc.hydradx.cloud"
);
const wallet = new ethers.Wallet(
  (
    process.env.PRIVATE_KEY ?? fs.readFileSync(process.env.KEY_FILE, "utf8")
  ).trim(),
  provider
);
const interval = Number(process.env.INTERVAL_MS ?? 30_000);
const gasLimit = Number(process.env.GAS_LIMIT ?? 400_000);
const abi = [
  "function previewPoke() view returns (bool ok, int256 price, uint256 updatedAt, uint256 deviationBps)",
  "function sourceUpdatedAt() view returns (uint256)",
  "function maxDiffBps() view returns (uint256)",
  "function description() view returns (string)",
  "function poke() returns (int256)",
];

const dir = new URL("../../deployments/hydration/", import.meta.url);
const addresses = process.env.ORACLES
  ? process.env.ORACLES.split(",")
      .map((a) => a.trim())
      .filter(Boolean)
  : fs.existsSync(dir)
  ? fs
      .readdirSync(dir)
      .filter((f) => f.endsWith("-GatedOracle.json"))
      .map((f) => JSON.parse(fs.readFileSync(new URL(f, dir), "utf8")).address)
  : [];
const oracles = await Promise.all(
  addresses.map(async (a) => {
    const c = new ethers.Contract(a, abi, wallet);
    return { c, name: await c.description() };
  })
);
// USDT/USD first (other gates' checks read it), USDC/USD next, pool gates last: their source is
// the USDC/USDT gate's latest round, so poking those first lets a pool follow in the same tick.
const rank = (n) =>
  n === "USDT/USD" ? 0 : n === "USDC/USD" ? 1 : n.startsWith("2-Pool-") ? 3 : 2;
oracles.sort((a, b) => rank(a.name) - rank(b.name));
const log = (...a) => console.log(new Date().toISOString(), ...a);
log(
  `keeper ${wallet.address}, ${oracles.length} oracles: ${oracles
    .map((o) => o.name)
    .join(", ")}`
);
const refused = new Map();
const statusEvery = Number(process.env.STATUS_EVERY ?? 120);
let ticks = 0;
let pokes = 0;

async function tick() {
  for (const { c, name } of oracles) {
    try {
      const [[ok, price, updatedAt, dev], last] = await Promise.all([
        c.previewPoke(),
        c.sourceUpdatedAt(),
      ]);
      if (!updatedAt.gt(last)) continue;
      if (!ok) {
        if (refused.get(name) !== updatedAt.toString()) {
          refused.set(name, updatedAt.toString());
          log(
            `REFUSED ${name} ${ethers.utils.formatUnits(
              price,
              8
            )} at ${updatedAt}: ${dev} bps from check (band ${await c.maxDiffBps()})`
          );
        }
        continue;
      }
      refused.delete(name);
      pokes++;
      const gasPrice = (await provider.getGasPrice()).mul(3).div(2);
      const tx = await c.poke({ gasLimit, gasPrice, type: 0 });
      const rcpt = await tx.wait();
      log(
        `poked ${name} ${ethers.utils.formatUnits(price, 8)} (${dev} bps) tx ${
          rcpt.transactionHash
        } status ${rcpt.status}`
      );
    } catch (e) {
      log(
        `error ${name}: ${String(e?.reason ?? e?.message ?? e).slice(0, 200)}`
      );
    }
  }
}

for (;;) {
  await tick();
  if (++ticks % statusEvery === 0) {
    const bal = await provider.getBalance(wallet.address).catch(() => null);
    log(
      `status: ${oracles.length} oracles, ${pokes} pokes, ${
        refused.size
      } refusing, balance ${bal ? ethers.utils.formatEther(bal) : "?"}`
    );
  }
  await new Promise((r) => setTimeout(r, interval));
}
