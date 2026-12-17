// @ts-nocheck
//
// money-market sources: every DIA-fed reserve moves onto its GatedOracle, every
// USDOracleAdapter that multiplied by a raw DIA feed onto its gated twin, each HOLLAR pool share
// onto a gate over its share-in-HOLLAR EMA, the pool 10044 peg (aEURC) onto the gated
// EUR/USD, and the SPY CheckedOracle's check switched on (spy-check-oracle). deploy first: deploy-gated-oracles-hydration. Root, atomic: the aave-manager call
// goes through dispatchAsFallible + dispatchEvmCall, so an EVM revert fails the whole batch. the
// preflight refuses to build unless every gate and adapter is wired as specified.
//
// MARKET_NAME=Hydration HARDHAT_NETWORK=hydration FORK=hydration npx hardhat dia-gated-oracles
//
import {
  getApi,
  generateProposalV2,
  aaveManagerFallibleCall,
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
import { parity } from "../../helpers/price-parity.js";
import { spyCheckCalls } from "./spy-check-oracle";
import {
  GATED_ORACLES,
  GATED_ADAPTERS,
  GATED_POOLS,
  HOLLAR_USD,
  TC_EMERGENCY_ADMIN,
  gatedDeploymentName,
  adapterDeploymentName,
  checkDeploymentName,
  hollarDeploymentName,
  poolCheckDeploymentName,
  poolPriceDeploymentName,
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
const GATE_ABI = [
  "function owner() view returns (address)",
  "function thresholdAdmin() view returns (address)",
  "function source() view returns (address)",
  "function checkOracle() view returns (address)",
  "function maxDiffBps() view returns (uint256)",
  "function pusher() view returns (address)",
];
const LEGS_ABI = [
  "function assetToX() view returns (address)",
  "function xToUsd() view returns (address)",
  "function quote() view returns (address)",
  "function assetToXOracle() view returns (address)",
  "function XToUsdOracle() view returns (address)",
];
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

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

  // preflight: every gate and adapter wired as specified, before any call is built
  const problems = [];
  const at = (a, abi) => new hre.ethers.Contract(a, abi, hre.ethers.provider);
  const expect = async (label, got, want) => {
    const g = String(await got);
    if (g.toLowerCase() !== String(want).toLowerCase())
      problems.push(`${label}: ${g} != ${want}`);
  };
  const gate = async (name, source, check, band) => {
    const addr = (await hre.deployments.get(gatedDeploymentName(name))).address;
    if ((await hre.ethers.provider.getCode(addr)) === "0x")
      return problems.push(`${name}: no code at ${addr}`);
    const g = at(addr, GATE_ABI);
    await expect(`${name} owner`, g.owner(), admin);
    await expect(
      `${name} thresholdAdmin`,
      g.thresholdAdmin(),
      TC_EMERGENCY_ADMIN
    );
    await expect(`${name} source`, g.source(), source);
    await expect(`${name} checkOracle`, g.checkOracle(), check);
    await expect(`${name} maxDiffBps`, g.maxDiffBps(), band);
    await expect(
      `${name} pusher`,
      g.pusher(),
      hre.ethers.constants.AddressZero
    );
  };
  const usdt = (await hre.deployments.get(gatedDeploymentName("USDT"))).address;
  for (const s of GATED_ORACLES) {
    let check = s.check;
    if (s.xToUSD) {
      check = (await hre.deployments.get(checkDeploymentName(s))).address;
      const c = at(check, LEGS_ABI);
      if (s.xToUSD === "USDT") {
        await expect(`${s.name} check assetToX`, c.assetToX(), s.check);
        await expect(`${s.name} check quote`, c.quote(), usdt);
      } else {
        await expect(`${s.name} check assetToX`, c.assetToXOracle(), s.check);
        await expect(`${s.name} check xToUSD`, c.XToUsdOracle(), s.xToUSD);
      }
    }
    await gate(s.name, s.source, check, s.maxDiffBps);
  }
  for (const a of GATED_ADAPTERS) {
    const c = at(
      (await hre.deployments.get(adapterDeploymentName(a.name))).address,
      LEGS_ABI
    );
    await expect(`${a.name} assetToX`, c.assetToXOracle(), a.assetToX);
    await expect(
      `${a.name} xToUSD`,
      c.XToUsdOracle(),
      (
        await hre.deployments.get(gatedDeploymentName(a.gated))
      ).address
    );
  }
  const hollar = (await hre.deployments.get(hollarDeploymentName)).address;
  const one = at(hollar, [...FEED_ABI, ...GATE_ABI]);
  await expect("HOLLAR/USD owner", one.owner(), admin);
  await expect("HOLLAR/USD answer", one.latestAnswer(), HOLLAR_USD);
  for (const p of GATED_POOLS) {
    const price = (await hre.deployments.get(poolPriceDeploymentName(p.name)))
      .address;
    const check = (await hre.deployments.get(poolCheckDeploymentName(p.name)))
      .address;
    const usd = p.xToUSD.startsWith("0x")
      ? p.xToUSD
      : (await hre.deployments.get(gatedDeploymentName(p.xToUSD))).address;
    const pc = at(price, LEGS_ABI);
    await expect(`${p.name} price assetToX`, pc.assetToX(), p.shareInHollar);
    await expect(`${p.name} price xToUsd`, pc.xToUsd(), hollar);
    const cc = at(check, LEGS_ABI);
    await expect(`${p.name} check assetToX`, cc.assetToX(), p.shareInX);
    await expect(`${p.name} check xToUsd`, cc.xToUsd(), usd);
    await gate(p.name, price, check, p.maxDiffBps);
  }

  const fmt8 = (v) => (Number(v.toString()) / 1e8).toFixed(8);
  // a gate a poke behind its source still matches within a few bps; a pool moving off another
  // basis (HEURC: aEURC × DIA EUR) steps by the in-pool premium over DIA
  const rebased = new Set(
    GATED_POOLS.filter((p) => !same(p.replaces, p.shareInHollar)).map(
      (p) => p.name
    )
  );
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
    const p = parity(old, next, rebased.has(r.symbol) ? 150 : 50);
    if (!p.ok)
      problems.push(
        `${r.symbol}: next source ${
          p.reason ?? `${p.bps} bps from the live one`
        }`
      );
    console.log(
      `${r.symbol.padEnd(13)} ${r.expected} -> ${r.next}  ${fmt8(
        old
      )} -> ${fmt8(next)} (${p.bps ?? p.reason} bps)`
    );
  }

  const spy = await spyCheckCalls(hre, admin, network);
  problems.push(...spy.problems);

  if (problems.length)
    throw new Error(`preflight failed:\n  ${problems.join("\n  ")}`);
  console.log(
    `preflight ok: ${GATED_ORACLES.length + GATED_POOLS.length} gates, ${
      GATED_ADAPTERS.length
    } adapters, SPY check`
  );

  const txs = [];
  const data = aaveOracle.interface.encodeFunctionData("setAssetSources", [
    rows.map((r) => r.asset),
    rows.map((r) => r.next),
  ]);
  txs.push(
    await aaveManagerFallibleCall({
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
  txs.push(...spy.txs);

  const preimage = await generateProposalV2(txs, false);
  const decoder = new ProposalDecoder(hre);
  await decoder.init();
  console.log("submit preimage:");
  console.log(preimage.toHex());
  decoder.printTree(decoder.transformCall(preimage.toHuman()));
  console.log("hash:", preimage.hash.toHex());
  console.log("length:", preimage.encodedLength);
});
