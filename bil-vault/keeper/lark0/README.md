# Lark 0 BIL maturity keeper

The vault calculates yield from the block timestamp, capped at the earliest unprocessed maturity. Every six seconds after the previous check, this service simulates `syncMaturities(50)` on shared Lark 0. If an entry is due, it sends that call and waits for inclusion. The next cycle checks again, including after a reorg. No transaction is sent while idle.

This image contains only the maturity service. It has no redemption, reinvestment, claim, HODLAR management or inference path. Sync caps matured yield for accounting. Cash settlement is separate.

## Check and build

From `bil-vault/keeper`, use Node 24. The checks and Docker smoke test run without a key.

```sh
npm ci --ignore-scripts --omit=dev
node --test lark0/maturities.test.mjs
node lark0/maturities.mjs --check
rev=$(git rev-parse HEAD)
image="galacticcouncil/bil-maturity-lark0:$rev"
docker build --provenance=false --build-arg VCS_REF="$rev" -t "$image" -f lark0/Dockerfile .
docker run --rm --read-only "$image" --check
```

## Shared testnet operations

* The dedicated test account `0xc6c716A26F287086408663796EB112735Eb77709` needs only test WETH for gas. Mount its hex key through the external Swarm secret `bil_maturity_lark0_v1`. Never reuse a production key. This fork shares EVM chain ID 222222 with Hydration.
* Push the tested image to Docker Hub. Substitute its full revision tag and `@sha256` digest for `IMAGE_PLACEHOLDER` in [stack.yml](stack.yml) and deploy the `bil-maturity-lark0` stack. Keep one replica with stop-first updates. The service has no ingress.
* Expect a log about once a minute with the block, due count and spendable gas balance in wei. After a transaction, check the hash and number of `PositionYieldCapped` events, then confirm zero due with `--check` after finality. The health check requires a recent successful cycle. A persistent failure triggers Swarm restart.
* A fork reset or vault upgrade requires reviewing the genesis, block 28032, proxy and implementation pins in [maturities.mjs](maturities.mjs). Verify those values and the test account before deploying a replacement. Stop the service by scaling it to zero.
