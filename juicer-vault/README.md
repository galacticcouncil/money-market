# Juicer

**Launch candidate, PR #89 | 3 November 2026 | Not deployed**

External reviewers: start with the [review package](docs/external-review.md)
for PR #89: scope and commit, trust model, invariants, known issues and how to
reproduce every check.

Juicer deposits user collateral into Hydration's Aave money market, borrows
HOLLAR against it, and deploys that HOLLAR into a shared leveraged PRIME strategy.
Eligible yield is converted back into the user's deposited asset.

The policy is to preserve original deposited-token principal. This is not a USD
value guarantee or an unconditional contract guarantee: losses can delay exits
until governance funds recovery. Main protection depends on valid configuration,
oracle inputs and timely synthetic-collateral maintenance.

Start with the [team documentation index](docs/README.md) and
[RC scope, evidence and activation gates](docs/release-candidate.md).

This README describes the launch candidate, PR #89 (`juicer-headroom-exits`
into `propeller`; [plan](https://github.com/galacticcouncil/money-market/blob/8519575/juicer-vault/docs/next-version-plan.md)): deposits face an on-chain
Main-backing admission bound beside the keepers' `deficitStop`, yield is
allocated at events instead of on every transfer, and funded earnings are part
of each holder's vault balance, so nothing is claimed. The loop's entries and
routine exits go out as ICE intents, asynchronously; the synchronous router
stays for the safety de-lever, and harvests swap through the swap adapter. The
[review package](docs/external-review.md) describes the current flows; parts of
this README predate the intents.

## Architecture

```text
User collateral (ETH or tBTC)
  |
  v
CollateralVault -> Aave Main position
  |                 collateral + synthetic floor; HOLLAR debt
  |
  +-> borrowed HOLLAR -> shared SubLoop -> leveraged PRIME in Aave
                                            |
                                  harvestable PRIME surplus
                                            |
                                        Harvester
                                            |
                   per-vault swap into the deposited collateral
                                            |
                     protocol fee -> Main interest -> compounding
```

| Component                                                | Responsibility                                                                                            |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [CollateralVault](src/CollateralVault.sol)               | One vault per collateral asset; funded shares, gradual Main deployment, delayed withdrawals and collateral claims. |
| [ExecutionController](src/ExecutionController.sol)       | Shared swap sizes, pacing, volume budgets, fresh quotes and total MM-oracle cost limits. |
| [SyntheticToken](src/SyntheticToken.sol)                 | Non-cash collateral used to maintain the Main health-factor floor. It cannot fund repayments.             |
| [SubLoop](src/SubLoop.sol)                               | Shared PRIME exposure, HOLLAR borrowing, incremental deployment/unwinding and retained execution yield.   |
| [Harvester](src/Harvester.sol)                           | Splits harvestable PRIME among participating vaults; each vault compounds its allocation.                 |
| [JuicerYieldAccounting](src/JuicerYieldAccounting.sol) | Reward units allocated at equity events, each holder's funded slice of the reward fund, and realization accounting. |
| [JuicerMainDebt](src/JuicerMainDebt.sol)           | Per-vault ledger separating active-holder and started-exit debt, cash, source claims and late recoveries. |
| [JuicerFeeController](src/JuicerFeeController.sol) | Per-vault harvest fees held in underlying collateral for the configured recipient.                        |
| [JuicerDiscount](src/JuicerDiscount.sol)           | Main-only HOLLAR interest discount for governance-enrolled vaults.                                        |

There are two distinct debts: **Main debt** belongs to each collateral vault;
**loop debt** belongs to the shared PRIME strategy. Repaying one does not
automatically repay the other. The PRIME loop can suffer losses or liquidation.
Synthetic collateral protects Main's health factor under its stated assumptions,
but does not replace missing HOLLAR.

## User Lifecycle

1. **Deposit.** Supply collateral to Main and receive funded vault shares.
   Deposits do not borrow HOLLAR or swap. Keeper rebalances deploy pooled
   collateral in quoted slices, borrowing only the immediately executable amount
   within the live reserve LTV and supplying synthetic backing atomically.
   Governance funds the locked bootstrap shares and rounding reserve first.
   Deposits revert while governance's `depositsPaused` or the keepers'
   `deficitStop` is set, while a Main resize or source allocation is
   pending, or above the on-chain admission bound ([deposit stops](#controls-and-defaults)). Waiting collateral creates no new debt;
   production trade sizes, pacing and price bounds remain activation settings.
2. **Earn.** Source surplus first retains an earned PRIME allowance for execution
   costs. A harvest swaps the remaining allocation into each vault's collateral,
   charges its fee, services Main interest and compounds the remainder.
   No minimum yield or fixed APY is promised.
   Anyone can trigger the Harvester; only that contract can pull source yield,
   so the pull and distribution are atomic. [Separate yield ownership](docs/yield-ownership.md)
   keeps prior earnings with their owners. Yield is allocated at deposits,
   redemption requests, unwind starts, rebalances and the permissionless
   `sync()`, which keepers call after price updates; transfers only settle their
   two holders. Funded rewards are part of each holder's vault balance and keep
   compounding; nobody claims.
3. **Rebalance.** Pending deposits and newly earned collateral permit Main borrowing
   without waiting for the price-movement band. Collateral appreciation can
   also permit more borrowing. Each vault's band sits around a target under the
   reserve's live max LTV; the loop's admin sets it (`SubLoop.setRebalanceBand`),
   and by default it relevers 5% under the max LTV and delevers 3% over it.
   The delever point may sit past the liquidation threshold: the synthetic
   floor, not the band, keeps Main from liquidation.
   Falling collateral value triggers a PRIME-loop unwind whose net HOLLAR
   repays Main. Ordinary resizing does not sell deposited collateral.
4. **Request withdrawal.** `requestRedeem` escrows shares for the configured
   delay: 12 hours at initialize, 7 days from the launch proposal. Those shares
   remain invested and keep earning until the unwind starts; a request cannot be
   cancelled.
   Governance can set `setWithdrawalDelay(uint32)` to zero for future requests;
   queued requests keep their original eligibility time.
   A request beyond the wallet commits reward units to it;
   `requestRedeem(type(uint256).max, owner)` is a full exit.
5. **Unwind and settle.** After eligibility, permissionless `startUnwinds`
   processes strict FIFO and stops at the first ineligible request. It folds the
   exit's funded earnings into the escrow, then snapshots the
   collateral entitlement and debt allocation. `pokeRepay` frees source HOLLAR;
   `pokeSettle` services debt and releases collateral. Exits bear their own
   post-start interest. A shortfall preserves the unpaid claim.
6. **Claim.** Settled collateral, including partial payments, is paid to the
   owner. Anyone may deliver it (the keeper does); only the owner may choose
   another receiver. A completed exit's later source surplus remains payable in
   HOLLAR to its original owner through the Main debt ledger, again by anyone. Twelve hours is the earliest
   unwind start, not a payout deadline.

Ordinary settlement is FIFO. During an incident, freeze affected withdrawals
before preparing fair recovery for **all affected holders**, including holders
without withdrawal requests. Automatic all-holder settlement and extraction of
compounded user yield are not implemented. See [principal and emergency policy](docs/principal-safety.md).

### ICE deposits

`JuicerIceDepositAdapter` accepts `OnResolved::Forward` callbacks with
`data = abi.encode(address vault, uint256 minShares)`. One deployment serves
multiple accounts and vaults without a whitelist. The intent owner must choose
a trusted vault. Each call deposits exactly `amountOut` for `user`, checks the
minimum shares and asset consumption, and clears the vault's allowance.
Reentrant callbacks are rejected.

ICE transfers each owner's output immediately before their callback, in the
same rollback scope. If Juicer is full, paused, or otherwise rejects the deposit,
the forward rolls back and the output stays in the owner's wallet. The swap
remains completed; the failed forward is consumed without automatic retry.

`msg.sender == user` binds the receiver to the caller; it does not authenticate
ICE. Do not prefund the adapter: it has no accounting for ownership of unsolicited
tokens, and direct callers can spend them. A callback deposits its declared
output rather than sweeping unrelated balances.

## Controls and Defaults

| Control                | Authority and RC behavior                                                                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Main interest discount | Governance and Technical Committee set one rate across eligible Main vaults; deployment defaults to zero, and the launch proposal sets 40%. |
| Loop interest discount | Governance enrolls the loop with a cap on its discounted HOLLAR; governance and the committee set its separate rate, zero until the launch proposal sets 90%. |
| Protocol fee           | Governance sets a rate per vault, 5% at registration; the launch proposal sets 69%, so about 80% of treasury income arrives in collateral ([revenue mix](docs/protocol-fees.md#revenue-mix)). Yield ownership and its fee vest at checkpoint; collection waits for realization. |
| Treasury recipient     | Owner-configurable; all unclaimed fees follow the new recipient. Anyone may trigger payment to that recipient.                                        |
| Withdrawal delay       | Governance-configurable per vault: 12 hours at initialize, 7 days at launch; existing requests retain their eligibility time.                              |
| Headroom exits         | Governance turns them on per vault with a gap under the band's delever point (`SubLoop.setExitHeadroom`); off in storage, on in the launch proposal. Exits that fit settle without selling the loop ([headroom exits](docs/yield-ownership.md#headroom-exits)). |
| Emergency freeze       | Guardian can freeze; governance reopens. Local vault freeze and source-wide emergency freeze are distinct from the source route kill switch.          |
| Share transfers        | Stopped only by a vault's own pause, not by a source-wide freeze. A vault's `pause()` reverts while that freeze is set, so pause vaults first.        |
| Deposit stops          | An on-chain live-backing check rejects deficits above the loop's `admissionMaxDeficitBps`: 50 bps at initialize, 250 from the launch proposal. Guardian `pauseDeposits` and the keepers' hysteretic `deficitStop` (`DEPOSIT_GUARDIAN_ROLE`, set above 250 bps and cleared below 200 bps by default) are additional stops. |
| Protocol reserve       | Governance funds HOLLAR per Main ledger (`fundReserve`); drawn only for realized exit shortfalls, never counted as backing. Admin can withdraw.       |
| Swap limits            | Oracle-relative floors are enforced on-chain; no automatic widening. Production floors, tranches and TVL/ramp budgets still require approval.         |
| PRIME pool fee         | The launch proposal's first step (`chain`) sets stableswap pool 143 (PRIME/HOLLAR) to 1 bp, from 4 (`JUICER_PRIME_POOL_FEE_PPM`, default 100). |

The earned execution allowance, donated collateral rounding reserve, protocol
reserve and treasury fees are different balances. There is **no mandatory
sponsored HOLLAR operating buffer**. [Main servicing](docs/main-debt-servicing.md)
explains their funding and the fee/interest/compounding order.

## Verification and Limits

- The [review package](docs/external-review.md#7-build-test-and-verify) has the
  current verification commands and results. The counts below are for earlier
  revisions.
- The [4 October deferred-deployment report](https://github.com/galacticcouncil/money-market/blob/8519575/juicer-vault/docs/deferred-deployment-validation-2026-10-04.md)
  records 367 passing contract tests, 48 keeper tests, current artifact sizes,
  native deposit/withdrawal receipts and the remaining execution/activation gates.
- The [#62 implementation record](https://github.com/galacticcouncil/money-market/blob/8519575/juicer-vault/docs/pr62-completion-2026-10-02.md) covers
  separate yield ownership, claimable earnings and prompt reinvestment. Use its
  final regression and artifact sizes for the current ownership revision.
- The [2 October #60/#61/#63 integration](https://github.com/galacticcouncil/money-market/blob/8519575/juicer-vault/docs/pr-integration-2026-10-02.md)
  passed **297 Solidity tests**, with zero failures and 11 optional skips, plus
  19 keeper tests and its build. That earlier CollateralVault had 138 bytes of runtime headroom.
- September Solidity regression: **287 passed, zero failed, 11 optional tests or
  setups skipped**. Detailed scope and logs are in the [RC record](docs/release-candidate.md).
- Native HydraAugustus lifecycle and Main resizing passed on an `hdx.tarn`
  fork with an explicitly changed oracle-reference fixture and recovery funding.
  Unchanged-market entry did not pass the strict floor.
- The 90-day actual-contract campaigns cover six TVLs from $100k to $100m,
  five market paths, Main discounts and keeper outages. Aave/router market
  behavior is mocked; full principal assertions rely on explicit recovery where
  needed. They are not a $100m native-liquidity demonstration.
- Existing [formal work](formal/README.md) has bounded scope and assumptions;
  the [review package](docs/external-review.md#4-invariants-and-formal-coverage)
  records what it covers and its gaps.

The current release gates are maintained in one place:
[RC1 activation gates](docs/release-candidate.md#activation-gates).
Historical audits, deployments and model reports are supporting evidence,
not approval of this candidate.

## Build and Test

From the repository root, initialize the pinned dependencies:

```sh
git submodule update --init bil-vault/lib/forge-std bil-vault/lib/openzeppelin-contracts bil-vault/lib/openzeppelin-contracts-upgradeable bil-vault/lib/solmate
```

From `juicer-vault`, run Forge jobs serially against the shared build output:

```sh
forge build --offline --evm-version london
forge test --offline --evm-version london
```

Optional fork suites require their explicit RPC variables; a plain test run is
not native route coverage. See [verification commands](https://github.com/galacticcouncil/money-market/blob/8519575/juicer-vault/docs/main-debt-verification.md#reproduce),
[route evidence](https://github.com/galacticcouncil/money-market/blob/8519575/juicer-vault/docs/route-execution-calibration.md) and the
[keeper runbook](looper/README.md).

### Faster loops

The default profile stays the production build (via-IR, 200 runs) that CI
checks. Tests deploy system contracts from their compiled artifacts through
[`test/helpers/Artifacts.t.sol`](test/helpers/Artifacts.t.sol) instead of `new`, so
no test contract embeds and re-optimizes them; new tests should do the same.
A cold `forge build` dropped from about 42 minutes and 27 GB of solc memory to
17 minutes and 11 GB; most of what remains is via-IR on the test contracts
themselves. While iterating:

- Build and run only what you touch:
  `forge test --offline --match-path test/Harvest.t.sol` (or `--match-contract`)
  compiles the matching tests, their imports and `src`. `forge test` never
  compiles `script/`; `forge build` does.
- `FOUNDRY_PROFILE=fast forge test --offline ...` targets London like CI, links
  tests dynamically and builds into its own `out-fast`/`cache-fast`. A `src` edit
  that keeps the interface then recompiles `src` plus the few test files whose
  probes inherit from it: a full run after such an edit took 3.5 minutes, against
  15 with the default profile, which recompiles every importing test. It drops
  via-IR except where solc runs out of stack (four `src` files and one test), but
  Forge keeps via-IR for every file importing those, which is most tests, so a
  cold fast build is no quicker. It is not a deployable build.
- Reuse one checkout: Forge's cache is keyed to absolute paths, so a new worktree
  or a copied tree starts cold.
- Keep one set of flags per output tree. Switching `--evm-version`,
  `--dynamic-test-linking` or `FOUNDRY_LIBS` against the same `out`/`cache`
  recompiles everything; the formal scripts build under `formal/.stateful/`.

Before pushing, run what CI runs; the production build keeps its own tree and
includes the `ERC1967Proxy` the launch deploys:

```sh
forge build src ../bil-vault/lib/openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol --offline --evm-version london --skip test --skip script --sizes --out out-production --cache-path cache-production --build-info
forge test --offline --evm-version london --dynamic-test-linking
```

## Deployment and Upgrades

Use the [deployment runbook](DEPLOYMENT.md) for fresh deployments only. No
production migration from funded older accounting is supplied. The launch
candidate, PR #89 (`juicer-headroom-exits` into `propeller`), is a fresh
deployment too; the earlier `prop_carry`, `juicer-next` and
`feat/propeller-interest-buffer` branch names are historical.

Future source rotation should preserve the source proxy, storage and claim
ownership. Compatibility tests and a [deferred rotation plan](docs/source-upgrades.md)
exist; concurrent old/new strategy operation is not implemented.
