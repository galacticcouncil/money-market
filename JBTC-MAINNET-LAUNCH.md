# jBTC mainnet launch

> Status 2 December 2026: deployed on mainnet and verified on neckwork; the launch call waits for the TC whitelist and its WhitelistedCaller referendum.

jBTC ("Juicer BTC") is a second Juicer vault, on tBTC (asset 1000765), next to jETH. It shares jETH's loop, harvester, fee controller, execution controller, discount and synthetic, with the same parameters: 65/75/83 band under tBTC's 80 % max LTV, 69 % protocol fee, 7-day withdrawal delay, headroom exits. Deposits are capped at 2.22 tBTC.

## Deployed contracts

Deployer `0x71FeB8b2849101a6E62e3369eaAfDc6154CD0Bc0`, nonces 898 and 899: two creations, no other call. Governance (`0xAa7e…Aa7e0`) is admin from construction.

| contract | address | block |
| --- | --- | --- |
| jBTC vault, `ERC1967Proxy` → the live `CollateralVault` implementation | `0x507b64e0f1b2044be9971bb3112349f79e796ee9` | 17,681,010 |
| Main ledger, `JuicerMainDebt` | `0x7301602ac355c580fdfca60aca59248ec37a19b0` | 17,681,011 |
| yield accounting, `JuicerYieldAccounting`, created by the ledger | `0x1228461466c730E7dd008e6f3Da9143fa4e73395` | 17,681,011 |

- The deploy's checks: the deployer holds no role, the proxy has no admin, the implementations refuse `initialize`, and the runtimes equal the reviewed build (`7ad5ba2`, the jETH launch commit).
- neckwork: all three `exact_match`, the proxy and the ledger also on creation code (`verify-contracts.mjs`).
- [`juicer-vault/launch/jbtc/manifest.json`](juicer-vault/launch/jbtc/manifest.json) is mainnet's launch manifest after this run: `juicer.ts` builds the launch call from it.

## The launch call

43 calls in two batches: 31 at enactment, 12 one block later through `scheduler.scheduleAfter`. 7,467 bytes, hash `0x527bc62ebfa11330a412b1577e3be0925dcaa7b55d9b8ebe0726f9a80833e0c9`; enactment weight 26 % ref and 38 % proof of the scheduler's maximum.

- **chain:** the PRIME → HOLLAR (stableswap 143) → tBTC (omnipool) harvest route; jBTC registered as sufficient ERC20 asset 5552 with tBTC's existential deposit.
- **custody:** duster protection for the vault, its ledger and its yield accounting.
- **funding:** from the Treasury to governance: 0.000101 tBTC (bootstrap and rounding reserve) and 1,000 HOLLAR (protocol reserve). The loop already holds 0.01 WETH for ICE callbacks.
- **wire, execution, discount:** the synthetic's `MINTER_ROLE`, the loop registration, ledger, fee controller, harvester, slippage, withdrawal delay, the committee's `GUARDIAN_ROLE`, the adapter's tBTC id, the tBTC lanes, budget, pacing and price caps, `rebalance()` as a quoted action, the discount.
- **next:** both mainnet keepers get `DEPOSIT_GUARDIAN_ROLE`; band, headroom exits, the 69 % fee.
- **reserve, rounding, open:** `fundReserve(1,000 HOLLAR)`, the rounding reserve, then governance's 0.0001 tBTC bootstrap deposit.

It needs Root. The route, the asset registration, the duster entries and the scheduled batch take Root or General Admin. The Treasury transfers take Root or Treasurer, and only the EVM calls fit Economic Parameters. So it goes through the TC whitelist and the WhitelistedCaller track, as jETH did.

Every call, decoded: [`juicer-vault/launch/jbtc/decoded.txt`](juicer-vault/launch/jbtc/decoded.txt). The encoded submission: [`juicer-vault/launch/jbtc/whitelist.json`](juicer-vault/launch/jbtc/whitelist.json).

## Submitting

