// @ts-nocheck
//
// money-market sources: every DIA-fed reserve moves onto its GatedOracle, every
// USDOracleAdapter that multiplied by a raw DIA feed onto its gated twin, and the pool
// 10044 peg (aEURC) onto the gated EUR/USD. deploy first: deploy-gated-oracles-hydration.
// the stableswap peg makes it Root. dispatchAsAaveManager swallows inner failures: a
// dry-run must show AssetSourceUpdated for every reserve.
//
// MARKET_NAME=Hydration HARDHAT_NETWORK=hydration FORK=hydration npx hardhat dia-gated-oracles
//
import {
  getApi,
  generateProposalV2,
  aaveManagerCall,
} from "../../helpers/hydration-proposal.js";
import {
  ConfigNames,
  getReserveAddresses,
  loadPoolConfig,
} from "../../helpers/market-config-helpers";
import { MARKET_NAME } from "../../helpers/env";
import { task } from "hardhat/config";
import { FORK, POOL_ADMIN } from "../../helpers";
import { getAaveOracle } from "../../helpers/contract-getters";
import ProposalDecoder from "../../helpers/proposal-decoder";
import {
  GATED_ORACLES,
  GATED_ADAPTERS,
  GATED_POOLS,
  gatedDeploymentName,
  adapterDeploymentName,
} from "../misc/deploy-gated-oracles-hydration";

const HEURC_POOL = 10044;
const AEURC = 1044;
const EVM_GAS = 3_000_000;

// reserve symbol (markets/hydration ReserveAssets) -> GatedOracle name
const DIRECT = {
  USDC: "USDC",
  "USDC.WH": "USDC",
  USDT: "USDT",
  "USDT.WH": "USDT",
  WBTC: "WBTC",
  DOT: "DOT",
  TBTC: "TBTC",
  ETH: "ETH",
  PAXG: "PAXG",
  SOL: "SOL",
  EURC: "EUR",
  HYPE: "HYPE",
  ZEC: "ZEC",
  NEAR: "NEAR",
};

const FEED_ABI = ["function latestAnswer() view returns (int256)"];

task(
  `dia-gated-oracles`,
  `money-market DIA sources -> GatedOracles (+ derived USDOracleAdapters, pool 10044 EUR peg)`
).setAction(async function (_, hre) {
  const network = FORK ? FORK : hre.network.name;
  const admin = POOL_ADMIN[network];
  const config = await loadPoolConfig(MARKET_NAME as ConfigNames);
  const reserves = await getReserveAddresses(config, network);
  const aaveOracle = await getAaveOracle();
  const api = await getApi();

  const rows = [];
  for (const [symbol, gated] of Object.entries(DIRECT)) {
    const spec = GATED_ORACLES.find((s) => s.name === gated);
    rows.push({
      symbol,
      expected: spec.source,
      next: (await hre.deployments.get(gatedDeploymentName(gated))).address,
    });
  }
  for (const a of GATED_ADAPTERS) {
    rows.push({
      symbol: a.name,
      expected: a.replaces,
      next: (await hre.deployments.get(adapterDeploymentName(a.name))).address,
    });
  }
  for (const p of GATED_POOLS) {
    rows.push({
      symbol: p.name,
      expected: p.replaces,
      next: (await hre.deployments.get(gatedDeploymentName(p.name))).address,
    });
  }

  const fmt8 = (v) => (Number(v.toString()) / 1e8).toFixed(8);
  for (const r of rows) {
    r.asset = reserves[r.symbol];
    if (!r.asset)
      throw new Error(`${r.symbol}: no reserve address in markets config`);
    const live = await aaveOracle.getSourceOfAsset(r.asset);
    if (live.toLowerCase() !== r.expected.toLowerCase()) {
      throw new Error(
        `${r.symbol}: AaveOracle source ${live} != expected ${r.expected}`
      );
    }
    const [old, next] = await Promise.all([
      new hre.ethers.Contract(
        r.expected,
        FEED_ABI,
        hre.ethers.provider
      ).latestAnswer(),
      new hre.ethers.Contract(
        r.next,
        FEED_ABI,
        hre.ethers.provider
      ).latestAnswer(),
    ]);
    const dev = (Number(next) / Number(old) - 1) * 1e4;
    console.log(
      `${r.symbol.padEnd(13)} ${r.expected} -> ${r.next}  ${fmt8(
        old
      )} -> ${fmt8(next)} (${dev >= 0 ? "+" : ""}${dev.toFixed(1)} bps)`
    );
  }

  const txs = [];
  const data = aaveOracle.interface.encodeFunctionData("setAssetSources", [
    rows.map((r) => r.asset),
    rows.map((r) => r.next),
  ]);
  txs.push(
    await aaveManagerCall({
      from: admin,
      to: aaveOracle.address,
      data,
      gasLimit: EVM_GAS,
    })
  );

  const eur = (await hre.deployments.get(gatedDeploymentName("EUR"))).address;
  const pegs = await api.query.stableswap.poolPegs(HEURC_POOL);
  console.log(`pool ${HEURC_POOL} pegs now: ${JSON.stringify(pegs.toHuman())}`);
  txs.push(
    api.tx.stableswap.updateAssetPegSource(HEURC_POOL, AEURC, { MMOracle: eur })
  );

  const preimage = await generateProposalV2(txs, false);
  const decoder = new ProposalDecoder(hre);
  await decoder.init();
  console.log("submit preimage:");
  console.log(preimage.toHex());
  decoder.printTree(decoder.transformCall(preimage.toHuman()));
  console.log("hash:", preimage.hash.toHex());
  console.log("length:", preimage.encodedLength);
});
