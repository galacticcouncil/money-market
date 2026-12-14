// @ts-nocheck
// the whitelist submission from whitelist-proposal.mjs, decoded as the proposal tasks print calls:
//   JUICER_WHITELIST=<whitelist.json> JUICER_MANIFEST=<launch manifest> JUICER_ARTIFACT_DIR=<out-production> RPC=<hydration> \
//   HARDHAT_NETWORK=hydration npx hardhat run scripts/juicer/decode-whitelist.ts
import hre from "hardhat";
import { readFileSync } from "fs";
import { join } from "path";
import { ethers } from "ethers";
import { decodeAddress } from "@polkadot/util-crypto";
import { getApi } from "../../helpers/hydration-proposal.js";
import ProposalDecoder from "../../helpers/proposal-decoder";

// the juicer contracts are no hardhat-deploy artifacts: their ABIs come from the reviewed build, their names from the manifest
const JUICER = ["SubLoop", "SubLoopLogic", "CollateralVault", "CompoundLogic", "Harvester", "JuicerFeeController", "ExecutionController",
  "JuicerDiscount", "SyntheticToken", "JuicerMainDebt", "JuicerYieldAccounting", "IERC20"];
function teach(decoder, manifest, out) {
  for (const name of JUICER) decoder.interfaces[`juicer:${name}`] = new ethers.utils.Interface(JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), "utf8")).abi);
  if (process.env.JUICER_ADAPTER_ARTIFACT) decoder.interfaces["juicer:HydraAugustus"] = new ethers.utils.Interface(JSON.parse(readFileSync(process.env.JUICER_ADAPTER_ARTIFACT, "utf8")).abi);
  const a = manifest.addresses, names = { [a.subLoop]: "Juicer SubLoop", [a.harvester]: "Juicer Harvester", [a.fees]: "JuicerFeeController",
    [a.controller]: "ExecutionController", [a.discount]: "JuicerDiscount", [a.synth]: "jsHOLLAR synthetic", [a.adapter]: "HydraAugustus adapter",
    [manifest.governance]: "governance (AaveManager)", [manifest.committee]: "TC emergency admin" };
  for (const v of manifest.vaults) Object.assign(names, { [v.address]: `${v.symbol} vault`, [v.mainDebt]: `${v.symbol} Main ledger`, [v.yieldAccounting]: `${v.symbol} yield accounting` });
  if (process.env.JUICER_UPGRADE_IMPL) names[process.env.JUICER_UPGRADE_IMPL] = "CollateralVault implementation";
  if (process.env.JUICER_UPGRADE_SUBLOOP_IMPL) names[process.env.JUICER_UPGRADE_SUBLOOP_IMPL] = "SubLoop implementation";
  if (process.env.JUICER_UPGRADE_COMPOUND_LOGIC) names[process.env.JUICER_UPGRADE_COMPOUND_LOGIC] = "CompoundLogic";
  for (const [address, name] of Object.entries(names)) if (address) decoder.addressNames[address.toLowerCase()] = name;
  // an evm address's substrate account: "ETH\0" + the address + 8 zero bytes
  const named = decoder.resolveSubstrate.bind(decoder);
  decoder.resolveSubstrate = (value) => {
    const pallet = named(value);
    if (pallet) return pallet;
    try {
      const raw = decodeAddress(value);
      if (raw.length === 32 && Buffer.from(raw.slice(0, 4)).toString("latin1") === "ETH\0") return decoder.resolveAddress(`0x${Buffer.from(raw.slice(4, 24)).toString("hex")}`) ?? `0x${Buffer.from(raw.slice(4, 24)).toString("hex")}`;
    } catch {}
    return null;
  };
}

async function main() {
  const w = JSON.parse(readFileSync(process.env.JUICER_WHITELIST, "utf8"));
  const api = await getApi();
  const decoder = new ProposalDecoder(hre);
  await decoder.init();
  teach(decoder, JSON.parse(readFileSync(process.env.JUICER_MANIFEST, "utf8")), process.env.JUICER_ARTIFACT_DIR);
  const roles = Object.fromEntries(["MINTER_ROLE", "GUARDIAN_ROLE", "DEPOSIT_GUARDIAN_ROLE", "KEEPER_ROLE", "PAUSER_ROLE"].map((r) => [ethers.utils.id(r), r]));
  const print = console.log;
  const show = (title: string, hex: string) => {
    const call = api.createType("Call", hex);
    print(`\n===== ${title} (${call.encodedLength} bytes, hash ${call.hash.toHex()}) =====`);
    print(hex.length > 400 ? `${hex.slice(0, 200)}… (full hex in whitelist.json)` : hex);
    console.log = (line, ...rest) => print(typeof line === "string" ? line.replace(/0x[0-9a-f]{64}/g, (h) => (roles[h] ? `${h} (${roles[h]})` : h)) : line, ...rest);
    try { decoder.printTree(decoder.transformCall(call.toHuman())); } finally { console.log = print; }
  };
  show(`1. technical committee motion, ${w.motion.threshold} of ${w.motion.members}`, w.motion.call);
  show(`2. preimage to note: whitelist.dispatchWhitelistedCallWithPreimage(the whitelisted call ${w.inner.hash})`, w.referendum.preimage.hex);
  show(`3. referenda.submit on ${w.referendum.track.name}`, w.referendum.submit);
  console.log(`\n===== 4. referenda.placeDecisionDeposit(<referendum index>): ${Number(BigInt(w.referendum.track.decisionDeposit) / 10n ** 12n).toLocaleString("en-US")} HDX =====`);
  await api.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
