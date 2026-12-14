// Read-only verification of a Juicer deployment. Sends NO transactions —
// every check is a chain read. Output is a PASS/FAIL table grouped by concern;
// exits non-zero if anything fails.
//
// Run this AFTER the governance wiring referenda have enacted and BEFORE
// announcing the deployment or pointing the UI at it.
//
// Why it matters: `dispatcher.dispatchAsAaveManager` reports EVM reverts as
// `ExecutedFailed` EVENTS rather than failing the extrinsic, so a wiring batch
// can appear to succeed on-chain with individual calls silently reverted. The
// only reliable confirmation is reading the resulting state back — which is
// exactly what this does. (HDCL post-mortem #1: a missed admin transfer bricked
// ref 322 and needed refs 323/324 to recover.)
//
// Usage:
//   WS_URL=wss://hdx.tarn.hydration.cloud RPC_URL=https://hdx.tarn.hydration.cloud \
//   JUICER_SYNTH=0x… JUICER_SUBLOOP=0x… JUICER_HARVESTER=0x… \
//   JUICER_VAULTS=0xETH,0xTBTC \
//   JUICER_FEE_CONTROLLER=0x... JUICER_FEE_RECIPIENT=0x... \
//   JUICER_DISCOUNT_CONTROLLER=0x... JUICER_DISCOUNT_COMMITTEE=0x... \
//   JUICER_SLIPPAGE_PPM=<approved-ppm> \
//   JUICER_COMPOUND_LOGIC_CODEHASH=<keccak256 of the reviewed CompoundLogic runtime> \
//   JUICER_ROUNDING_RESERVES='<per-vault policy JSON; see looper/README.md>' \
//   npx ts-node --transpile-only --compiler-options '{"module":"commonjs"}' \
//     scripts/juicer/verify-readiness.ts
//
// Optional: JUICER_SWAPPER, JUICER_GUARDIAN, JUICER_LOOPER,
//           JUICER_SYNTH_ASSET_ID, JUICER_WITHDRAWAL_DELAY (seconds; default 604800, 7 days), POOL,
// The launch mix is the default (NEXT in next-governance.ts), so a deployment after the launch
// proposal passes as is; before it, override with the registration values (fee 500, rates 0):
//           JUICER_PRIME_POOL_FEE_PPM (default 100), JUICER_PROTOCOL_FEE_BPS (default 6900),
//           JUICER_DISCOUNT_BPS (Main, default 4000), JUICER_LOOP_DISCOUNT_BPS (default 9000),
//           JUICER_ADMISSION_MAX_DEFICIT_BPS (default 250), JUICER_REBALANCE_BAND (default 7500,7800,9000),
//           JUICER_EXIT_HEADROOM (off, on or on,<gap bps>; default on,200).
// Next version (each adds its checks only when set): JUICER_KEEPERS (comma list),
//           JUICER_HARVEST_THRESHOLD (WAD), JUICER_INTENT_TTL (seconds),
//           JUICER_INTENT_DRIFT_BPS, JUICER_RESERVE_HOLLAR (per vault),
//           JUICER_LOOP_DISCOUNT_CAP (HOLLAR, the approved cap; otherwise any nonzero cap).
//           with JUICER_LOOP_DISCOUNT_BPS=0 and no cap, SubLoop must not be discounted.

import { ApiPromise, WsProvider } from "@polkadot/api";
import { ethers } from "ethers";
import { parseRoundingPolicies } from "../../juicer-vault/looper/src/rounding-policy";
import { nativeAccount, nativeRoundingPolicy } from "./rounding-native";
import { NEXT, LAUNCH, readNextState, nextChecks, parseBand, envNumber, parseExitHeadroom } from "./next-governance";

const WS = process.env.WS_URL || "wss://hdx.tarn.hydration.cloud";
const RPC = process.env.RPC_URL || "https://hdx.tarn.hydration.cloud";

const SYNTH = req("JUICER_SYNTH");
const SUBLOOP = req("JUICER_SUBLOOP");
const HARVESTER = req("JUICER_HARVESTER");
const EXECUTION = req("JUICER_EXECUTION_CONTROLLER");
const EXECUTION_POLICY = JSON.parse(req("JUICER_EXECUTION_POLICY"));
const VAULTS = req("JUICER_VAULTS").split(",").map((v) => v.trim()).filter(Boolean);
// vaults an earlier referendum opened: in the system-wide sets (harvester, loop shares, discount), not checked against this plan
const LIVE_VAULTS = (process.env.JUICER_LIVE_VAULTS || "").split(",").map((v) => v.trim()).filter(Boolean);
const ALL_VAULTS = [...VAULTS, ...LIVE_VAULTS];
const SWAPPER = process.env.JUICER_SWAPPER;
const GUARDIAN = process.env.JUICER_GUARDIAN;
const LOOPER = process.env.JUICER_LOOPER;
const FEES = req("JUICER_FEE_CONTROLLER");
const FEE_RECIPIENT = req("JUICER_FEE_RECIPIENT");
const DISCOUNT = req("JUICER_DISCOUNT_CONTROLLER");
const COMMITTEE = req("JUICER_DISCOUNT_COMMITTEE");
const DISCOUNT_BPS = envNumber("JUICER_DISCOUNT_BPS", NEXT.revenue.mainDiscountBps);
const SLIPPAGE_PPM = Number(req("JUICER_SLIPPAGE_PPM"));
const WITHDRAWAL_DELAY = Number(process.env.JUICER_WITHDRAWAL_DELAY ?? "604800");
const SYNTH_ASSET_ID = Number(process.env.JUICER_SYNTH_ASSET_ID || 5550);
const POOL = process.env.POOL || "0x1b02E051683b5cfaC5929C25E84adb26ECf87B38";
const GOV = "0xaa7e0000000000000000000000000000000aa7e0";
const ROUNDING = parseRoundingPolicies(req("JUICER_ROUNDING_RESERVES"), VAULTS);
const KEEPERS = (process.env.JUICER_KEEPERS || "").split(",").map((k) => k.trim()).filter(Boolean);
const NEXT_EXPECTED = {
  ...(KEEPERS.length ? { keepers: KEEPERS } : {}),
  ...(process.env.JUICER_HARVEST_THRESHOLD ? { harvestThreshold: process.env.JUICER_HARVEST_THRESHOLD } : {}),
  ...(process.env.JUICER_INTENT_TTL ? { intentTtl: Number(process.env.JUICER_INTENT_TTL) } : {}),
  ...(process.env.JUICER_INTENT_DRIFT_BPS ? { intentDriftBps: Number(process.env.JUICER_INTENT_DRIFT_BPS) } : {}),
  ...(process.env.JUICER_RESERVE_HOLLAR ? { reserve: ethers.utils.parseUnits(process.env.JUICER_RESERVE_HOLLAR, 18) } : {}),
  band: process.env.JUICER_REBALANCE_BAND ? parseBand(process.env.JUICER_REBALANCE_BAND) : NEXT.band,
  admissionMaxDeficitBps: envNumber("JUICER_ADMISSION_MAX_DEFICIT_BPS", NEXT.admissionMaxDeficitBps),
  exitHeadroom: process.env.JUICER_EXIT_HEADROOM !== undefined ? parseExitHeadroom(process.env.JUICER_EXIT_HEADROOM) : NEXT.exitHeadroom,
};
const LOOP_CAP = process.env.JUICER_LOOP_DISCOUNT_CAP ? ethers.utils.parseUnits(process.env.JUICER_LOOP_DISCOUNT_CAP, 18) : undefined;
const LOOP_BPS = envNumber("JUICER_LOOP_DISCOUNT_BPS", NEXT.revenue.loopDiscountBps);
// the vault implementation binds a separately deployed helper; its code is always pinned
const HELPER_HASH = process.env.JUICER_COMPOUND_LOGIC_CODEHASH;
if (HELPER_HASH !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(HELPER_HASH)) {
  throw new Error("JUICER_COMPOUND_LOGIC_CODEHASH is not a 32-byte hash");
}
const POOL_FEE_PPM: number | undefined = envNumber("JUICER_PRIME_POOL_FEE_PPM", NEXT.primePoolFeePpm);
const PROTOCOL_FEE_BPS = envNumber("JUICER_PROTOCOL_FEE_BPS", NEXT.revenue.protocolFeeBps);

