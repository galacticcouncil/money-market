#!/usr/bin/env bash
# the one proposal: the loop and both vault upgrades, the live vaults' bands, the jETH loop cover, the jBTC launch
#   scripts/juicer/combined-proposal.sh <impl> <out dir>
# env: RPC (default the mainnet archive), WS (default from RPC), JUICER_ARTIFACT_DIR (the impl's production build,
#   default juicer-vault/out-production), JUICER_ADAPTER_ARTIFACT (HydraAugustus.json, for the decode),
#   JUICER_UPGRADE_SUBLOOP_IMPL (a new SubLoop implementation, upgraded first), JUICER_UPGRADE_COMPOUND_LOGIC (the
#   impl's CompoundLogic when it is a new one); both are checked against the same build
# writes plan.json, proposal.hex, proposal.log, whitelist.json, whitelist.log, decoded.txt
set -euo pipefail
IMPL=${1:?usage: combined-proposal.sh <impl> <out dir>}
OUT=$(realpath -m "${2:?usage: combined-proposal.sh <impl> <out dir>}")
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
RPC=${RPC:-https://hdx.tarn.hydration.cloud}
WS=${WS:-$(echo "$RPC" | sed 's/^http/ws/')}
ART=$(realpath "${JUICER_ARTIFACT_DIR:-$ROOT/juicer-vault/out-production}")
ADAPTER=${JUICER_ADAPTER_ARTIFACT:?set JUICER_ADAPTER_ARTIFACT to the HydraAugustus artifact}
MANIFEST=$ROOT/juicer-vault/launch/jbtc/manifest.json
# the launch-only call the TC whitelisted on 2 Dec; the motion removes it
STALE=0x527bc62ebfa11330a412b1577e3be0925dcaa7b55d9b8ebe0726f9a80833e0c9
mkdir -p "$OUT"
cd "$ROOT"
JUICER_MANIFEST=$MANIFEST JUICER_PROPOSE_VAULTS=TBTC JUICER_UPGRADE_IMPL=$IMPL JUICER_COVER=on \
  JUICER_UPGRADE_ARTIFACT=$ART/CollateralVault.sol/CollateralVault.json JUICER_PLAN_OUT=$OUT/plan.json \
  JUICER_UPGRADE_SUBLOOP_ARTIFACT=$ART/SubLoop.sol/SubLoop.json JUICER_UPGRADE_COMPOUND_LOGIC_ARTIFACT=$ART/CompoundLogic.sol/CompoundLogic.json \
  RPC=$RPC MARKET_NAME=Hydration HARDHAT_NETWORK=hydration npx hardhat juicer > "$OUT/proposal.log" 2>&1
node -e 'const p=require(process.argv[1]);if(!p.proposal)throw Error("nothing to propose");process.stdout.write(p.proposal.hex+"\n")' "$OUT/plan.json" > "$OUT/proposal.hex"
JUICER_WHITELIST_REMOVE=$STALE WS=$WS node scripts/juicer/whitelist-proposal.mjs "$OUT/plan.json" "$OUT/whitelist.json" > "$OUT/whitelist.log" 2>&1
JUICER_WHITELIST=$OUT/whitelist.json JUICER_MANIFEST=$MANIFEST JUICER_ARTIFACT_DIR=$ART JUICER_ADAPTER_ARTIFACT=$ADAPTER \
  JUICER_UPGRADE_IMPL=$IMPL RPC=$RPC HARDHAT_NETWORK=hydration npx hardhat run scripts/juicer/decode-whitelist.ts 2>/dev/null > "$OUT/decoded.txt"
grep -E '^=====|^\[(upgrade|bands|cover)\]|^  cover' "$OUT/proposal.log" | cut -c1-200
sed -n '1,4p' "$OUT/whitelist.log" | cut -c1-200
