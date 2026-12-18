#!/usr/bin/env bash
# the one proposal for harvests in HOLLAR: the loop and both vaults upgraded first, then the new Harvester wired in
# (loop, fee bindings, vault registry, controller), its HOLLAR → collateral lanes, and the old Harvester retired
#   scripts/juicer/harvest-hollar-proposal.sh <deploy manifest> <out dir>
# the deploy manifest is harvest-hollar-deploy.mjs's. env: RPC (default the mainnet archive), WS (default from RPC),
#   JUICER_ARTIFACT_DIR (the deploy's production build, default juicer-vault/out-production)
# writes plan.json, proposal.hex, proposal.log, whitelist.json, whitelist.log, decoded.txt
set -euo pipefail
DEPLOY=$(realpath "${1:?usage: harvest-hollar-proposal.sh <deploy manifest> <out dir>}")
OUT=$(realpath -m "${2:?usage: harvest-hollar-proposal.sh <deploy manifest> <out dir>}")
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
RPC=${RPC:-https://hdx.tarn.hydration.cloud}
WS=${WS:-$(echo "$RPC" | sed 's/^http/ws/')}
ART=$(realpath "${JUICER_ARTIFACT_DIR:-$ROOT/juicer-vault/out-production}")
MANIFEST=$ROOT/juicer-vault/launch/jbtc/manifest.json
get() { node -e 'const m=require(process.argv[1]),x=m.deployments[process.argv[2]];if(!x)throw Error(`no ${process.argv[2]} in the deploy manifest`);process.stdout.write(x.address)' "$DEPLOY" "$1"; }
IMPL=$(get vaultImpl) LOGIC=$(get compoundLogic) LOOP=$(get subLoopImpl) HARVESTER=$(get harvester)
OLD=$(node -e 'process.stdout.write(require(process.argv[1]).addresses.harvester)' "$MANIFEST")
mkdir -p "$OUT"
cd "$ROOT"
# only these steps propose; the rest of the launch is read and must already hold on chain
JUICER_MANIFEST=$MANIFEST JUICER_STEPS=upgrade,custody,wire,execution,retire JUICER_HARVESTER=$HARVESTER JUICER_RETIRE_HARVESTER=$OLD \
  JUICER_UPGRADE_IMPL=$IMPL JUICER_UPGRADE_COMPOUND_LOGIC=$LOGIC JUICER_UPGRADE_SUBLOOP_IMPL=$LOOP \
  JUICER_UPGRADE_ARTIFACT=$ART/CollateralVault.sol/CollateralVault.json JUICER_PLAN_OUT=$OUT/plan.json \
  JUICER_UPGRADE_SUBLOOP_ARTIFACT=$ART/SubLoop.sol/SubLoop.json JUICER_UPGRADE_COMPOUND_LOGIC_ARTIFACT=$ART/CompoundLogic.sol/CompoundLogic.json \
  RPC=$RPC MARKET_NAME=Hydration HARDHAT_NETWORK=hydration npx hardhat juicer > "$OUT/proposal.log" 2>&1
node -e 'const p=require(process.argv[1]);if(!p.proposal)throw Error("nothing to propose");process.stdout.write(p.proposal.hex+"\n")' "$OUT/plan.json" > "$OUT/proposal.hex"
WS=$WS node scripts/juicer/whitelist-proposal.mjs "$OUT/plan.json" "$OUT/whitelist.json" > "$OUT/whitelist.log" 2>&1
JUICER_WHITELIST=$OUT/whitelist.json JUICER_MANIFEST=$MANIFEST JUICER_ARTIFACT_DIR=$ART \
  JUICER_UPGRADE_IMPL=$IMPL JUICER_UPGRADE_SUBLOOP_IMPL=$LOOP JUICER_UPGRADE_COMPOUND_LOGIC=$LOGIC \
  RPC=$RPC HARDHAT_NETWORK=hydration npx hardhat run scripts/juicer/decode-whitelist.ts 2>/dev/null > "$OUT/decoded.txt"
grep -E '^=====|^\[(upgrade|custody|wire|execution|retire)\]' "$OUT/proposal.log" | cut -c1-200
sed -n '1,4p' "$OUT/whitelist.log" | cut -c1-200
