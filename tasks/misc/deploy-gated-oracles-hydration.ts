import { task } from "hardhat/config";
import { BigNumber } from "ethers";
import { POOL_ADMIN } from "../../helpers/constants";
import { FORK } from "../../helpers/hardhat-config-helpers";

// GatedOracles over the DIA feeds: poke() copies a DIA round only when it is newer and
// within maxDiffBps of a 10-min EMA converted to USD, so the EMA can veto a DIA print but never
// set the price. bands and anchors: docs/gated-oracles-hydration.md. owner = aave manager;
// thresholdAdmin (maxDiffBps only) = TC emergency admin, via dispatcher.dispatchAsEmergencyAdmin.
// precompile: 0x000001 | period (02 = 10 min) | 8 zero bytes (routed) | assetA | assetB

const ema10 = (a: number, b: number) =>
  `0x00000102${"0".repeat(16)}${a.toString(16).padStart(8, "0")}${b
    .toString(16)
    .padStart(8, "0")}`;
// runtime EmergencyAdminAccount (governance/mod.rs), EVM-truncated; MULTISIG_ADDRESS is not it
export const TC_EMERGENCY_ADMIN = "0xaa7e0000000000000000000000000000000aa7e1";
const USDT = 10;
const USDC = 22;
const TBTC = 1000765;

const usdtQuoted = (asset: number) => ({
  check: ema10(USDT, asset),
  xToUSD: "USDT" as const,
});

type GatedSpec = {
  name: string;
  description: string;
  source: string; // DIA adapter the AaveOracle reads today
  check: string; // EMA, in the units of its quote asset
  xToUSD?: "USDT" | `0x${string}`; // gated USDT/USD or a fixed second leg
  checkName?: string; // share the tBTC check between the two BTC feeds
  maxDiffBps: number;
};

export const GATED_ORACLES: GatedSpec[] = [
  // Deploy the quote gate first. Its USDC-per-USDT check assumes USDC at USD par.
  {
    name: "USDT",
    description: "USDT/USD",
    source: "0x8b0DDfB8F56690eAde9ECa23a7d90E153C268d5B",
    check: ema10(USDC, USDT),
    maxDiffBps: 300,
  },
  {
    name: "USDC",
    description: "USDC/USD",
    source: "0x17711BE5D63B2Fe8A2C379725DE720773158b954",
    ...usdtQuoted(USDC),
    maxDiffBps: 300,
  },
  // asset 19 has no arbed pool (trades ~-22% vs DIA): checked against tBTC
  {
    name: "WBTC",
    description: "WBTC/USD",
    source: "0xeDD9A7C47A9F91a0F2db93978A88844167B4a04f",
    ...usdtQuoted(TBTC),
    checkName: "TBTC",
    maxDiffBps: 500,
  },
  {
    name: "DOT",
    description: "DOT/USD",
    source: "0xFBCa0A6dC5B74C042DF23025D99ef0F1fcAC6702",
    ...usdtQuoted(5),
    maxDiffBps: 600,
  },
  {
    name: "TBTC",
    description: "tBTC/USD",
    source: "0xe5AcDfB0d5EC5cE34F7448B41ef4a97c4e83D9c1",
    ...usdtQuoted(TBTC),
    maxDiffBps: 500,
  },
  {
    name: "ETH",
    description: "ETH/USD",
    source: "0x1AF549Fe19A9B73D094173C41e18BF7F357F594b",
    ...usdtQuoted(34),
    maxDiffBps: 500,
  },
  {
    name: "PAXG",
    description: "PAXG/USD",
    source: "0x8fB61B8E81C2f17695F14A136C98b0C4013bc105",
    ...usdtQuoted(39),
    maxDiffBps: 500,
  },
  {
    name: "SOL",
    description: "SOL/USD",
    source: "0x2FAA73BCC0115b9F67d2f36E53738B7FF95f0D2C",
    ...usdtQuoted(1000752),
    maxDiffBps: 500,
  },
  // EUR via 2-Pool-HEURC (10044): aEURC(1044) per share x share per HOLLAR(222), 10-min
  {
    name: "EUR",
    description: "EUR/USD",
    source: "0xaa47a5662269270D3DF33Ae08F806e383611575c",
    check: "0x00000102737461626c6573770000273c00000414",
    xToUSD: "0x00000102737461626c657377000000de0000273c",
    maxDiffBps: 300,
  },
  {
    name: "HYPE",
    description: "HYPE/USD",
    source: "0xa2F5bb6B23F7Cdf1a04f50103796D1b305ec17a7",
    ...usdtQuoted(1001355),
    maxDiffBps: 500,
  },
  {
    name: "ZEC",
    description: "ZEC/USD",
    source: "0xD76F6E296e34Ad163439d16731800C3E2C081c6e",
    ...usdtQuoted(1001357),
    maxDiffBps: 500,
  },
  {
    name: "NEAR",
    description: "NEAR/USD",
    source: "0x645ba3e65038A7785b1b7D0A67cb90fe8211843E",
    ...usdtQuoted(1001358),
    maxDiffBps: 500,
  },
];

