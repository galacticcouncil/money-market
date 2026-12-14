# GatedOracles — DIA feeds behind a write-time check

Every DIA price the money market reads goes through a `GatedOracle`
(`contracts/GatedOracle.sol`): a `CheckedOracle` whose prices come from the DIA adapter
instead of a pusher. Today a DIA print reaches `AaveOracle` unbounded; with the gate it
has to agree with Hydration's own market before it is stored.

- Deployment reads one DIA round and checks its timestamp and price against the configured
  band before publishing round 1. With checking disabled, the timestamp check still applies.
- `poke()` (permissionless) copies the DIA adapter's latest round if it is newer than the
  last one copied, dated at most `MAX_SOURCE_LEAD` (60 s) ahead of the block, and within
  `maxDiffBps` of the check feed. Otherwise it reverts and the last accepted price stays.
  DIA stamps rounds up to ~15 s ahead of the block that carries them (92 % of 1,352 rounds,
  9–14 Dec; its new receiver `0x944b` the same), so they're taken at once; a round dated further
  out is refused, since as the cursor it would make every honest round until then look stale.
- The check feed only vetoes. Every stored price is a DIA price (or an owner push), so a
  pool EMA can never author or drag the reported price, unlike `ClampedOracle`.
- Fail-closed like `CheckedOracle`: no usable check price (including one that rescales to 0),
  no update. Owner (aave manager) keeps `setPriceUnchecked`, `setCheckOracle`, `setMaxDiffBps`,
  `setSource`, `setThresholdAdmin`.
- A price set by hand (`setPrice` / `setPriceUnchecked`) also moves the source cutoff to that
  moment: a round published before the correction can't replace it. A round already visible
  with a future timestamp is voided (`voidedSourceAt`), so it can't replace the correction once
  the clock reaches it; the cursor itself isn't pushed into the future, which would lock out every
  honest round in between. `setSource` refuses the gate itself and keeps the cursor when the
  current source is reapplied.
- Source progress is keyed by timestamp alone: two DIA writes in the same second count as one, and
  the second waits for DIA's next write. DIA's adapters report the block number as round id, so
  there is nothing better to key on.
- `thresholdAdmin` = the TC emergency admin `0xaa7e0…0aa7e1` (runtime
  `EmergencyAdminAccount`, via `dispatcher.dispatchAsEmergencyAdmin`, TC majority): may
  set `maxDiffBps` (0–10000) and nothing else, so a band can be retuned without a
  referendum.
- No staleness cutoff: a round older than the last one copied (or dated more than 60 s ahead) is
  refused, but the stored price is served however old it is. A read-time max-age would
  revert or zero the price, and with no AaveOracle fallback that blocks borrows,
  withdrawals and liquidations on the asset and the 10044 peg (`MissingTargetPegOracle`).
- USDT-quoted checks are `GatedQuoteAdapter`s: EMA × the gated USDT/USD, answering 0 (check
  unavailable) while the USDT gate holds a newer round it would accept (one dated up to 60 s ahead
  included). A dependent gate can't be poked against a quote about to move, whoever pokes it and in
  whatever order; a newer quote round the USDT gate refuses (out of band, or dated further ahead)
  doesn't block dependents, so a far-future USDT print can't freeze them.
- Reads are a plain storage load, so a keeper has to poke: `scripts/gated-oracle-keeper/`
  (`PRIVATE_KEY`, `RPC`, `ORACLES`; Dockerfile included). It refuses to start without a valid,
  non-empty `ORACLES`, bounds every receipt wait and replaces a stuck transaction at its nonce, and
  logs every round the gate refuses. Being permissionless, a poke from anyone else is as good.
