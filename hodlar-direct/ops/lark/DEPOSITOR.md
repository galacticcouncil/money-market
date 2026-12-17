# Lark 0 HODLAR deposits

This test client makes one deposit immediately, then starts one cycle every five minutes.
Each cycle selects one eligible Wormhole token uniformly and draws a whole amount
uniformly between 100 and 1,000 inclusive. It limits the range to the available
balance, the vault minimum and remaining capacity after all obligations. Deposits
can land a few blocks after the timer fires. A restart checks recent deposit
events from this signer and waits out the remainder of the interval.

Lark referendum 486 funded the isolated test account
`0xAEAbc88335B457B9FbEF7Baa81E90fca1bF33e72` once with 94,130 USDC, 94,130
USDT and 0.003 WETH for gas. The bot holds the issued HODLAR. It has no management
role, automatic funding, withdrawal or cap adjustment. It skips cycles while
deposits are paused or neither stablecoin fits. With current capacity it should
exhaust the available room in roughly 28 hours on average.

The worker checks the fork, unpause block, proxy, implementation and signer,
then simulates each transaction. It approves only the chosen amount for the vault
and requires the quoted shares less one basis point. It checks the vault's
`Deposited` event before logging the received shares. If a submission fails,
check its hash and any remaining exact allowance before intervening.

## Run and monitor

From `hodlar-direct`, check the current fork and sample a quote without loading a key.

```sh
node ops/lark/depositor.mjs --check
revision=$(git rev-parse HEAD)
image=galacticcouncil/hodlar-depositor-lark0:$revision
docker build --provenance=false --build-arg VCS_REF="$revision" -t "$image" -f ops/lark/depositor.Dockerfile .
docker run --rm "$image" --check
```

Push the revision tag, verify the registry digest and replace `IMAGE_PLACEHOLDER`
in [the stack](depositor-stack.yml) with the revision tag followed by `@sha256`
and its digest. The external Swarm secret `hodlar_depositor_lark0_v1` contains
only this test account's hex key. Keep exactly one replica and use stop-first
updates. It needs no exposed port or other keys.

Check `docker service logs --since 15m hodlar-depositor-lark0_depositor` for amounts,
transaction hashes and inclusion heights. Confirm finality against Lark before
using a receipt. A skip is healthy. To stop the bot, scale the service to zero.

```sh
docker service scale hodlar-depositor-lark0_depositor=0
```