type AdapterSpec = {
  name: string;
  replaces: string; // live AaveOracle source, same assetToX leg over the raw DIA feed
  assetToX: string;
  gated: string; // GATED_ORACLES name used as xToUSD
};

export const GATED_ADAPTERS: AdapterSpec[] = [
  {
    name: "VDOT",
    replaces: "0x2fFa376E0a84606e4Ccb3738071312A34Cebad6C",
    assetToX: "0x00000102626966726f73746f000000050000000f",
    gated: "DOT",
  },
  {
    name: "2-POOL-GDOT",
    replaces: "0xedbD21F476039C6019d2EC3e97f949af98a5c121",
    assetToX: "0x00000102737461626c657377000003e9000002b2",
    gated: "DOT",
  },
  {
    name: "2-POOL-GETH",
    replaces: "0x32CC29cA6924B16077056A7B049663AF153D9E90",
    assetToX: "0x00000102737461626c657377000003ef00001068",
    gated: "ETH",
  },
  {
    name: "3-POOL",
    replaces: "0xFbD6F083b9e8683fe62B21cF5849f362238610AF",
    assetToX: "0x00000102737461626c657377000003ea00000067",
    gated: "USDT",
  },
  {
    name: "2-POOL-GSOL",
    replaces: "0xCD3648A48378cBDa915f6be0A30073b76593Ed9A",
    assetToX: "0x00000102737461626c657377000003f100015f91",
    gated: "SOL",
  },
  {
    name: "WSTETH",
    replaces: "0x78F2cE6E1359bFbcaCD1874c20486C9D7aa4022a",
    assetToX: "0xBE6B91cCb5b41e68426Dcb584830A360093c2775",
    gated: "ETH",
  },
  {
    name: "JITOSOL",
    replaces: "0x2A8A9111ba47105db0609FB161628350fE4aB8A2",
    assetToX: "0x64b7BbAC63E5aDcA0ec35C4AEBf9937Fc1d79C1D",
    gated: "SOL",
  },
];

// HOLLAR stablepool shares keep the price they have: the 10-min EMA of the share in HOLLAR,
// HOLLAR = $1. the gate passes it only within band of the day EMA of the share in the pool's
// other asset × that asset's USD price (a gate above, or DIA's rate feed): DIA vetoes, never sets.
const stable = (period: string) => (a: number, b: number) =>
  `0x000001${period}737461626c657377${a.toString(16).padStart(8, "0")}${b
    .toString(16)
    .padStart(8, "0")}`;
const stable10 = stable("02");
const stableDay = stable("04");
const HOLLAR = 222;
export const HOLLAR_USD = 100_000_000;

type PoolSpec = {
  name: string; // reserve symbol in markets/hydration
  description: string;
  replaces: string; // live AaveOracle source
  shareInHollar: string;
  shareInX: string;
  xToUSD: "USDC" | "USDT" | "EUR" | `0x${string}`; // a gate above, or DIA's rate feed
  maxDiffBps: number;
};

const pool = (
  name: string,
  id: number,
  x: number,
  xToUSD: PoolSpec["xToUSD"],
  maxDiffBps: number,
  replaces = stable10(HOLLAR, id)
): PoolSpec => ({
  name,
  description: `${name.replace("2-POOL", "2-Pool")}/USD`,
  replaces,
  shareInHollar: stable10(HOLLAR, id),
  shareInX: stableDay(x, id),
  xToUSD,
  maxDiffBps,
});

