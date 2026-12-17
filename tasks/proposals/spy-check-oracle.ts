// @ts-nocheck
//
// spy: switch the check on in the SPY CheckedOracle (deployed unchecked), gating pushes
// against the HOLLAR->SPY day-EMA like PRIME. source, pusher and stored price unchanged.
// Root, atomic: both aave-manager calls go through dispatchAsFallible + dispatchEvmCall, so if
// either setter reverts the whole batch fails and the oracle stays as it was.
//
// MARKET_NAME=Hydration HARDHAT_NETWORK=hydration FORK=hydration npx hardhat spy-check-oracle
//
import {
  generateProposalV2,
  aaveManagerFallibleCall,
} from "../../helpers/hydration-proposal.js";
import {
  ConfigNames,
  getChainlinkOracles,
  loadPoolConfig,
} from "../../helpers/market-config-helpers";
import { MARKET_NAME } from "../../helpers/env";
import { task } from "hardhat/config";
import { FORK, POOL_ADMIN, ZERO_ADDRESS } from "../../helpers";
import ProposalDecoder from "../../helpers/proposal-decoder";

export const SPY_ORACLE = "0x802893C9CDD5AaC833E52783DF39e572fe8f8538";
// ema-oracle precompile: period byte 04 = day, routed source, HOLLAR (222) -> SPY (1001356)
export const SPY_CHECK_FEED = "0x000001040000000000000000000000de000f478c";
export const SPY_MAX_DIFF_BPS = 500;
const EVM_GAS = 1_000_000;

const ORACLE_ABI = [
  "function latestAnswer() view returns (int256)",
  "function latestTimestamp() view returns (uint256)",
  "function owner() view returns (address)",
  "function pusher() view returns (address)",
  "function checkOracle() view returns (address)",
  "function maxDiffBps() view returns (uint256)",
  "function setMaxDiffBps(uint256)",
  "function setCheckOracle(address)",
];
const FEED_ABI = [
  "function latestAnswer() view returns (int256)",
  "function decimals() view returns (uint8)",
];

/**
 * The SPY check switch-on: checks the oracle is the configured one, owned by the aave manager,
 * still unchecked, and that its stored answer already sits inside the new band of the check feed
 * (else the next push would be refused). Returns the two fallible aave-manager calls and any
 * problems found.
 */
export async function spyCheckCalls(hre, admin, network) {
  const config = await loadPoolConfig(MARKET_NAME as ConfigNames);
  const problems = [];
  const configured = (await getChainlinkOracles(config, network)).SPY;
  if (configured.toLowerCase() !== SPY_ORACLE.toLowerCase())
    problems.push(
      `markets/hydration SPY aggregator ${configured} != ${SPY_ORACLE}`
    );

  const oracle = new hre.ethers.Contract(
    SPY_ORACLE,
    ORACLE_ABI,
    hre.ethers.provider
  );
  const feed = new hre.ethers.Contract(
    SPY_CHECK_FEED,
    FEED_ABI,
    hre.ethers.provider
  );
  const [
    answer,
    updatedAt,
    owner,
    pusher,
    checkOracle,
    band,
    ema,
    emaDecimals,
  ] = await Promise.all([
    oracle.latestAnswer(),
    oracle.latestTimestamp(),
    oracle.owner(),
    oracle.pusher(),
    oracle.checkOracle(),
    oracle.maxDiffBps(),
    feed.latestAnswer(),
    feed.decimals(),
  ]);

  if (owner.toLowerCase() !== admin.toLowerCase())
    problems.push(`SPY oracle owner ${owner} != aave manager ${admin}`);
  if (checkOracle.toLowerCase() !== ZERO_ADDRESS.toLowerCase())
    problems.push(`SPY oracle already checked against ${checkOracle}`);
  if (emaDecimals !== 8 || ema.lte(0))
    problems.push(`SPY check feed answers ${ema} with ${emaDecimals} decimals`);

  const fmt8 = (v) => (Number(v.toString()) / 1e8).toFixed(2);
  const devBps = ema.gt(0) ? (Number(answer) / Number(ema) - 1) * 1e4 : NaN;
  console.log(`SPY CheckedOracle ${SPY_ORACLE}`);
  console.log(
    `  answer ${fmt8(answer)} at ${new Date(
      Number(updatedAt) * 1000
    ).toISOString()}, pusher ${pusher}, band ${band} bps (inert, unchecked)`
  );
  console.log(`  check feed ${SPY_CHECK_FEED} answers ${fmt8(ema)}`);
  console.log(
    `  stored answer vs check feed: ${devBps >= 0 ? "+" : ""}${devBps.toFixed(
      0
    )} bps (band after enactment ${SPY_MAX_DIFF_BPS})`
  );
  if (!(Math.abs(devBps) <= SPY_MAX_DIFF_BPS))
    problems.push(
      `SPY stored answer ${devBps.toFixed(
        0
      )} bps from its check feed: the next push would be refused`
    );

  const txs = [];
  for (const data of [
    oracle.interface.encodeFunctionData("setMaxDiffBps", [SPY_MAX_DIFF_BPS]),
    oracle.interface.encodeFunctionData("setCheckOracle", [SPY_CHECK_FEED]),
  ]) {
    txs.push(
      await aaveManagerFallibleCall({
        from: admin,
        to: SPY_ORACLE,
        data,
        gasLimit: EVM_GAS,
      })
    );
  }
  return { txs, problems };
}

task(
  `spy-check-oracle`,
  `SPY: gate CheckedOracle pushes at ${SPY_MAX_DIFF_BPS} bps around the HOLLAR->SPY day-EMA`
).setAction(async function (_, hre) {
  const network = FORK ? FORK : hre.network.name;
  const { txs, problems } = await spyCheckCalls(
    hre,
    POOL_ADMIN[network],
    network
  );
  if (problems.length)
    throw new Error(`preflight failed:\n  ${problems.join("\n  ")}`);

  const preimage = await generateProposalV2(txs, false);
  const decoder = new ProposalDecoder(hre);
  await decoder.init();
  console.log("submit preimage:");
  console.log(preimage.toHex());
  decoder.printTree(decoder.transformCall(preimage.toHuman()));
  console.log("hash:", preimage.hash.toHex());
  console.log("length:", preimage.encodedLength);
});
