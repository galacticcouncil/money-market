#!/bin/bash
# ./export-artifacts.sh <hydration-node checkout>
# Builds the contracts and writes them, in the shape hydration-node's test loader reads, to
# <hydration-node>/scripts/test-contracts/artifacts/contracts/. Needs forge and jq.
set -e
cd "$(dirname "$0")"
[ -d "$1/scripts/test-contracts/artifacts/contracts" ] || { echo "usage: $0 <hydration-node checkout>" >&2; exit 1; }
forge build
for name in RevenueProcessor RevenueProcessorFactory; do
  to="$1/scripts/test-contracts/artifacts/contracts/$name.sol"
  mkdir -p "$to"
  jq --arg n "$name" '{_format: "hh-sol-artifact-1", contractName: $n, sourceName: ("contracts/" + $n + ".sol"), abi: .abi, bytecode: .bytecode.object, deployedBytecode: .deployedBytecode.object, linkReferences: {}, deployedLinkReferences: {}}' "out/$name.sol/$name.json" > "$to/$name.json"
  echo "$name: $(( ($(jq -r .deployedBytecode "$to/$name.json" | wc -c) - 3) / 2 )) bytes deployed"
done