export const GATED_POOLS: PoolSpec[] = [
  pool("2-POOL-HUSDC", 110, 1003, "USDC", 200),
  pool("2-POOL-HUSDT", 111, 1002, "USDT", 200),
  pool(
    "2-POOL-HUSDS",
    112,
    1000745,
    "0x4b32bffc6acd751446e79e8687ef3815fd7924fd",
    300
  ),
  pool(
    "2-POOL-HUSDE",
    113,
    1000625,
    "0x22cdea305cee63d082e79f8c5db939eecd0265d0",
    300
  ),
  pool("2-POOL-HUSDC.WH", 114, 1021, "USDC", 200),
  pool("2-POOL-HUSDT.WH", 115, 1023, "USDT", 200),
  // was aEURC per share × raw DIA EUR: moves onto the HOLLAR basis of the pools above
  pool(
    "2-POOL-HEURC",
    10044,
    1044,
    "EUR",
    300,
    "0x71691b7EE575a2842b242cE8E0AEcdB0e031B725"
  ),
];

export const gatedDeploymentName = (name: string) => `${name}-GatedOracle`;
export const hollarDeploymentName = "HOLLAR-ONE-ManagedOracle";
export const poolPriceDeploymentName = (name: string) =>
  `${name}-PRICE-USDRoundAdapter`;
export const poolCheckDeploymentName = (name: string) =>
  `${name}-ROUND-USDRoundAdapter`;
// a USDT-quoted check waits while the USDT gate holds an eligible round (GatedQuoteAdapter);
// a check over a fixed second leg is a plain product (USDOracleAdapter)
export const checkContract = (s: GatedSpec) =>
  s.xToUSD === "USDT" ? "GatedQuoteAdapter" : "USDOracleAdapter";
export const checkDeploymentName = (s: GatedSpec) =>
  `${s.checkName ?? s.name}-CHECK-${checkContract(s)}`;
export const adapterDeploymentName = (name: string) =>
  `${name}-GATED-USDOracleAdapter`;

const FEED_ABI = ["function latestAnswer() view returns (int256)"];