for (const address of [SYNTH, SUBLOOP, HARVESTER, EXECUTION, FEES, FEE_RECIPIENT, DISCOUNT, COMMITTEE, POOL, ...VAULTS]) {
  if (!ethers.utils.isAddress(address) || eq(address, ethers.constants.AddressZero)) {
    throw new Error(`invalid or zero deployment address: ${address}`);
  }
}
if (VAULTS.length === 0 || new Set(ALL_VAULTS.map(v => v.toLowerCase())).size !== ALL_VAULTS.length) {
  throw new Error("JUICER_VAULTS must contain a nonempty list, unique and apart from JUICER_LIVE_VAULTS");
}
if (!Number.isInteger(DISCOUNT_BPS) || DISCOUNT_BPS < 0 || DISCOUNT_BPS > 10000
    || !Number.isInteger(LOOP_BPS) || LOOP_BPS < 0 || LOOP_BPS > 10000 || (LOOP_CAP && LOOP_CAP.lte(0))
    || (POOL_FEE_PPM !== undefined && (!Number.isInteger(POOL_FEE_PPM) || POOL_FEE_PPM < 0 || POOL_FEE_PPM >= 1000000))
    || !Number.isInteger(PROTOCOL_FEE_BPS) || PROTOCOL_FEE_BPS < 0 || PROTOCOL_FEE_BPS > 10000
    || !Number.isInteger(SLIPPAGE_PPM) || SLIPPAGE_PPM < 0 || SLIPPAGE_PPM >= 1000000) {
  throw new Error("invalid explicitly approved discount, slippage or pool fee rate");
}
if (!Number.isInteger(WITHDRAWAL_DELAY) || WITHDRAWAL_DELAY < 0 || WITHDRAWAL_DELAY > 0xffffffff) {
  throw new Error("invalid withdrawal delay; expected uint32 seconds");
}

