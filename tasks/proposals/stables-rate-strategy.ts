// @ts-nocheck
import {
  aaveManagerCall,
  generateProposalV2,
} from "../../helpers/hydration-proposal.js";
import { task } from "hardhat/config";
import { getBatch } from "../../helpers/transaction-batch";
import { FORK, POOL_ADMIN } from "../../helpers";
import ProposalDecoder from "../../helpers/proposal-decoder";

// Switches all four USDC / USDT reserves off rateStrategyStables80 (2 / 6 / 64 @ 80 %) to
// rateStrategyStables85: 1 % base, 8 % at the 85 % kink, 25 % at full utilisation.
//   USDT (10), USDC (22), Wormhole USDC (21), Wormhole USDT (23)
// EURC shares the old contract and stays on it.
//
// The Wormhole reserves report the same on-chain symbols as the native ones, so
// `only: "USDC,USDT"` covers all four; the assets are checked below.
//
// review-rate-strategies reuses a deployed `ReserveStrategy-rateStrategyStables85` artifact when
// its on-chain params match the config, otherwise it deploys one from `deployer` (needs the
// whitelisted deployer key on mainnet). One contract serves all four reserves. The proposal is
// four aave-manager calls: PoolConfigurator.setReserveInterestRateStrategyAddress(asset, strategy),
// with the 100k gas default floored to 1M (dispatchAsAaveManager swallows an out-of-gas, so the
// ref would pass with the strategy unchanged).
//
// Track: EconomicParameters.
// Usage: MARKET_NAME=Hydration HARDHAT_NETWORK=hydration npx hardhat stables-rate-strategy
const RESERVES = [10, 21, 22, 23].map(
  (id) => "0x" + (2n ** 32n + BigInt(id)).toString(16).padStart(40, "0")
);

task(
  `stables-rate-strategy`,
  `USDC / USDT (native + Wormhole) -> rateStrategyStables85 (1 / 8 / 25 @ 85 %)`
).setAction(async function (_, hre) {
  const networkId = FORK ? FORK : hre.network.name;
  const admin = POOL_ADMIN[networkId];

  await hre.run("review-rate-strategies", {
    deploy: true,
    fix: true,
    batch: true,
    only: "USDC,USDT",
  });

  const batch = getBatch();
  const iface = new hre.ethers.utils.Interface([
    "function setReserveInterestRateStrategyAddress(address asset, address strategy)",
  ]);
  const calls = batch.map((tx) =>
    iface.decodeFunctionData("setReserveInterestRateStrategyAddress", tx.data)
  );
  const assets = calls.map(({ asset }) => asset.toLowerCase()).sort();
  if (assets.join() !== [...RESERVES].sort().join()) {
    throw new Error(`expected the four USDC/USDT reserves, got: ${assets.join(", ") || "none"}`);
  }
  if (new Set(calls.map(({ strategy }) => strategy)).size !== 1) {
    throw new Error("the four reserves must share one strategy contract");
  }

  const txs = [];
  for (const el of batch) {
    el.from = admin;
    el.gasLimit = Math.max(Number(el.gasLimit?.toString() ?? 0), 1_000_000);
    txs.push(await aaveManagerCall(el));
  }

  const proposal = await generateProposalV2(txs, false);
  const decoder = new ProposalDecoder(hre);
  await decoder.init();
  console.log("submit preimage:");
  console.log(proposal.toHex());
  decoder.printTree(decoder.transformCall(proposal.toHuman()));
  console.log("hash:", proposal.hash.toHex());
  console.log("length:", proposal.encodedLength);
});