task(
  `deploy-gated-oracles-hydration`,
  `Deploys GatedOracles over the DIA feeds and USDOracleAdapters that read them, with pinned params`
)
  .addOptionalParam(
    "only",
    "Comma-separated subset of GatedOracle / adapter names, including their dependencies"
  )
  .setAction(async ({ only }: { only?: string }, hre) => {
    const network = hre.network.name;
    const owner = POOL_ADMIN[network] ?? POOL_ADMIN[FORK];
    const thresholdAdmin = TC_EMERGENCY_ADMIN;
    if (!owner) throw new Error(`No POOL_ADMIN for network ${network}`);
    const wanted = only
      ? new Set(only.split(",").map((s) => s.trim().toUpperCase()))
      : undefined;
    const adapters = GATED_ADAPTERS.filter(
      (a) => !wanted || wanted.has(a.name)
    );
    const pools = GATED_POOLS.filter((p) => !wanted || wanted.has(p.name));
    if (wanted) {
      for (const a of adapters) wanted.add(a.gated);
      for (const p of pools)
        if (!p.xToUSD.startsWith("0x")) wanted.add(p.xToUSD);
      if (GATED_ORACLES.some((s) => wanted.has(s.name) && s.xToUSD === "USDT"))
        wanted.add("USDT");
    }
    const { deployer } = await hre.getNamedAccounts();
    const bn8 = (v: BigNumber) => (Number(v.toString()) / 1e8).toFixed(8);

    console.log(
      `\nnetwork ${network} | owner (POOL_ADMIN) ${owner} | thresholdAdmin ${thresholdAdmin} | deployer ${deployer}\n`
    );

    for (const s of GATED_ORACLES.filter(
      (s) => !wanted || wanted.has(s.name)
    )) {
      let check = s.check;
      if (s.xToUSD) {
        const quote =
          s.xToUSD === "USDT"
            ? (await hre.deployments.get(gatedDeploymentName("USDT"))).address
            : s.xToUSD;
        const ref = await hre.deployments.deploy(checkDeploymentName(s), {
          from: deployer,
          contract: checkContract(s),
          args: [s.check, quote],
          log: true,
        });
        check = ref.address;
      }

      const dep = await hre.deployments.deploy(gatedDeploymentName(s.name), {
        from: deployer,
        contract: "GatedOracle",
        args: [
          s.description,
          1,
          owner,
          s.source,
          check,
          s.maxDiffBps,
          thresholdAdmin,
        ],
        log: true,
      });
      const oracle = await hre.ethers.getContractAt("GatedOracle", dep.address);
      const src = await hre.ethers.getContractAt(FEED_ABI, s.source);
      const [answer, raw, [ok, checkPrice], ownerOnChain, adminOnChain] =
        await Promise.all([
          oracle.latestAnswer(),
          src.latestAnswer(),
          oracle.checkPrice(),
          oracle.owner(),
          oracle.thresholdAdmin(),
        ]);
      if (ownerOnChain.toLowerCase() !== owner.toLowerCase())
        throw new Error(`${s.name}: owner ${ownerOnChain} != ${owner}`);
      if (adminOnChain.toLowerCase() !== thresholdAdmin.toLowerCase())
        throw new Error(
          `${s.name}: thresholdAdmin ${adminOnChain} != ${thresholdAdmin}`
        );
      const dev = ok ? (Number(answer) / Number(checkPrice) - 1) * 1e4 : NaN;
      console.log(
        `${s.name.padEnd(5)} GatedOracle ${dep.address} answer ${bn8(
          answer
        )} (DIA ${bn8(raw)}) check ${ok ? bn8(checkPrice) : "UNAVAILABLE"} ${
          ok ? `${dev >= 0 ? "+" : ""}${dev.toFixed(0)} bps` : ""
        } band ${s.maxDiffBps}`
      );
    }

    for (const a of adapters) {
      const gated = await hre.deployments.get(gatedDeploymentName(a.gated));
      const dep = await hre.deployments.deploy(adapterDeploymentName(a.name), {
        from: deployer,
        contract: "USDOracleAdapter",
        args: [a.assetToX, gated.address],
        log: true,
      });
      const [now, old] = await Promise.all([
        (await hre.ethers.getContractAt(FEED_ABI, dep.address)).latestAnswer(),
        (await hre.ethers.getContractAt(FEED_ABI, a.replaces)).latestAnswer(),
      ]);
      const dev = (Number(now) / Number(old) - 1) * 1e4;
      console.log(
        `${a.name.padEnd(12)} USDOracleAdapter ${dep.address} answer ${bn8(
          now
        )} vs live ${bn8(old)} (${dev >= 0 ? "+" : ""}${dev.toFixed(1)} bps)`
      );
    }

    const hollar = pools.length
      ? await hre.deployments.deploy(hollarDeploymentName, {
          from: deployer,
          contract: "ManagedOracle",
          args: ["HOLLAR/USD", 1, owner, HOLLAR_USD],
          log: true,
        })
      : undefined;
    for (const p of pools) {
      const xToUSD = p.xToUSD.startsWith("0x")
        ? p.xToUSD
        : (await hre.deployments.get(gatedDeploymentName(p.xToUSD))).address;
      const price = await hre.deployments.deploy(
        poolPriceDeploymentName(p.name),
        {
          from: deployer,
          contract: "USDRoundAdapter",
          args: [p.shareInHollar, hollar!.address, p.description],
          log: true,
        }
      );
      const check = await hre.deployments.deploy(
        poolCheckDeploymentName(p.name),
        {
          from: deployer,
          contract: "USDRoundAdapter",
          args: [p.shareInX, xToUSD, p.description],
          log: true,
        }
      );
      const dep = await hre.deployments.deploy(gatedDeploymentName(p.name), {
        from: deployer,
        contract: "GatedOracle",
        args: [
          p.description,
          1,
          owner,
          price.address,
          check.address,
          p.maxDiffBps,
          thresholdAdmin,
        ],
        log: true,
      });
      const oracle = await hre.ethers.getContractAt("GatedOracle", dep.address);
      const [answer, [ok, checkPrice], old] = await Promise.all([
        oracle.latestAnswer(),
        oracle.checkPrice(),
        (await hre.ethers.getContractAt(FEED_ABI, p.replaces)).latestAnswer(),
      ]);
      const dev = ok ? (Number(answer) / Number(checkPrice) - 1) * 1e4 : NaN;
      const step = (Number(answer) / Number(old) - 1) * 1e4;
      console.log(
        `${p.name.padEnd(15)} GatedOracle ${dep.address} answer ${bn8(
          answer
        )} check ${ok ? bn8(checkPrice) : "UNAVAILABLE"} ${
          ok ? `${dev >= 0 ? "+" : ""}${dev.toFixed(0)} bps` : ""
        } band ${p.maxDiffBps} | live source ${bn8(old)} (${
          step >= 0 ? "+" : ""
        }${step.toFixed(0)} bps)`
      );
    }
  });