- `scripts/gated-oracle-keeper/watch.mjs` (same image, separate service, no key) watches the gates
  from the chain and posts to Discord on state changes, per gate: `unpoked` (a round the gate
  would accept has waited `LAG_S` since it first appeared for the current cursor — the clock
  doesn't reset on newer publications), `refused` (price frozen), `check-down`, `source-down`,
  `stale` (nothing newer for `MAX_STALE_S`, default 48 h — USDT/USD went 38 h), `stale-leg` (a
  pool gate's check rests on a raw USD input — DIA sUSDS / sUSDe, median 1.3 h, max 24 h between
  writes — silent for `LEG_MAX_STALE_S`, default 36 h; the block round would otherwise hide it),
  `unreadable`; plus
  keeper balance under `MIN_BALANCE_ETH` and the watcher unable to read the chain. Problems
  clear only when the cursor advances; recoveries post too. Alerts page across messages, and a
  transition is only recorded once its page was delivered. Both services start each gate on its
  own: a gate that can't be read is retried every tick and reported `unreadable`, the rest are
  served.

## Feeds (pinned in `tasks/misc/deploy-gated-oracles-hydration.ts`)

| Gated | DIA adapter | Check feed (10-min EMA) | Band (bps) |
|---|---|---|---|
| USDT/USD | `0x8b0D…268d5B` | USDC per USDT | 300 |
| USDC/USD | `0x1771…b954` | USDT per USDC × gated USDT/USD | 300 |
| WBTC/USD | `0xeDD9…a04f` | USDT per tBTC × gated USDT/USD ¹ | 500 |
| DOT/USD | `0xFBCa…6702` | USDT per DOT × gated USDT/USD | 600 |
| tBTC/USD | `0xe5Ac…D9c1` | USDT per tBTC × gated USDT/USD | 500 |
| ETH/USD | `0x1AF5…594b` | USDT per ETH × gated USDT/USD | 500 |
| PAXG/USD | `0x8fB6…c105` | USDT per PAXG × gated USDT/USD | 500 |
| SOL/USD | `0x2FAA…0D2C` | USDT per SOL × gated USDT/USD | 500 |
| EUR/USD | `0xaa47…575c` | aEURC→HOLLAR via 2-Pool-HEURC ² | 300 |
| HYPE/USD | `0xa2F5…17a7` | USDT per HYPE × gated USDT/USD | 500 |
| ZEC/USD | `0xD76F…081c6e` | USDT per ZEC × gated USDT/USD | 500 |
| NEAR/USD | `0x645b…843E` | USDT per NEAR × gated USDT/USD | 500 |

The USDT gate validates DIA's USDT/USD price against the USDC-per-USDT pool EMA,
using USDC at dollar parity as its reference. Each USDT-denominated check multiplies its
pool EMA by the last accepted USDT/USD price and divides by `1e8`. For example, 100 USDT
per asset at $0.94 per USDT gives a $94 check. WBTC and tBTC share one check adapter.
A USDC depeg can delay acceptance of new USDT prices. While the quote is held, all ten
dependent checks use its last accepted value.

¹ asset 19 has no arbed pool on Hydration (trades ~−22 % vs DIA), so WBTC is checked against tBTC.
² 10-min stableswap EMAs aEURC(1044)/share(10044) × share/HOLLAR(222), multiplied by a `USDOracleAdapter` (`EUR-CHECK-USDOracleAdapter`); DIA vs this over the backtest: max 101 bps. Caveat: pool 10044 pegs aEURC to the EUR feed (`maxPegUpdate` 3333 perbill/block), so the reference partly echoes the feed it checks: a sudden bad print is refused, a compromised feed walking slowly is bounded only by the peg rate and arbitrage.

Consumers moved by `tasks/proposals/dia-gated-oracles.ts` (Root, one batch):

- `AaveOracle.setAssetSources` for USDC, USDC.wh, USDT, USDT.wh, WBTC, DOT, tBTC, ETH, PAXG,
  SOL, EURC, HYPE, ZEC, NEAR → their GatedOracle;
- vDOT, 2-Pool-GDOT, 2-Pool-GETH, 3-Pool, 2-Pool-GSOL, wstETH, jitoSOL →
  new `USDOracleAdapter`s with the same asset leg and the GatedOracle as the USD leg
  (the live adapters multiply by the raw DIA feed);
- the seven HOLLAR pool shares → their pool gates (below);
- `stableswap.updateAssetPegSource(10044, aEURC, MMOracle(gated EUR/USD))` — pool 10044
  pegs to the DIA EUR/USD feed directly today.

## Anchor and band

### DOT publication replay

From Hydration blocks 15,146,139 through 17,746,139 (28 Sep–4 Dec 2026), the DIA adapters
exposed 2,948 new DOT/USD rounds and 73 new USDT/USD rounds. The replay decodes `OracleUpdate` logs,
verifies each observable round against its DIA adapter and reads the pool EMA at the same
block. It seeds USDT from the preceding block and applies the 300 bps USDT gate before
using a quote. All 73 USDT updates passed.

For 2,849 DOT publications the source timestamp was ahead of the block clock by up to
11 seconds. The second row evaluates the same source round when its timestamp first became
eligible, using the EMA and accepted USDT/USD quote at that block. Actual keeper timing can
change the result.

| Observation | DOT rounds | Maximum deviation | Outside 500 bps | Outside 600 bps |
|---|---:|---:|---:|---:|
| Publication block | 2,948 | 585.53 bps | 3 | 0 |
| First time-eligible block | 2,948 | 586.49 bps | 3 | 0 |

The three publications were at blocks 17,014,280, 17,014,789 and 17,015,039 on 14 Nov.
The DOT band is 600 bps, the next whole percentage point above the observed maximum.
Reproduce both measurements with a Hydration archive RPC.

```sh
python3 scripts/backtest-gated-dot.py --rpc https://rpc.kril.hydration.cloud --cache /tmp/hydration-dot-replay
```

### Sampled comparison across feeds

The wider grid reads every 2,000 blocks across the replay window. The seven-day grid
reads every 150 blocks from 17,476,139. Both omit the 3 Dec 06:07–23:22 UTC DIA outage,
leaving 1,288 and 1,623 sample blocks respectively. HYPE, ZEC and NEAR start at their
money-market listings (15,982,158, 16,251,554 and 16,810,016). USDT-quoted EMAs use
the accepted USDT/USD price at the sample block. Values are maximum absolute deviations
in bps, rounded to the nearest bp.

| Feed | 10-min EMA, full window | 10-min EMA, seven days | Day EMA, full window |
|---|---:|---:|---:|
| USDC | 40 | 28 | 48 |
| USDT | 90 | 25 | 82 |
| WBTC (tBTC check) | 183 | 329 | 704 |
| DOT | 428 | 132 | 1,037 |
| tBTC | 425 | 429 | 741 |
| ETH | 173 | 244 | 727 |
| PAXG | 170 | 135 | 365 |
| SOL | 179 | 111 | 685 |
| HYPE | 292 | 135 | 1,432 |
| ZEC | 204 | 232 | 1,482 |
| NEAR | 239 | 267 | 1,142 |

The day EMA deviated from DIA by up to 14.82% on the wider grid. The 10-minute samples all fall within
the configured bands. The DOT publication replay captures three between-sample moves
above 500 bps. Publication-level rejection counts for the other assets remain unmeasured.

## Rollout

On a Hydration fork at block 17,747,638, all 12 gated prices and eight derived prices
matched the sources they replace. The ten USDT-quoted checks matched their pool EMAs
converted at the accepted USDT/USD price. A Root dry run emitted 22 distinct
`AssetSourceUpdated` events and `PoolPegSourceUpdated` for pool 10044.

1. Run `npx hardhat deploy-gated-oracles-hydration --network hydration` with a whitelisted
   deployer. The task deploys the USDT gate before its dependents, including for `--only`
   subsets. If a seed is temporarily ahead of chain time or outside its band, rerun once
   the source passes. Regenerate the proposal using these deployments.
2. Set the keeper's and the watcher's `ORACLES` to every gate, USDT/USD included; the keeper
   pokes it first so its dependents pass in the same pass.
3. Build and submit `dia-gated-oracles` (Root). Its preflight refuses to build unless every
   gate's owner, threshold admin, source, check, band and pusher, every adapter's legs, and
   price parity match the spec. The aave-manager call goes through `utility.dispatchAsFallible`
   + `dispatcher.dispatchEvmCall`, so an EVM revert fails the whole batch — the peg change
   included; `dispatchAsAaveManager` would have recorded the failure and applied the rest.
   The batch ends with the SPY check switch-on (`setMaxDiffBps(500)`, `setCheckOracle` HOLLAR→SPY
   day EMA; `docs/checked-oracles-hydration.md`). Dry-run must show `AssetSourceUpdated` for all 28
   reserves, the 10044 peg update and three successful EVM calls. Fork, finalized head
   18,132,432: all of that, then the SPY receiver's $2,000,000,000 push reverts where it was
   accepted before, the stored price and +4 % pass, ±6 % revert.
4. Update `markets/hydration` `ChainlinkAggregator` / `USDOracleAdapter` with the
   deployed addresses.

## HOLLAR stablepool shares (2-Pool-H*)

The HOLLAR stablepool shares keep the price they have: the 10-min EMA of the share in HOLLAR,
HOLLAR taken at $1. DIA only gates it. Their reserves can't be read from the EVM (a pool's
account is not an H160), so there is no net-asset-value route; each share gets a `GatedOracle`:

- source: `USDRoundAdapter` = 10-min EMA of the share in HOLLAR × `HOLLAR-ONE-ManagedOracle`
  ($1, owner aave manager) — for the six HUSD pools the exact source the AaveOracle reads today.
  The EMA has no round of its own, so the adapter's round is the block; the keeper pokes these on
  a move of `MIN_MOVE_BPS` (5) or every `HEARTBEAT_S` (6 h).
- check: `USDRoundAdapter` = day EMA of the share in the pool's other asset × that asset's USD
  price (the USDC / USDT / EUR gate, or DIA's sUSDS / sUSDe rate).
- They disagree when the 10-min HOLLAR price of the share runs away from what a day of the other
  asset and its USD price say: the pool pushed around for ten minutes, a HOLLAR depeg, or a bad
  sUSDS / sUSDe print. The gate then refuses and the share keeps its last price; DIA can move the
  check, never the price.

| Reserve | Pool | Check's USD leg | Band | Backtest max (60 d) |
|---|---|---|---|---|
| 2-Pool-HUSDC | 110 HOLLAR/aUSDC | gated USDC | 200 | 80 bps |
| 2-Pool-HUSDT | 111 HOLLAR/aUSDT | gated USDT | 200 | 109 bps |
| 2-Pool-HUSDS | 112 HOLLAR/sUSDS | DIA sUSDs/USD | 300 | 255 bps |
| 2-Pool-HUSDe | 113 HOLLAR/sUSDe | DIA sUSDe/USD | 300 | 246 bps |
| 2-Pool-HUSDC.wh | 114 HOLLAR/aUSDC | gated USDC | 200 | 83 bps |
| 2-Pool-HUSDT.wh | 115 HOLLAR/aUSDT | gated USDT | 200 | 106 bps |
| 2-Pool-HEURC | 10044 HOLLAR/aEURC | gated EUR | 300 | 104 bps |

- the six HUSD pools don't step at enactment (fork: ±0.1 bps, a poke behind the EMA).
- 2-Pool-HEURC moves off aEURC per share × raw DIA EUR onto the HOLLAR basis of the others: a
  step of the in-pool EUR premium over DIA (fork: +17 bps; +72–83 bps at the end of the backtest).
- a real depeg of the other asset moves the check's USD leg at once and its day EMA hours later,
  so the gate can refuse for a while; the TC can widen the band meanwhile.
- the pool gates go last in the keeper's pass, after the USDC / USDT / EUR gates their checks use.

Fork rehearsal of the pool gates (finalized head 17,959,773, fresh fork): the 18 DIA gates and
7 adapters reused at their mainnet addresses, 16 new contracts; the proposal enacts (28
`AssetSourceUpdated`, 10044 peg on the gated EUR), each pool reserve reads its gate and the
gate's candidate is the share-in-HOLLAR EMA. DIA sUSDS +1.5 %: the HUSDS candidate stays the
EMA, 43 bps from the check, pokes; +5 %: 375 bps, refused, price held; rate 0: check
unavailable, refused.

Fork rehearsal of the review fixes (finalized head 17,857,498, fresh fork, no rewinds): a
reverting `setAssetSources` through the fallible path failed the batch with
`dispatcher.EvmCallFailed` and left the 10044 peg alone, where the old path applied the peg;
SPY's two setters fail together; both real proposals enact (28 `AssetSourceUpdated`); an ETH
round at +4.95 % under the old USDT quote waits while USDT has a +1 % round pending and passes
at 392 bps once USDT is poked; the keeper pokes only what moved; the watcher reports an
unpoked DOT, a refused NEAR and a low balance and leaves the rest `ok`.

Not covered: pools 112 / 113 peg to DIA sUSDS / sUSDe rate feeds (stableswap side, walk
at `maxPegUpdate`); the HDX/USD DIA feed behind the GIGAHDX stHDX adapter; the HDX / BNC
reward oracles (UI only).
