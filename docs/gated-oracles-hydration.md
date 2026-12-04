# GatedOracles — DIA feeds behind a write-time check

Every DIA price the money market reads goes through a `GatedOracle`
(`contracts/GatedOracle.sol`): a `CheckedOracle` whose prices come from the DIA adapter
instead of a pusher. Today a DIA print reaches `AaveOracle` unbounded; with the gate it
has to agree with Hydration's own market before it is stored.

- `poke()` (permissionless) copies the DIA adapter's latest round if it is newer than the
  last one copied, not in the future, and within `maxDiffBps` of the check feed.
  Otherwise it reverts and the last accepted price stays.
- The check feed only vetoes. Every stored price is a DIA price (or an owner push), so a
  pool EMA can never author or drag the reported price, unlike `ClampedOracle`.
- Fail-closed like `CheckedOracle`: no usable check price, no update. Owner (aave manager)
  keeps `setPriceUnchecked`, `setCheckOracle`, `setMaxDiffBps`, `setSource`,
  `setThresholdAdmin`.
- `thresholdAdmin` = the TC emergency admin `0xaa7e0…0aa7e1` (runtime
  `EmergencyAdminAccount`, via `dispatcher.dispatchAsEmergencyAdmin`, TC majority): may
  set `maxDiffBps` (0–10000) and nothing else, so a band can be retuned without a
  referendum.
- No staleness cutoff: a round older than the last one copied (or future-dated) is
  refused, but the stored price is served however old it is. A read-time max-age would
  revert or zero the price, and with no AaveOracle fallback that blocks borrows,
  withdrawals and liquidations on the asset and the 10044 peg (`MissingTargetPegOracle`).
- Reads are a plain storage load, so a keeper has to poke:
  `scripts/gated-oracle-keeper/` (`PRIVATE_KEY`, `RPC`, `ORACLES`; Dockerfile included), which also logs every round the
  gate refuses — that log is the divergence alert.

## Feeds (pinned in `tasks/misc/deploy-gated-oracles-hydration.ts`)

| Gated | DIA adapter | Check feed (10-min EMA, routed) | Band |
|---|---|---|---|
| USDC/USD | `0x1771…b954` | USDT(10)→USDC(22) | 300 |
| USDT/USD | `0x8b0D…268d5B` | USDC(22)→USDT(10) | 300 |
| WBTC/USD | `0xeDD9…a04f` | USDT→tBTC(1000765) ¹ | 500 |
| DOT/USD | `0xFBCa…6702` | USDT→DOT(5) | 500 |
| tBTC/USD | `0xe5Ac…D9c1` | USDT→tBTC | 500 |
| ETH/USD | `0x1AF5…594b` | USDT→ETH(34) | 500 |
| PAXG/USD | `0x8fB6…c105` | USDT→PAXG(39) | 500 |
| SOL/USD | `0x2FAA…0D2C` | USDT→SOL(1000752) | 500 |
| EUR/USD | `0xaa47…575c` | aEURC→HOLLAR via 2-Pool-HEURC ² | 300 |
| HYPE/USD | `0xa2F5…17a7` | USDT→HYPE(1001355) | 500 |
| ZEC/USD | `0xD76F…081c6e` | USDT→ZEC(1001357) | 500 |
| NEAR/USD | `0x645b…843E` | USDT→NEAR(1001358) | 500 |

¹ asset 19 has no arbed pool on Hydration (trades ~−22 % vs DIA), so WBTC is checked against tBTC.
² 10-min stableswap EMAs aEURC(1044)/share(10044) × share/HOLLAR(222), multiplied by a `USDOracleAdapter` (`EUR-CHECK-USDOracleAdapter`); DIA vs this over the backtest: max 101 bps. Caveat: pool 10044 pegs aEURC to the EUR feed (`maxPegUpdate` 3333 perbill/block), so the reference partly echoes the feed it checks: a sudden bad print is refused, a compromised feed walking slowly is bounded only by the peg rate and arbitrage.

Consumers moved by `tasks/proposals/dia-gated-oracles.ts` (Root, one batch):

- `AaveOracle.setAssetSources` for USDC, USDC.wh, USDT, USDT.wh, WBTC, DOT, tBTC, ETH, PAXG,
  SOL, EURC, HYPE, ZEC, NEAR → their GatedOracle;
- vDOT, 2-Pool-GDOT, 2-Pool-GETH, 3-Pool, 2-Pool-GSOL, 2-Pool-HEURC, wstETH, jitoSOL →
  new `USDOracleAdapter`s with the same asset leg and the GatedOracle as the USD leg
  (the live adapters multiply by the raw DIA feed);
- `stableswap.updateAssetPegSource(10044, aEURC, MMOracle(gated EUR/USD))` — pool 10044
  pegs to the DIA EUR/USD feed directly today.

## Anchor and band

Backtest: DIA adapter vs EMA precompile read at the same block, every 2,000 blocks from
2026-09-28 to 2026-12-04 (1,301 samples) and every 150 blocks for the last 7 days (1,801
samples), excluding 3 Dec 06:07–23:22 UTC when DIA wrote nothing. Absolute
deviation, bps:

| | 10-min EMA max (60 d / 7 d) | day EMA max (60 d) | 10-min rejects at band |
|---|---|---|---|
| USDC / USDT | 42 / 35, 90 / 25 | 47, 82 | 0 |
| WBTC (tBTC check) | 164 / 316 | 710 | 0 |
| DOT | 416 / 347 | 1047 | 0 |
| tBTC | 334 / 303 | 727 | 0 |
| ETH | 162 / 430 | 713 | 0 |
| PAXG | 166 / 136 | 376 | 0 |
| SOL | 192 / 434 | 696 | 0 |
| HYPE / ZEC / NEAR | 278 / 200 / 234 | 1417 / 1474 / 1152 | 0 |

- **10-min, not day.** The window includes ETH 2,414 → 1,601. The day EMA lags a fast
  market by 7–15 %, so a day-anchored gate would either freeze prices for hours in every
  sell-off or need a band so wide that a bad DIA print could still move a price 15 %.
- **A cheaper anchor is acceptable here** because the anchor cannot author a price: moving
  the 10-min EMA only freezes the stored price, and only while the pool is held off
  against arbitrage. A bad DIA print has to land within 5 % of the pool to get through.
- **Routes.** USDT routes, not HOLLAR: the HOLLAR→SOL route reads ~−23 %, HOLLAR adds its
  own wobble, and USDT↔USDC cross-checks the stables against each other.

## Rollout

1. `npx hardhat deploy-gated-oracles-hydration --network hydration` (whitelisted deployer).
2. Start the keeper; every oracle should poke within a DIA update interval.
3. Build and submit `dia-gated-oracles`; dry-run must show `AssetSourceUpdated` for all
   22 reserves and the 10044 peg update.
4. Update `markets/hydration` `ChainlinkAggregator` / `USDOracleAdapter` with the
   deployed addresses.

Not covered: pools 112 / 113 peg to DIA sUSDS / sUSDe rate feeds (stableswap side, walk
at `maxPegUpdate`); the HDX/USD DIA feed behind the GIGAHDX stHDX adapter; the HDX / BNC
reward oracles (UI only).
