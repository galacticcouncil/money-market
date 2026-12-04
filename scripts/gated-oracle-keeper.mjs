// pokes every GatedOracle whose source has a newer in-band round; logs rounds the gate refuses.
// env: RPC, KEY_FILE (keeper private key), ORACLES (comma list, default: deployments/hydration/*-GatedOracle.json),
//      INTERVAL_MS (default 30000), GAS_LIMIT (default 400000)
import fs from "node:fs";
import { ethers } from "ethers";

const provider = new ethers.providers.JsonRpcProvider(
  process.env.RPC ?? "https://rpc.hydradx.cloud"
);
const wallet = new ethers.Wallet(
  fs.readFileSync(process.env.KEY_FILE, "utf8").trim(),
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

const dir = new URL("../deployments/hydration/", import.meta.url);
const addresses = process.env.ORACLES
  ? process.env.ORACLES.split(",")
  : fs
      .readdirSync(dir)
      .filter((f) => f.endsWith("-GatedOracle.json"))
      .map((f) => JSON.parse(fs.readFileSync(new URL(f, dir), "utf8")).address);
const oracles = await Promise.all(
  addresses.map(async (a) => {
    const c = new ethers.Contract(a, abi, wallet);
    return { c, name: await c.description() };
  })
);
const log = (...a) => console.log(new Date().toISOString(), ...a);
log(
  `keeper ${wallet.address}, ${oracles.length} oracles: ${oracles
    .map((o) => o.name)
    .join(", ")}`
);
const refused = new Map();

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
  await new Promise((r) => setTimeout(r, interval));
}