// The route the loop is pinned to. DcaDispatch bakes router.sell (67/0) and the
// intent pallet's submit_intent and remove_intent (98/0, 98/1) into bytecode, so a
// runtime that renumbers them breaks every entry and unwind and can only be fixed
// by a UUPS upgrade — worth asserting explicitly.
const EXPECT = {
  hollarId: Number(process.env.JUICER_HOLLAR_ID || 222),
  primeId: Number(process.env.JUICER_PRIME_ID || 43),
  aPrimeId: Number(process.env.JUICER_APRIME_ID || 1043),
  poolId: Number(process.env.JUICER_PRIME_POOL_ID || 143),
  routerPallet: 67,
  intentPallet: 98,
  synthLt: 9800,
  synthLtv: 100,
};

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env ${name}`);
  return v;
}

type Result = { group: string; name: string; ok: boolean; detail: string };
const results: Result[] = [];
function add(group: string, name: string, ok: boolean, detail = "") {
  results.push({ group, name, ok, detail });
}
function eq(a?: string, b?: string): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

/// Safe chain read. A verification gate must NEVER abort on the first reverting
/// call — a missing function (wrong contract version) or an unlisted reserve is
/// itself a finding, and the operator needs the whole table to act on. Returns
/// `undefined` on revert so the caller records a FAIL and carries on.
// `any` rather than a generic: these are untyped ethers v5 `Contract` reads, so a
// generic just infers `unknown` and every caller has to cast.
async function sread(fn: () => Promise<any>): Promise<any | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

/// Run a whole section in isolation so one broken subsystem cannot hide the rest.
async function section(group: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e: any) {
    add(group, "section completed", false, `aborted: ${(e.reason || e.message || String(e)).slice(0, 120)}`);
  }
}

const ROLE = (n: string) => ethers.utils.id(n);
const ACCESS_ABI = ["function hasRole(bytes32,address) view returns (bool)"];

async function main() {
  const provider = new ethers.providers.JsonRpcProvider(RPC);

  console.log("Verifying Juicer readiness");
  console.log(`  WS   : ${WS}`);
  console.log(`  RPC  : ${RPC}`);
  console.log(`  synth: ${SYNTH}`);
  console.log(`  loop : ${SUBLOOP}`);
  console.log(`  harv : ${HARVESTER}`);
  console.log(`  vaults: ${VAULTS.join(", ")}\n`);

  const api = await ApiPromise.create({ provider: new WsProvider(WS), noInitWarn: true });

  await section("E. Execution budgets and quotes", async () => {
    const group = "E. Execution budgets and quotes";
    const controller = new ethers.Contract(EXECUTION, [
      ...ACCESS_ABI,
      "function maxQuoteAge() view returns (uint64)", "function maxQuoteBlocks() view returns (uint64)",
      "function lane(address,address,address) pure returns (bytes32)",
      "function limits(bytes32) view returns (bytes32 group,uint128 minimum,uint128 maximum)",
      "function budgets(bytes32) view returns (address token,uint128 capacity,uint128 refillPerSecond,uint128 credit,uint64 updatedAt)",
      "function pacing(bytes32) view returns (uint64 interval,uint64 nextAt,uint256 lastBlock)",
      "function maxShortfallBps(bytes32) view returns (uint16)",
      "function safetyLanes(bytes32) view returns (bool)",
      "function actions(address,bytes4) view returns (bool)",
    ], provider);
    const getters = ["executionController", "hollar", "prime", "primeAToken", "collateral", "mainDebt"]
      .map(name => `function ${name}() view returns (address)`);
    for (const target of [SUBLOOP, HARVESTER, ...VAULTS]) {
      const bound = await new ethers.Contract(target, getters, provider).executionController();
      add(group, `${target}: shared controller`, eq(bound, EXECUTION));
    }
    add(group, "governance administrator", await controller.hasRole(ethers.constants.HashZero, GOV));
    add(group, "approved quote age", String(await controller.maxQuoteAge()) === String(EXECUTION_POLICY.maxQuoteAge));
    add(group, "approved quote blocks", String(await controller.maxQuoteBlocks()) === String(EXECUTION_POLICY.maxQuoteBlocks));
    const source = new ethers.Contract(SUBLOOP, getters, provider);
    const hollar = await source.hollar(), prime = await source.prime();
    const aPrime = await source.primeAToken();
    const routes = [[SUBLOOP, hollar, aPrime], [SUBLOOP, aPrime, hollar]];
    const requiredActions = [[SUBLOOP, "pokeBorrow()"], [SUBLOOP, "pokeRepay()"], [HARVESTER, "harvest(uint256[])"]];
    for (const vault of VAULTS) {
      const v = new ethers.Contract(vault, getters, provider);
      const collateral = await v.collateral();
      add(group, `${vault}: deposit defers all deployment`, await new ethers.Contract(vault,
        ["function deferredDeployment() pure returns (bool)"], provider).deferredDeployment() === true);
      routes.push([vault, prime, collateral], [await v.mainDebt(), collateral, hollar]);
      requiredActions.push([vault, "rebalance()"]);
    }
    const harvestGroups = new Set<string>();
    for (const [consumer, input, output] of routes) {
      const lane = await controller.lane(consumer, input, output);
      const approved = EXECUTION_POLICY.limits.find((p: any) => eq(p.lane, lane));
      const limit = await controller.limits(lane);
      const budget = await controller.budgets(limit.group);
      const policy = EXECUTION_POLICY.budgets.find((p: any) => eq(p.group, limit.group));
      const pacing = await controller.pacing(limit.group);
      const safety = eq(consumer, SUBLOOP) && eq(input, aPrime) && eq(output, hollar);
      add(group, `${lane}: approved size`, !!approved && eq(approved.group, limit.group)
        && limit.minimum.gt(0) && limit.maximum.gte(limit.minimum)
        && limit.minimum.eq(approved.minimum) && limit.maximum.eq(approved.maximum));
      add(group, `${lane}: approved budget`, !!policy && eq(budget.token, input)
        && budget.capacity.gte(limit.maximum) && budget.capacity.eq(policy.capacity)
        && budget.refillPerSecond.eq(policy.refillPerSecond));
      add(group, `${lane}: approved total MM-oracle shortfall`, !!approved
        && Number.isInteger(approved.maxShortfallBps) && approved.maxShortfallBps >= 0
        && approved.maxShortfallBps < 10000
        && Number(await controller.maxShortfallBps(lane)) === approved.maxShortfallBps);
      add(group, `${lane}: approved minimum spacing`, !!policy
        && String(pacing.interval) === String(policy.minIntervalSeconds));
      add(group, `${lane}: safety only for source repayment`, !!approved && approved.safety === safety
        && await controller.safetyLanes(lane) === safety);
      if (eq(input, prime)) harvestGroups.add(limit.group.toLowerCase());
    }
    add(group, "harvests share the PRIME route budget", harvestGroups.size === 1);
    for (const [target, signature] of requiredActions) {
      add(group, `${target}: ${signature} quote entrypoint`, await controller.actions(target, ethers.utils.id(signature).slice(0, 10)));
    }
  });

  await section("O. Main debt settlement", async () => {
    for (const vault of VAULTS) {
      const v = new ethers.Contract(vault, ["function mainDebt() view returns (address)",
        "function compoundLogic() view returns (address)",
        "function yieldAccounting() view returns (address)",
        "function deficitStop() view returns (bool)"], provider);
      const address = await v.mainDebt();
      const buffer = new ethers.Contract(address, [
        "function vault() view returns (address)", "function hollar() view returns (address)",
        "function ownedCash() view returns (uint256)", "function sourceOutstanding() view returns (uint256)",
        "function ready() view returns (bool)", "function pendingSourceAccounting() view returns (bool)",
        "function yieldAccounting() view returns (address)",
      ], provider);
      add("O. Main debt settlement", `${vault}: bound ledger`, eq(await buffer.vault(), vault), address);
      const owned = await buffer.ownedCash();
      const token = new ethers.Contract(await buffer.hollar(), ["function balanceOf(address) view returns (uint256)"], provider);
      add("O. Main debt settlement", `${vault}: ledger backed`, (await token.balanceOf(address)).gte(owned));
      // a vault with the keepers' deficitStop has no ready(): backing is checked off-chain, allocation stays on it
      if (await sread(() => v.deficitStop()) === undefined) {
        add("O. Main debt settlement", `${vault}: active debt backed`, await buffer.ready(), `pending source=${await buffer.sourceOutstanding()}`);
      } else {
        add("O. Main debt settlement", `${vault}: source accounting settled`, (await sread(() => buffer.pendingSourceAccounting())) === false, `pending source=${await buffer.sourceOutstanding()}`);
      }
      const account = await nativeAccount(api, address);
      add("O. Main debt settlement", `${vault}: dust protected`,
        (await api.call.dusterApi.isWhitelisted(account) as any).isTrue, account);
      const rewards = await v.yieldAccounting();
      const rewardLedger = new ethers.Contract(rewards, ["function vault() view returns (address)"], provider);
      add("O. Main debt settlement", `${vault}: bound yield ownership`,
        eq(rewards, await buffer.yieldAccounting()) && eq(await rewardLedger.vault(), vault), rewards);
      const helper = await v.compoundLogic();
      for (const target of [address, rewards, helper]) {
        const code = await provider.getCode(target);
        const size = (code.length - 2) / 2;
        add("O. Main debt settlement", `${target}: deployed size`, size > 0 && size <= 24576, `${size} bytes`);
      }
      add("O. Main debt settlement", `${vault}: helper is the reviewed CompoundLogic`,
        !!HELPER_HASH && eq(ethers.utils.keccak256(await provider.getCode(helper)), HELPER_HASH),
        HELPER_HASH ? helper : "set JUICER_COMPOUND_LOGIC_CODEHASH");
    }
  });

  // the launch referendum's own parts: share assets, the loop's callback fees, the adapter's map
  await section("L. Launch wiring", async () => {
    const g = "L. Launch wiring";
    const location = (key: string) => ({ parents: 0, interior: { X1: [{ AccountKey20: { network: null, key } }] } });
    const loop = new ethers.Contract(SUBLOOP, ["function hollar() view returns (address)", "function prime() view returns (address)"], provider);
    const mapped: [string, number][] = [[await loop.prime(), 43], [await loop.hollar(), 222]];
    for (const vault of VAULTS) {
      const v = new ethers.Contract(vault, ["function mainDebt() view returns (address)", "function asset() view returns (address)"], provider);
      const id: any = await api.query.assetRegistry.locationAssets(location(vault));
      const detail: any = id.isSome ? ((await api.query.assetRegistry.assets(id.unwrap())) as any).unwrapOr(undefined) : undefined;
      add(g, `${vault}: share is a sufficient Erc20 asset`, !!detail && detail.assetType.toString() === "Erc20" && detail.isSufficient.isTrue,
        id.isSome ? `asset ${id.unwrap()}` : "unregistered");
      const rewards = await new ethers.Contract(await v.mainDebt(), ["function yieldAccounting() view returns (address)"], provider).yieldAccounting();
      const account = await nativeAccount(api, rewards);
      add(g, `${rewards}: yield ownership dust protected`, (await api.call.dusterApi.isWhitelisted(account) as any).isTrue, account);
      const asset = await v.asset();
      mapped.push([asset, Number(BigInt(asset) & 0xffffffffn)]);
    }
    const loopAccount = await nativeAccount(api, SUBLOOP);
    const currency = (await api.query.multiTransactionPayment.accountCurrencyMap(loopAccount) as any).unwrapOr(null)?.toNumber();
    add(g, "loop pays its ICE callbacks in WETH", currency === 20, `fee currency ${currency ?? "unset"}`);
    const weth = BigInt((await api.call.currenciesApi.account(20, loopAccount) as any).free.toString());
    // half the callback float the launch funds; juicer.ts and lark-ice-plan top it up below that
    add(g, "loop holds WETH for its callbacks", weth * 2n >= BigInt(LAUNCH.iceWeth.toString()), `${weth} wei`);
    if (SWAPPER) {
      const adapter = new ethers.Contract(SWAPPER, ["function owner() view returns (address)", "function assetId(address) view returns (uint32)"], provider);
      add(g, "adapter owned by governance", eq(await sread(() => adapter.owner()), GOV));
      for (const [address, id] of mapped) add(g, `adapter maps ${address} to asset ${id}`, Number(await sread(() => adapter.assetId(address))) === id);
    }
  });

  await section("R. Custody dust protection", async () => {
    for (const address of [SUBLOOP, HARVESTER, FEES, ...VAULTS, ...(SWAPPER ? [SWAPPER] : [])]) {
      const account = await nativeAccount(api, address);
      const protectedFromDust = (await api.call.dusterApi.isWhitelisted(account) as any).isTrue;
      add("R. Custody dust protection", address, protectedFromDust, account);
    }
  });

  // ===================================================================
  // A. Runtime — the pallet and call indices DcaDispatch pins into bytecode
  // ===================================================================
  const ver = await api.rpc.state.getRuntimeVersion();
  add("A. Runtime", "connected", true, `${ver.specName} v${ver.specVersion}`);

  // the retired pallet-DCA encoding has no caller in src, so its index is not checked
  const tx = api.tx as any;
  const callIndex = (pallet: string, call: string): string | undefined =>
    tx[pallet]?.[call] ? Array.from(tx[pallet][call].callIndex as Uint8Array).join("/") : undefined;
  for (const [pallet, call, pinned] of [
    ["router", "sell", `${EXPECT.routerPallet}/0`],
    ["intent", "submitIntent", `${EXPECT.intentPallet}/0`],
    ["intent", "removeIntent", `${EXPECT.intentPallet}/1`],
  ]) {
    const got = callIndex(pallet, call);
    add("A. Runtime", `${pallet}.${call} call index == ${pinned} (pinned in DcaDispatch)`, got === pinned, got ? `got ${got}` : "call not found");
  }
  const cleanup = callIndex("intent", "cleanupIntent");
  add("A. Runtime", "intent.cleanupIntent present (the keepers call it by name)", !!cleanup, cleanup ? `got ${cleanup}` : "call not found");

  // ===================================================================
  // B. Substrate — the synthetic must be an Erc20 asset pointing at the token
  // ===================================================================
  const synthAsset: any = await api.query.assetRegistry.assets(SYNTH_ASSET_ID);
  add(
    "B. Substrate registry",
    `assets(${SYNTH_ASSET_ID}) exists`,
    synthAsset.isSome,
    synthAsset.isSome ? JSON.stringify(synthAsset.toHuman()) : ""
  );
  if (synthAsset.isSome) {
    const h = synthAsset.toHuman() as any;
    add("B. Substrate registry", "synthetic assetType == Erc20", h?.assetType === "Erc20", `got ${h?.assetType}`);
    add("B. Substrate registry", "synthetic decimals == 18", String(h?.decimals) === "18", `got ${h?.decimals}`);
  }
  try {
    const loc: any = await api.query.assetRegistry.assetLocations(SYNTH_ASSET_ID);
    const key = JSON.stringify(loc.toHuman() ?? {}).toLowerCase();
    add(
      "B. Substrate registry",
      "synthetic location → deployed SyntheticToken",
      key.includes(SYNTH.toLowerCase().replace(/^0x/, "")) || key.includes(SYNTH.toLowerCase()),
      key.slice(0, 120)
    );
  } catch {
    add("B. Substrate registry", "synthetic location readable", false, "assetLocations query failed");
  }

  // ===================================================================
  // C. EVM bytecode present at every Juicer address
  // ===================================================================
  const contracts: Record<string, string> = {
    SyntheticToken: SYNTH,
    SubLoop: SUBLOOP,
    Harvester: HARVESTER,
    ExecutionController: EXECUTION,
    FeeController: FEES,
    DiscountController: DISCOUNT,
    Pool: POOL,
  };
  VAULTS.forEach((v, i) => (contracts[`CollateralVault[${i}]`] = v));
  if (SWAPPER) contracts.Swapper = SWAPPER;
  for (const [name, addr] of Object.entries(contracts)) {
    const code = await provider.getCode(addr);
    add("C. EVM bytecode", `${name} has code`, code !== "0x" && code.length > 2, `${addr} (${code.length} chars)`);
  }

  // ===================================================================
  // D. Synthetic reserve config — the vault reads LT LIVE off this
  // ===================================================================
  const pool = new ethers.Contract(
    POOL,
    [
      "function getReservesList() view returns (address[])",
      "function getConfiguration(address) view returns (uint256)",
      "function ADDRESSES_PROVIDER() view returns (address)",
    ],
    provider
  );
  await section("D. Synthetic reserve", async () => {
    const reserves = await sread(() => pool.getReservesList());
    add(
      "D. Synthetic reserve",
      "listed in Pool.getReservesList()",
      !!reserves && reserves.map((r: string) => r.toLowerCase()).includes(SYNTH.toLowerCase()),
      reserves ? `${reserves.length} reserves` : "getReservesList reverted"
    );

    const raw = await sread(() => pool.getConfiguration(SYNTH));
    if (!raw) {
      add("D. Synthetic reserve", "reserve configuration readable", false, "getConfiguration reverted");
      return;
    }
    const cfg = BigInt(raw.toString());
    const ltv = Number(cfg & 0xffffn);
    const lt = Number((cfg >> 16n) & 0xffffn);
    const bonus = Number((cfg >> 32n) & 0xffffn);
    const decimals = Number((cfg >> 48n) & 0xffn);
    const active = ((cfg >> 56n) & 1n) === 1n;
    const frozen = ((cfg >> 57n) & 1n) === 1n;
    const borrowing = ((cfg >> 58n) & 1n) === 1n;

    add("D. Synthetic reserve", `LT == ${EXPECT.synthLt} bps`, lt === EXPECT.synthLt, `got ${lt} — the vault divides by this LIVE`);
    add("D. Synthetic reserve", `LTV == ${EXPECT.synthLtv} bps (must be > 0)`, ltv === EXPECT.synthLtv, `got ${ltv}`);
    add("D. Synthetic reserve", "liquidation bonus > 1e4", bonus > 10000, `got ${bonus}`);
    add("D. Synthetic reserve", "decimals == 18", decimals === 18, `got ${decimals}`);
    add("D. Synthetic reserve", "active", active);
    add("D. Synthetic reserve", "not frozen", !frozen);
    add("D. Synthetic reserve", "borrowing DISABLED", !borrowing, "synth must grant no borrow power");

    const provAddr = await sread(() => pool.ADDRESSES_PROVIDER());
    const oracleAddr = provAddr
      ? await sread(() =>
          new ethers.Contract(provAddr, ["function getPriceOracle() view returns (address)"], provider).getPriceOracle()
        )
      : undefined;
    const price = oracleAddr
      ? await sread(() =>
          new ethers.Contract(oracleAddr, ["function getAssetPrice(address) view returns (uint256)"], provider)
            .getAssetPrice(SYNTH)
        )
      : undefined;
    add(
      "D. Synthetic reserve",
      "oracle prices synthetic at $1",
      !!price && price.toString() === "100000000",
      price ? `got ${price.toString()} (8dp)` : "oracle read reverted"
    );
  });

  // ===================================================================
  // E. Roles
  // ===================================================================
  const synthC = new ethers.Contract(SYNTH, ACCESS_ABI, provider);
  const loopC = new ethers.Contract(
    SUBLOOP,
    [
      ...ACCESS_ABI,
      "function harvester() view returns (address)",
      "function prime() view returns (address)",
      "function deployTranche() view returns (uint256)",
      "function unwindTranche() view returns (uint256)",
      "function hollarAssetId() view returns (uint32)",
      "function primeAssetId() view returns (uint32)",
      "function aPrimeAssetId() view returns (uint32)",
      "function primePoolId() view returns (uint32)",
      "function dcaSlippagePpm() view returns (uint32)",
      "function targetHf() view returns (uint256)",
      "function deployHfFloor() view returns (uint256)",
      "function deLeverTrigger() view returns (uint256)",
      "function healthFactor() view returns (uint256)",
      "function totalEquity() view returns (uint256)",
      "function principalEquity() view returns (uint256)",
      "function totalShares() view returns (uint256)",
      "function sharesOf(address) view returns (uint256)",
      "function negativeCarryBps() view returns (uint256)",
      "function paused() view returns (bool)",
      "function emergencyPaused() view returns (bool)",
    ],
    provider
  );

  await section("E. Roles", async () => {
    for (const v of VAULTS) {
      add("E. Roles", `synth MINTER_ROLE -> ${v}`, (await sread(() => synthC.hasRole(ROLE("MINTER_ROLE"), v))) === true);
      add("E. Roles", `subLoop VAULT_ROLE -> ${v}`, (await sread(() => loopC.hasRole(ROLE("VAULT_ROLE"), v))) === true);
    }
    add("E. Roles", "subLoop ADMIN_ROLE -> governance", (await sread(() => loopC.hasRole(ROLE("ADMIN_ROLE"), GOV))) === true);
    add("E. Roles", "subLoop UPGRADER_ROLE -> governance", (await sread(() => loopC.hasRole(ROLE("UPGRADER_ROLE"), GOV))) === true);
    if (GUARDIAN) {
      add(
        "E. Roles",
        "subLoop GUARDIAN_ROLE -> tech committee",
        (await sread(() => loopC.hasRole(ROLE("GUARDIAN_ROLE"), GUARDIAN))) === true,
        GUARDIAN
      );
    }
  });

  // ===================================================================
  // F. Contract wiring — the things that silently fail closed if missed
  // ===================================================================
  const harvC = new ethers.Contract(
    HARVESTER,
    [
      "function vaultCount() view returns (uint256)",
      "function vaults(uint256) view returns (address)",
      "function isRegistered(address) view returns (bool)",
      "function subLoop() view returns (address)",
      "function prime() view returns (address)",
      "function feeController() view returns (address)",
    ],
    provider
  );

  await section("F. Wiring", async () => {
    const wiredHarvester = await sread(() => loopC.harvester());
    add(
      "F. Wiring",
      "subLoop.harvester is set (only the configured Harvester can pull yield)",
      eq(wiredHarvester, HARVESTER),
      `got ${wiredHarvester ?? "read reverted"}, expected ${HARVESTER}`
    );

    const dt = await sread(() => loopC.deployTranche());
    const ut = await sread(() => loopC.unwindTranche());
    add("F. Wiring", "subLoop.deployTranche != 0 (0 = unbounded per-poke borrow)", !!dt && !dt.isZero(), dt?.toString() ?? "read reverted");
    add("F. Wiring", "subLoop.unwindTranche != 0", !!ut && !ut.isZero(), ut?.toString() ?? "read reverted");

    const route = {
      hollarId: Number((await sread(() => loopC.hollarAssetId())) ?? -1),
      primeId: Number((await sread(() => loopC.primeAssetId())) ?? -1),
      aPrimeId: Number((await sread(() => loopC.aPrimeAssetId())) ?? -1),
      poolId: Number((await sread(() => loopC.primePoolId())) ?? -1),
    };
    add(
      "F. Wiring",
      `route ids == ${EXPECT.hollarId}/${EXPECT.primeId}/${EXPECT.aPrimeId} via pool ${EXPECT.poolId}`,
      route.hollarId === EXPECT.hollarId &&
        route.primeId === EXPECT.primeId &&
        route.aPrimeId === EXPECT.aPrimeId &&
        route.poolId === EXPECT.poolId,
      JSON.stringify(route)
    );
    if (POOL_FEE_PPM !== undefined) {
      const pool: any = await sread(() => api.query.stableswap.pools(EXPECT.poolId));
      const fee = pool?.isSome ? pool.unwrap().fee.toNumber() : undefined;
      add("F. Wiring", `pool ${EXPECT.poolId} fee == ${POOL_FEE_PPM} ppm (approved)`, fee === POOL_FEE_PPM,
        fee === undefined ? "pool not found" : `got ${fee} ppm`);
    }

    const ppmRaw = await sread(() => loopC.dcaSlippagePpm());
    const ppm = Number(ppmRaw ?? 0);
    add("F. Wiring", "route slippage matches explicitly approved policy", ppmRaw !== undefined
      && Number.isInteger(SLIPPAGE_PPM) && SLIPPAGE_PPM >= 0 && SLIPPAGE_PPM < 1_000_000
      && ppm === SLIPPAGE_PPM, `got ${ppm}, approved ${SLIPPAGE_PPM} ppm`);

    add("F. Wiring", "harvester.subLoop == deployed SubLoop", eq(await sread(() => harvC.subLoop()), SUBLOOP));
    add("F. Wiring", "harvester yield asset matches source", eq(await sread(() => harvC.prime()), await sread(() => loopC.prime())));
    add("F. Wiring", "harvester fee controller", eq(await sread(() => harvC.feeController()), FEES));

    const vcRaw = await sread(() => harvC.vaultCount());
    if (vcRaw === undefined) {
      add("F. Wiring", "harvester exposes vaultCount()", false, "reverted — Harvester predates the dedup/removal upgrade");
    } else {
      const vaultCount = Number(vcRaw);
      add("F. Wiring", `harvester registry has ${ALL_VAULTS.length} vault(s)`, vaultCount === ALL_VAULTS.length, `got ${vaultCount}`);
    }
    for (const v of ALL_VAULTS) {
      const reg = await sread(() => harvC.isRegistered(v));
      add("F. Wiring", `harvester registered ${v}`, reg === true, reg === undefined ? "isRegistered() reverted" : "");
    }

    // The completeness check inside Harvester.harvest: every share-holding vault
    // must be registered or the whole shared harvest reverts.
    let registeredShares = ethers.BigNumber.from(0);
    let sharesOk = true;
    for (const v of ALL_VAULTS) {
      const s = await sread(() => loopC.sharesOf(v));
      if (s === undefined) sharesOk = false;
      else registeredShares = registeredShares.add(s);
    }
    const totalShares = await sread(() => loopC.totalShares());
    add(
      "F. Wiring",
      "registeredShares == subLoop.totalShares (Harvester.harvest requires this)",
      sharesOk && !!totalShares && registeredShares.eq(totalShares),
      `registered=${registeredShares.toString()} total=${totalShares?.toString() ?? "read reverted"}`
    );
  });

  // ===================================================================
  // G. Per-vault config + live state
  // ===================================================================
  const VAULT_ABI = [
    ...ACCESS_ABI,
    "function asset() view returns (address)",
    "function synthLtBps() view returns (uint256)",
    "function compoundSlippageBps() view returns (uint16)",
    "function swapper() view returns (address)",
    "function yieldSource() view returns (address)",
    "function synthetic() view returns (address)",
    "function tvlCap() view returns (uint256)",
    "function totalAssets() view returns (uint256)",
    "function totalSupply() view returns (uint256)",
    "function exchangeRate() view returns (uint256)",
    "function loopShares() view returns (uint256)",
    "function syntheticSupplied() view returns (uint256)",
    "function queueHead() view returns (uint256)",
    "function queueTail() view returns (uint256)",
    "function totalQueuedDebt() view returns (uint256)",
    "function withdrawalDelay() view returns (uint32)",
    "function roundingReserve() view returns (uint256)",
    "function paused() view returns (bool)",
    "function depositsPaused() view returns (bool)",
    "function symbol() view returns (string)",
  ];
  for (const v of VAULTS) {
    const c = new ethers.Contract(v, VAULT_ABI, provider);
    const sym = (await sread(() => c.symbol())) ?? v;
    const g = `G. Vault ${sym}`;

    await section(g, async () => {
      add(g, "yieldSource == deployed SubLoop", eq(await sread(() => c.yieldSource()), SUBLOOP));
      add(g, "synthetic == deployed SyntheticToken", eq(await sread(() => c.synthetic()), SYNTH));

      const ltRaw = await sread(() => c.synthLtBps());
      add(
        g,
        `synthLtBps() reads ${EXPECT.synthLt} live`,
        ltRaw !== undefined && Number(ltRaw) === EXPECT.synthLt,
        ltRaw === undefined
          ? "reverts — synthetic reserve not listed yet, every deposit will revert"
          : `got ${Number(ltRaw)}`
      );

      const csbRaw = await sread(() => c.compoundSlippageBps());
      const csb = Number(csbRaw ?? -1);
      // Zero is an oracle-or-better floor. The shared controller still bounds
      // every fill; a stricter legacy floor can make an approved lane unusable.
      const compoundLane = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(
        ["address", "address", "address"], [v, await loopC.prime(), await c.asset()]));
      const approvedCompound = EXECUTION_POLICY.limits.find((p: any) => eq(p.lane, compoundLane));
      add(g, "compound oracle floor permits approved lane limit", !!approvedCompound
        && Number.isInteger(csb) && csb >= approvedCompound.maxShortfallBps, `${csb} bps`);
      add(g, "compoundSlippageBps between 0 and 500", csb >= 0 && csb <= 500, `${csb} bps`);

      const sw = await sread(() => c.swapper());
      add(
        g,
        "swapper is not the governance placeholder",
        !!sw && !eq(sw, GOV) && sw !== ethers.constants.AddressZero,
        `got ${sw ?? "read reverted"}`
      );
      if (SWAPPER) add(g, "swapper == expected HydraAugustus", eq(sw, SWAPPER), `got ${sw ?? "read reverted"}`);

      add(g, "ADMIN_ROLE -> governance", (await sread(() => c.hasRole(ROLE("ADMIN_ROLE"), GOV))) === true);
      add(g, "UPGRADER_ROLE -> governance", (await sread(() => c.hasRole(ROLE("UPGRADER_ROLE"), GOV))) === true);
      if (GUARDIAN) {
        add(g, "GUARDIAN_ROLE -> tech committee", (await sread(() => c.hasRole(ROLE("GUARDIAN_ROLE"), GUARDIAN))) === true);
      }

      add(g, "not paused", (await sread(() => c.paused())) === false);
      const delay = await sread(() => c.withdrawalDelay());
      add(g, "withdrawal cooldown matches approved duration", delay !== undefined && Number(delay) === WITHDRAWAL_DELAY,
        `${delay ?? "read reverted"} seconds; expected ${WITHDRAWAL_DELAY}`);
      const roundingReserve = await sread(() => c.roundingReserve());
      await section(`${g} rounding`, async () => {
        const policy = ROUNDING.get(v.toLowerCase())!;
        const collateral = await c.asset();
        const native = await nativeRoundingPolicy(api, policy, collateral);
        add(g, "rounding reserve meets approved alert threshold", !!roundingReserve && roundingReserve.gte(policy.minimum.toString()),
          `reserve=${roundingReserve ?? "unreadable"}; minimum=${policy.minimum}; target=${policy.target}; ED=${native.ed}`);
        const token = new ethers.Contract(collateral, ["function balanceOf(address) view returns (uint256)"], provider);
        const raw = await token.balanceOf(v);
        add(g, "rounding reserve held in idle collateral", !!roundingReserve && raw.gte(roundingReserve), raw.toString());
        add(g, "vault protected from dust removal", native.protectedFromDust, native.account);
      });
      add(g, "deposits not paused", (await sread(() => c.depositsPaused())) === false);
      const cap = await sread(() => c.tvlCap());
      add(g, "tvlCap > 0", !!cap && cap.gt(0), cap?.toString() ?? "read reverted");

      const ta = await sread(() => c.totalAssets());
      const ts = await sread(() => c.totalSupply());
      const qh = await sread(() => c.queueHead());
      const qt = await sread(() => c.queueTail());
      if (ts && ts.gt(0)) {
        const rate = await sread(() => c.exchangeRate());
        add(
          g,
          "exchangeRate >= 1.0 (share price never below par)",
          !!rate && rate.gte(ethers.utils.parseUnits("1", 18)),
          rate?.toString() ?? "read reverted"
        );
      } else {
        add(g, "governance bootstrap completed", false, `unseeded or unreadable; totalAssets=${ta?.toString() ?? "?"}`);
      }
      add(
        g,
        "redemption queue not backed up",
        !!qh && !!qt && qt.sub(qh).lte(50),
        `head=${qh?.toString() ?? "?"} tail=${qt?.toString() ?? "?"}`
      );
    });
  }

  // ===================================================================
  // H. Loop health
  // ===================================================================
  await section("H. Loop health", async () => {
    add("H. Loop health", "subLoop not paused", (await sread(() => loopC.paused())) === false);
    add("H. Loop health", "source-wide emergency freeze inactive", (await sread(() => loopC.emergencyPaused())) === false);
    const hf = await sread(() => loopC.healthFactor());
    const target = await sread(() => loopC.targetHf());
    const floor = await sread(() => loopC.deployHfFloor());
    const trigger = await sread(() => loopC.deLeverTrigger());
    const wad = (x: any) => (x ? (Number(x.toString()) / 1e18).toFixed(4) : "read reverted");
    const ONE = ethers.utils.parseUnits("1", 18);

    add("H. Loop health", "targetHf > 1.0", !!target && target.gt(ONE), wad(target));
    add("H. Loop health", "deployHfFloor >= targetHf", !!floor && !!target && floor.gte(target), `floor=${wad(floor)} target=${wad(target)}`);
    add("H. Loop health", "deLeverTrigger > targetHf", !!trigger && !!target && trigger.gt(target), `trigger=${wad(trigger)}`);

    const equity = await sread(() => loopC.totalEquity());
    if (equity && equity.gt(0)) {
      // The loop's steady state IS `targetHf` — `pokeBorrow` ramps down to
      // `deployHfFloor` (== targetHf), so a healthy loop sits just above 1.05 and
      // is therefore always below `deLeverTrigger` (1.10). The trigger is a
      // ceiling on when deLever() may be *considered*; the operative condition in
      // `SubLoop.deLever` is `hf < targetHf`. Assert against that, not the trigger.
      add(
        "H. Loop health",
        "live HF >= targetHf (below it, deLever() is armed)",
        !!hf && !!target && hf.gte(target),
        `hf=${wad(hf)} target=${wad(target)} trigger=${wad(trigger)}`
      );
      add(
        "H. Loop health",
        "live HF above Aave's liquidation boundary with margin (>= 1.02)",
        !!hf && hf.gte(ethers.utils.parseUnits("1.02", 18)),
        `hf=${wad(hf)} — below 1.02 the unwind spiral's sell gate never opens`
      );
      const neg = Number((await sread(() => loopC.negativeCarryBps())) ?? -1);
      // entry costs run as negative carry until the carry repays them; deposits stay open under the cap
      add("H. Loop health", "negative carry under the deposit admission cap",
        neg >= 0 && neg < NEXT_EXPECTED.admissionMaxDeficitBps, `negativeCarryBps=${neg}, cap ${NEXT_EXPECTED.admissionMaxDeficitBps}`);
    } else {
      add(
        "H. Loop health",
        "positive loop equity after governance bootstrap",
        false,
        equity === undefined ? "totalEquity read reverted" : "zero equity is not production ready"
      );
    }
  });

  await section("J. Fees and discount", async () => {
    const fees = new ethers.Contract(FEES, [
      ...ACCESS_ABI,
      "function feeRecipient() view returns (address)",
      "function validateVault(address,address) view",
      "function protocolFeeBps(address) view returns (uint16)",
    ], provider);
    const discount = new ethers.Contract(DISCOUNT, [
      ...ACCESS_ABI,
      "function debtToken() view returns (address)",
      "function synthetic() view returns (address)",
      "function aSynthetic() view returns (address)",
      "function discountBps() view returns (uint16)",
      "function isRegistered(address) view returns (bool)",
      "function vaults() view returns (address[])",
      "function loop() view returns (address)",
      "function loopCap() view returns (uint256)",
      "function loopDiscountBps() view returns (uint16)",
    ], provider);
    const group = "J. Fees and discount";
    add(group, "fee owner is governance", (await sread(() => fees.hasRole(ethers.constants.HashZero, GOV))) === true);
    add(group, "treasury recipient", eq(await sread(() => fees.feeRecipient()), FEE_RECIPIENT));
    add(group, "discount enrollment owner is governance", (await sread(() => discount.hasRole(ethers.constants.HashZero, GOV))) === true);
    add(group, "committee has rate authority", (await sread(() => discount.hasRole(ROLE("RATE_ADMIN_ROLE"), COMMITTEE))) === true);
    add(group, "committee has no enrollment authority", (await sread(() => discount.hasRole(ethers.constants.HashZero, COMMITTEE))) === false);
    add(group, "committee has no fee authority", (await sread(() => fees.hasRole(ethers.constants.HashZero, COMMITTEE))) === false);
    add(group, "discount synthetic", eq(await sread(() => discount.synthetic()), SYNTH));
    // deployed before the listing against a predicted address: the listing has to have made exactly that aToken
    const listedAToken = await sread(async () => (await new ethers.Contract(POOL, [
      "function getReserveData(address) view returns ((uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128,uint128,uint128))",
    ], provider).getReserveData(SYNTH))[8]);
    add(group, "discount reads the synthetic's listed aToken", eq(await sread(() => discount.aSynthetic()), listedAToken), listedAToken ?? "unlisted");
    const rate = await sread(() => discount.discountBps());
    add(group, "explicitly approved discount rate", Number.isInteger(DISCOUNT_BPS) && DISCOUNT_BPS >= 0
      && DISCOUNT_BPS <= 10000 && rate !== undefined && Number(rate) === DISCOUNT_BPS);
    const participants = await sread(() => discount.vaults());
    add(group, "exact approved discount participant set", Array.isArray(participants)
      && participants.length === ALL_VAULTS.length && ALL_VAULTS.every(v => participants.some((p: string) => eq(p, v))));
    const loop = await sread(() => discount.loop());
    if (LOOP_CAP || LOOP_BPS > 0) {
      add(group, "SubLoop enrolled at its own rate", eq(loop, SUBLOOP));
      const cap = await sread(() => discount.loopCap());
      add(group, LOOP_CAP ? "approved loop discount cap" : "loop discount cap set",
        !!cap && (LOOP_CAP ? cap.eq(LOOP_CAP) : cap.gt(0)), cap ? ethers.utils.formatUnits(cap, 18) : "read failed");
      const loopRate = await sread(() => discount.loopDiscountBps());
      add(group, "explicitly approved loop discount rate", loopRate !== undefined && Number(loopRate) === LOOP_BPS, String(loopRate));
    } else {
      add(group, "SubLoop is not discounted", (await sread(() => discount.isRegistered(SUBLOOP))) === false
        && (loop === undefined || eq(loop, ethers.constants.AddressZero)));
    }
    const debtAddress = await discount.debtToken();
    const debt = new ethers.Contract(debtAddress, [
      "function getDiscountToken() view returns (address)",
      "function getDiscountRateStrategy() view returns (address)",
    ], provider);
    add(group, "HOLLAR discount token installed", eq(await sread(() => debt.getDiscountToken()), DISCOUNT));
    add(group, "HOLLAR discount strategy installed", eq(await sread(() => debt.getDiscountRateStrategy()), DISCOUNT));
    for (const vault of VAULTS) {
      const c = new ethers.Contract(vault, [
        "function feeController() view returns (address)",
        "function discountController() view returns (address)",
        "function hollarDebtToken() view returns (address)",
        "function isUnderfunded() view returns (bool)",
        "function deficitStop() view returns (bool)",
      ], provider);
      add(group, `${vault}: fee pointer`, eq(await sread(() => c.feeController()), FEES));
      const fee = await sread(() => fees.protocolFeeBps(vault));
      add(group, `${vault}: approved protocol fee`, fee !== undefined && Number(fee) === PROTOCOL_FEE_BPS, `${fee} bps, approved ${PROTOCOL_FEE_BPS}`);
      add(group, `${vault}: binding validates`, (await sread(async () => { await fees.validateVault(vault, HARVESTER); return true; })) === true);
      add(group, `${vault}: discount pointer`, eq(await sread(() => c.discountController()), DISCOUNT));
      add(group, `${vault}: same HOLLAR debt token`, eq(await sread(() => c.hollarDebtToken()), debtAddress));
      const stop = await sread(() => c.deficitStop());
      if (stop === undefined) add(group, `${vault}: not underfunded`, (await sread(() => c.isUnderfunded())) === false);
      else add(group, `${vault}: no keeper deficit stop`, stop === false);
    }
  });

  if (Object.keys(NEXT_EXPECTED).length) {
    const group = "N. Next version: keepers, threshold, ICE, bands, admission, headroom exits, reserve";
    await section(group, async () => {
      const state = await readNextState(provider, { subLoop: SUBLOOP, vaults: VAULTS, controller: EXECUTION, keepers: KEEPERS });
      for (const check of nextChecks(state, NEXT_EXPECTED)) add(group, check.name, check.ok, check.detail);
    });
  }

  // ===================================================================
  // I. Keeper
  // ===================================================================
  if (LOOPER) {
    await section("I. Keeper", async () => {
      const bal = await sread(() => provider.getBalance(LOOPER));
      add("I. Keeper", "looper has gas", !!bal && bal.gt(ethers.utils.parseUnits("0.1", 18)), bal ? ethers.utils.formatUnits(bal, 18) : "read failed");
      add("I. Keeper", "looper is no admin (only quoted pokes need a role)", (await sread(() => loopC.hasRole(ROLE("ADMIN_ROLE"), LOOPER))) === false);
    });
  }

  await api.disconnect();
  // ===================================================================
  // Print
  // ===================================================================
  console.log("");
  let lastGroup = "";
  for (const r of results) {
    if (r.group !== lastGroup) {
      console.log(`\n${"=".repeat(72)}\n  ${r.group}\n${"=".repeat(72)}`);
      lastGroup = r.group;
    }
    console.log(`  ${r.ok ? "✓ PASS" : "✗ FAIL"}  ${r.name}${r.detail ? "\n          " + r.detail : ""}`);
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n${"=".repeat(72)}`);
  console.log(`  ${passed}/${results.length} checks passed${failed ? `, ${failed} FAILED` : ""}`);
  console.log("=".repeat(72));
  if (failed > 0) {
    console.log("\nFailing checks:");
    for (const r of results.filter((r) => !r.ok)) {
      console.log(`  - [${r.group}] ${r.name}: ${r.detail}`);
    }
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(`\nVERIFY SCRIPT FAILED: ${e.message}`);
  process.exit(2);
});