1. A TC member proposes `technicalCommittee.propose(4, whitelist.whitelistCall(0x527b…e0c9), 34)`, call `0x1902102700527bc62ebfa11330a412b1577e3be0925dcaa7b55d9b8ebe0726f9a80833e0c988`. Four of seven aye, then close it. Motion hash `0xc426db253145732cd1e8fd8479670eb75bc3d8802ebdfae862d882c58963e62a`.
2. Anyone notes the preimage `whitelist.dispatchWhitelistedCallWithPreimage(<launch call>)`: 7,469 bytes, hash `0x54e6aad2913420de5d90bbf83ba07993596085950a409b5ae7fbd8464528add8` (`referendum.preimage.hex` in `whitelist.json`).
3. Submit it on the whitelisted_caller track, `0x250026000254e6aad2913420de5d90bbf83ba07993596085950a409b5ae7fbd8464528add82d1d00000101000000`, and place the 50,000 HDX decision deposit. The track's periods: prepare 300 blocks, decision up to 129,600, confirm 7,200, enactment 300.

## Rehearsals

| | |
| --- | --- |
| Mainnet fork at #17,690,464 (2 Dec, after the deploy) | the launch call re-planned on that state is byte for byte the submitted one. Through a TC whitelist motion and a WhitelistedCaller referendum: batch 0 24 EVM calls and 2 Treasury dispatches, batch 1 12 EVM calls, no failures; readiness 162/162. First rebalance: the 0.0001 tBTC bootstrap became 4.49 HOLLAR of Main debt. Smoke: a 0.01 tBTC deposit, the keeper's rebalance, an ICE entry intent, a 3 % withdrawal through headroom, two exact claims. Committee: a TC majority, 4 of 7. The PRIME → tBTC harvest route resolves (10 PRIME → 0.00017876 tBTC); on mainnet today the same sell fails with `omnipool.AssetNotFound` |
| Mainnet fork at #17,680,569 (2 Dec, before the deploy) | the deploy with the real deployer key against a copy of the launch manifest, same addresses; the same launch call through the whitelist path, no failures; readiness 162/162 |
| Mainnet fork at #17,465,784 (26 Nov) | the same launch with a test deployer, then the first rebalance, a 0.01 tBTC deposit levered through ICE, a headroom exit, exact claims, and the TC committee's pause powers |
| Lark 0, fork of mainnet #17,500,106 (27 Nov) | through real governance (referendum 471): clean, readiness 162/162; mainnet's keeper build ran both vaults; eight depositors filled jBTC to 2.21 of its 2.22 tBTC over 10 h, all of it levered, no deficit stop |

## After enactment

- [ ] `verify-readiness.ts` with `JUICER_PROPOSE_VAULTS=TBTC` (env from `launch-manifest.mjs <manifest> <plan>`).
- [ ] Add jBTC to both mainnet keepers' `VAULT_ADDRESSES` and rounding reserves. Until then its deposits are not deployed and its deficit is not watched.
- [ ] UI: the jBTC vault in `JUICER_VAULTS` with share asset 5552.

## Reproducing

```sh
# the launch call from mainnet's manifest
JUICER_MANIFEST=juicer-vault/launch/jbtc/manifest.json JUICER_PROPOSE_VAULTS=TBTC JUICER_PLAN_OUT=plan.json \
  RPC=https://hdx.tarn.hydration.cloud MARKET_NAME=Hydration HARDHAT_NETWORK=hydration npx hardhat juicer
# the whitelist submission, and its decode
WS=wss://hdx.tarn.hydration.cloud node scripts/juicer/whitelist-proposal.mjs plan.json whitelist.json
JUICER_WHITELIST=whitelist.json JUICER_MANIFEST=juicer-vault/launch/jbtc/manifest.json JUICER_ARTIFACT_DIR=<out-production> \
  JUICER_ADAPTER_ARTIFACT=<HydraAugustus.json> RPC=https://hdx.tarn.hydration.cloud HARDHAT_NETWORK=hydration \
  npx hardhat run scripts/juicer/decode-whitelist.ts
```

The launch call is idempotent against chain state: it emits only what the chain lacks, so after enactment it plans nothing.
