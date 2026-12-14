// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import "forge-std/Test.sol";

import {GatedOracle} from "../../contracts/GatedOracle.sol";
import {USDOracleAdapter} from "../../contracts/USDOracleAdapter.sol";
import {IGatedOracle} from "../../contracts/interfaces/IGatedOracle.sol";
import {ICheckedOracle} from "../../contracts/interfaces/ICheckedOracle.sol";

import {MockHydraChainlinkOracle} from "./mocks/MockHydraChainlinkOracle.sol";
import {RevertingHydraChainlinkOracle} from "./mocks/RevertingHydraChainlinkOracle.sol";
import {MockRoundSource} from "./mocks/MockRoundSource.sol";
import {DecimalsHydraChainlinkOracle} from "./mocks/DecimalsHydraChainlinkOracle.sol";

contract GatedOracleTest is Test {
    MockHydraChainlinkOracle check;
    MockRoundSource src;
    GatedOracle oracle;

    address owner = address(0xA11CE);
    address keeper = address(0xB0B);
    address stranger = address(0xDEAD);
    address tc = address(0xAA7E1);

    int256 constant P = 2_000e8;
    uint256 constant BAND = 500;

    function setUp() public {
        vm.warp(1_000_000);
        check = new MockHydraChainlinkOracle();
        check.pushAnswer(P);
        src = new MockRoundSource();
        src.set(P, block.timestamp - 60);
        oracle = _deploy(address(check), BAND);
    }

    function _deploy(address checkFeed, uint256 band) internal returns (GatedOracle) {
        return new GatedOracle("TEST/USD", 1, owner, address(src), checkFeed, band, tc);
    }

    /// @dev the source publishes a new round `dt` seconds after its last one.
    function _round(int256 price, uint256 dt) internal {
        uint256 t = src.updatedAt() + dt;
        if (t > block.timestamp) vm.warp(t);
        src.set(price, t);
    }

    function _bps(int256 base, int256 bps) internal pure returns (int256) {
        return (base * (10_000 + bps)) / 10_000;
    }

    // ---------------------------------------------------------------------
    // construction
    // ---------------------------------------------------------------------

    function testConstructorCopiesSourceRound() public view {
        assertEq(oracle.latestAnswer(), P);
        assertEq(oracle.source(), address(src));
        assertEq(oracle.sourceUpdatedAt(), src.updatedAt());
        assertEq(oracle.pusher(), address(0));
        assertEq(oracle.checkOracle(), address(check));
        assertEq(oracle.maxDiffBps(), BAND);
        assertEq(oracle.owner(), owner);
        assertEq(oracle.thresholdAdmin(), tc);
    }

    function testConstructorRejectsZeroSource() public {
        vm.expectRevert(IGatedOracle.InvalidSource.selector);
        new GatedOracle("TEST/USD", 1, owner, address(0), address(check), BAND, tc);
    }

    function testConstructorRejectsSourceDecimals() public {
        src.setDecimals(18);
        vm.expectRevert(IGatedOracle.InvalidSource.selector);
        _deploy(address(check), BAND);
    }

    function testConstructorRejectsDeadSource() public {
        src.setBroken(true);
        vm.expectRevert(IGatedOracle.SourceUnavailable.selector);
        _deploy(address(check), BAND);
    }

    function testConstructorRejectsNonPositiveSource() public {
        src.set(0, block.timestamp);
        vm.expectRevert(IGatedOracle.SourceUnavailable.selector);
        _deploy(address(check), BAND);
    }

    function testConstructorRejectsOutOfBandSeed() public {
        int256 price = _bps(P, -501);
        src.set(price, block.timestamp);
        vm.expectRevert(
            abi.encodeWithSelector(ICheckedOracle.PriceDeviationTooLarge.selector, price, P, 501, BAND)
        );
        _deploy(address(check), BAND);
    }

    function testConstructorAcceptsSeedAtBandEdge() public {
        int256 price = _bps(P, 500);
        src.set(price, block.timestamp);
        GatedOracle atEdge = _deploy(address(check), BAND);
        assertEq(atEdge.latestAnswer(), price);
        assertEq(atEdge.sourceUpdatedAt(), block.timestamp);
        assertEq(atEdge.latestRound(), 1);
    }

    function testConstructorRejectsFutureSeedWithOrWithoutCheck() public {
        uint256 lead = oracle.MAX_SOURCE_LEAD();
        uint256 future = block.timestamp + lead + 1;
        src.set(P, future);
        bytes memory err = abi.encodeWithSelector(
            IGatedOracle.FutureSourceRound.selector, future, block.timestamp
        );
        vm.expectRevert(err);
        _deploy(address(check), BAND);
        vm.expectRevert(err);
        _deploy(address(0), BAND);

        src.set(P, block.timestamp + lead);
        assertEq(_deploy(address(check), BAND).sourceUpdatedAt(), block.timestamp + lead);
    }

    function testAssetCheckUsesAcceptedUsdtUsdDuringDepeg() public {
        MockRoundSource usdtSource = new MockRoundSource();
        MockHydraChainlinkOracle usdcPerUsdt = new MockHydraChainlinkOracle();
        usdtSource.set(1e8, block.timestamp - 1);
        usdcPerUsdt.pushAnswer(1e8);
        GatedOracle usdt = new GatedOracle(
            "USDT/USD", 1, owner, address(usdtSource), address(usdcPerUsdt), 300, tc
        );
        MockHydraChainlinkOracle usdtPerAsset = new MockHydraChainlinkOracle();
        usdtPerAsset.pushAnswer(P);
        USDOracleAdapter usdCheck = new USDOracleAdapter(address(usdtPerAsset), address(usdt));
        GatedOracle asset = _deploy(address(usdCheck), BAND);

        usdcPerUsdt.pushAnswer(94e6);
        usdtSource.set(94e6, block.timestamp);
        usdt.poke();
        usdtPerAsset.pushAnswer(P * 100 / 94);
        src.set(P, block.timestamp);
        assertApproxEqAbs(usdCheck.latestAnswer(), P, 1);
        assertEq(asset.poke(), P);

        vm.warp(block.timestamp + 1);
        usdtSource.set(1e8, block.timestamp);
        (bool ok, , , ) = usdt.previewPoke();
        assertFalse(ok);
        assertApproxEqAbs(usdCheck.latestAnswer(), P, 1);
    }

    // ---------------------------------------------------------------------
    // poke
    // ---------------------------------------------------------------------

    function testAnyoneCanPokeNewerRoundInBand() public {
        int256 next = _bps(P, 300);
        _round(next, 120);

        vm.expectEmit(true, false, false, true, address(oracle));
        emit IGatedOracle.Poked(2, next, src.updatedAt());
        vm.prank(stranger);
        assertEq(oracle.poke(), next);

        assertEq(oracle.latestAnswer(), next);
        assertEq(oracle.latestRound(), 2);
        assertEq(oracle.sourceUpdatedAt(), src.updatedAt());
        assertEq(oracle.latestTimestamp(), block.timestamp);
    }

    function testSameRoundCannotBePokedTwice() public {
        _round(_bps(P, 100), 120);
        oracle.poke();

        uint256 t = src.updatedAt();
        vm.expectRevert(abi.encodeWithSelector(IGatedOracle.StaleSourceRound.selector, t, t));
        oracle.poke();
    }

    function testInitialRoundIsNotNewer() public {
        uint256 t = src.updatedAt();
        vm.expectRevert(abi.encodeWithSelector(IGatedOracle.StaleSourceRound.selector, t, t));
        oracle.poke();
    }

    function testOlderRoundRejected() public {
        uint256 t = src.updatedAt();
        src.set(_bps(P, 100), t - 1);
        vm.expectRevert(abi.encodeWithSelector(IGatedOracle.StaleSourceRound.selector, t - 1, t));
        oracle.poke();
    }

    function testRoundDatedBeyondTheLeadRejected() public {
        uint256 future = block.timestamp + oracle.MAX_SOURCE_LEAD() + 1;
        src.set(_bps(P, 100), future);
        (bool ok, , , ) = oracle.previewPoke();
        assertFalse(ok);
        vm.expectRevert(
            abi.encodeWithSelector(IGatedOracle.FutureSourceRound.selector, future, block.timestamp)
        );
        oracle.poke();
        assertEq(oracle.latestAnswer(), P);
    }

    function testRoundDatedWithinTheLeadAcceptedAtOnce() public {
        uint256 ahead = block.timestamp + 15; // DIA's rounds run up to ~15 s ahead of the block
        src.set(_bps(P, 100), ahead);
        (bool ok, , , ) = oracle.previewPoke();
        assertTrue(ok);
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 100));
        assertEq(oracle.sourceUpdatedAt(), ahead);

        src.set(_bps(P, 120), ahead + 30); // the next round, still ahead of the chain
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 120));
    }

    function testFarFutureRoundCannotLockOutHonestRounds() public {
        src.set(P, type(uint128).max);
        vm.expectRevert();
        oracle.poke();

        _round(_bps(P, 50), 0);
        src.set(_bps(P, 50), block.timestamp);
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 50));
    }

    function testAboveBandRejectedAndPriceHeld() public {
        int256 bad = _bps(P, 501);
        _round(bad, 120);
        vm.expectRevert(
            abi.encodeWithSelector(ICheckedOracle.PriceDeviationTooLarge.selector, bad, P, 501, BAND)
        );
        oracle.poke();
        assertEq(oracle.latestAnswer(), P);
        assertEq(oracle.latestRound(), 1);
    }

    function testBelowBandRejectedAndPriceHeld() public {
        int256 bad = _bps(P, -501);
        _round(bad, 120);
        vm.expectRevert(
            abi.encodeWithSelector(ICheckedOracle.PriceDeviationTooLarge.selector, bad, P, 501, BAND)
        );
        oracle.poke();
        assertEq(oracle.latestAnswer(), P);
    }

    function testBandEdgesAccepted() public {
        _round(_bps(P, 500), 60);
        oracle.poke();
        _round(_bps(P, -500), 60);
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, -500));
    }

    function testAbsurdPriceRejected() public {
        _round(2_000_000_000e8, 60);
        vm.expectRevert();
        oracle.poke();
        assertEq(oracle.latestAnswer(), P);
    }

    function testLaterRoundAcceptedAfterRejectedOne() public {
        _round(_bps(P, 900), 60);
        vm.expectRevert();
        oracle.poke();

        _round(_bps(P, 200), 60);
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 200));
        assertEq(oracle.sourceUpdatedAt(), src.updatedAt());
    }

    function testCheckFeedFollowingTheMarketUnfreezes() public {
        int256 moved = _bps(P, -1_200);
        _round(moved, 60);
        vm.expectRevert();
        oracle.poke();

        check.pushAnswer(_bps(P, -1_000));
        oracle.poke();
        assertEq(oracle.latestAnswer(), moved);
    }

    function testDeadCheckFeedBlocksPoke() public {
        vm.etch(address(check), address(new RevertingHydraChainlinkOracle()).code);
        _round(_bps(P, 100), 60);
        vm.expectRevert(ICheckedOracle.CheckPriceUnavailable.selector);
        oracle.poke();
        assertEq(oracle.latestAnswer(), P);
    }

    function testDeadSourceBlocksPoke() public {
        src.setBroken(true);
        vm.expectRevert(IGatedOracle.SourceUnavailable.selector);
        oracle.poke();
    }

    function testNonPositiveSourceBlocksPoke() public {
        _round(-1, 60);
        vm.expectRevert(IGatedOracle.SourceUnavailable.selector);
        oracle.poke();
        _round(0, 60);
        vm.expectRevert(IGatedOracle.SourceUnavailable.selector);
        oracle.poke();
    }

    function testUncheckedModeMirrorsNewerRounds() public {
        oracle = _deploy(address(0), BAND);
        _round(P * 3, 60);
        oracle.poke();
        assertEq(oracle.latestAnswer(), P * 3);

        vm.expectRevert();
        oracle.poke();
    }

    // ---------------------------------------------------------------------
    // owner paths
    // ---------------------------------------------------------------------

    function testNoPusherByDefault() public {
        vm.prank(keeper);
        vm.expectRevert(ICheckedOracle.NotPriceSetter.selector);
        oracle.setPrice(P);
    }

    function testOwnerSetPriceIsChecked() public {
        vm.prank(owner);
        vm.expectRevert();
        oracle.setPrice(_bps(P, 600));

        vm.prank(owner);
        oracle.setPrice(_bps(P, 100));
        assertEq(oracle.latestAnswer(), _bps(P, 100));
    }

    function testOwnerUncheckedPushThenNewerRoundOverrides() public {
        vm.prank(owner);
        oracle.setPriceUnchecked(P * 2);
        assertEq(oracle.latestAnswer(), P * 2);
        assertEq(oracle.sourceUpdatedAt(), block.timestamp);

        _round(_bps(P, 100), 120);
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 100));
    }

    function testManualPriceCutsOffRoundsPublishedBeforeIt() public {
        // a round DIA published after the last copy but before the correction
        uint256 before = block.timestamp - 30;
        src.set(_bps(P, 100), before);

        vm.prank(owner);
        oracle.setPriceUnchecked(_bps(P, 50));

        vm.expectRevert(abi.encodeWithSelector(IGatedOracle.StaleSourceRound.selector, before, block.timestamp));
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 50));
    }

    function testReviewTraceFutureRoundCantUndoACorrection() public {
        // chain 100, source 105 dated 110, check 100, band 500, owner corrects to 50 at 100
        vm.warp(100);
        check.pushAnswer(100e8);
        src.set(100e8, 90);
        oracle = _deploy(address(check), 500);
        src.set(105e8, 110);

        vm.prank(owner);
        oracle.setPriceUnchecked(50e8);
        assertEq(oracle.voidedSourceAt(), 110);
        assertEq(oracle.sourceUpdatedAt(), 100);

        vm.warp(110);
        (bool ok, , , ) = oracle.previewPoke();
        assertFalse(ok);
        vm.expectRevert(abi.encodeWithSelector(IGatedOracle.VoidedSourceRound.selector, 110));
        oracle.poke();
        assertEq(oracle.latestAnswer(), 50e8);

        // the next real round is copied as usual
        vm.warp(120);
        src.set(101e8, 120);
        oracle.poke();
        assertEq(oracle.latestAnswer(), 101e8);
    }

    function testCheckedCorrectionAlsoVoidsAFutureRound() public {
        uint256 future = block.timestamp + 10;
        src.set(_bps(P, 100), future);
        vm.prank(owner);
        oracle.setPrice(_bps(P, 20));
        assertEq(oracle.voidedSourceAt(), future);
        vm.warp(future);
        vm.expectRevert(abi.encodeWithSelector(IGatedOracle.VoidedSourceRound.selector, future));
        oracle.poke();
    }

    function testAFarFutureRoundAtCorrectionLocksNothingOut() public {
        src.set(_bps(P, 100), type(uint128).max);
        vm.prank(owner);
        oracle.setPriceUnchecked(_bps(P, 10));
        assertEq(oracle.sourceUpdatedAt(), block.timestamp); // cursor not pushed into the future

        vm.warp(block.timestamp + 60);
        src.set(_bps(P, 50), block.timestamp);
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 50));
    }

    function testCorrectionWithAPastVisibleRoundVoidsNothing() public {
        vm.prank(owner);
        oracle.setPriceUnchecked(_bps(P, 10));
        assertEq(oracle.voidedSourceAt(), 0);
    }

    function testCheckedOwnerPriceAlsoSetsTheCutoff() public {
        src.set(_bps(P, 100), block.timestamp - 30);
        vm.prank(owner);
        oracle.setPrice(_bps(P, 20));
        assertEq(oracle.sourceUpdatedAt(), block.timestamp);
        vm.expectRevert();
        oracle.poke();
    }

    function testSetSourceRefusesItself() public {
        vm.prank(owner);
        vm.expectRevert(IGatedOracle.InvalidSource.selector);
        oracle.setSource(address(oracle));
    }

    function testReapplyingTheSourceKeepsTheCursor() public {
        uint256 cursor = oracle.sourceUpdatedAt();
        vm.prank(owner);
        oracle.setSource(address(src));
        assertEq(oracle.sourceUpdatedAt(), cursor);
        vm.expectRevert();
        oracle.poke(); // the consumed round is not replayed
    }

    function testCheckScaledToZeroIsUnavailable() public {
        // an 18-decimal check answering below 1e10 rescales to 0 at 8 decimals
        DecimalsHydraChainlinkOracle tiny = new DecimalsHydraChainlinkOracle(18, 1e9);
        vm.prank(owner);
        oracle.setCheckOracle(address(tiny));
        (bool ok, ) = oracle.checkPrice();
        assertFalse(ok);

        _round(_bps(P, 10), 60);
        vm.expectRevert(ICheckedOracle.CheckPriceUnavailable.selector);
        oracle.poke();
    }

    function testSetSourceResetsBaseline() public {
        MockRoundSource other = new MockRoundSource();
        other.set(_bps(P, 100), block.timestamp - 3_600);

        vm.expectEmit(true, true, false, false, address(oracle));
        emit IGatedOracle.SourceUpdated(address(src), address(other));
        vm.prank(owner);
        oracle.setSource(address(other));

        assertEq(oracle.source(), address(other));
        assertEq(oracle.sourceUpdatedAt(), 0);
        assertEq(oracle.latestAnswer(), P);

        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 100));
        assertEq(oracle.sourceUpdatedAt(), other.updatedAt());
    }

    function testSetSourceValidates() public {
        MockRoundSource other = new MockRoundSource();
        other.set(P, block.timestamp);
        other.setDecimals(6);
        vm.prank(owner);
        vm.expectRevert(IGatedOracle.InvalidSource.selector);
        oracle.setSource(address(other));

        vm.prank(owner);
        vm.expectRevert(IGatedOracle.InvalidSource.selector);
        oracle.setSource(address(0));
    }

    function testOnlyOwnerSetsSource() public {
        vm.prank(stranger);
        vm.expectRevert("Ownable: caller is not the owner");
        oracle.setSource(address(src));
    }

    // ---------------------------------------------------------------------
    // threshold admin
    // ---------------------------------------------------------------------

    function testThresholdAdminWidensBand() public {
        _round(_bps(P, 700), 60);
        vm.expectRevert();
        oracle.poke();

        vm.expectEmit(false, false, false, true, address(oracle));
        emit ICheckedOracle.MaxDiffBpsUpdated(800);
        vm.prank(tc);
        oracle.setMaxDiffBps(800);
        oracle.poke();
        assertEq(oracle.latestAnswer(), _bps(P, 700));
    }

    function testThresholdAdminTightensBand() public {
        vm.prank(tc);
        oracle.setMaxDiffBps(100);
        _round(_bps(P, 200), 60);
        vm.expectRevert();
        oracle.poke();
    }

    function testOwnerStillSetsBand() public {
        vm.prank(owner);
        oracle.setMaxDiffBps(50);
        assertEq(oracle.maxDiffBps(), 50);
    }

    function testThresholdAdminBoundedByMaxBps() public {
        vm.prank(tc);
        vm.expectRevert(ICheckedOracle.InvalidBps.selector);
        oracle.setMaxDiffBps(10_001);
    }

    function testStrangerCannotSetBand() public {
        vm.prank(stranger);
        vm.expectRevert(IGatedOracle.NotThresholdSetter.selector);
        oracle.setMaxDiffBps(9_000);
        assertEq(oracle.maxDiffBps(), BAND);
    }

    function testThresholdAdminHasNoOtherPowers() public {
        vm.startPrank(tc);
        vm.expectRevert("Ownable: caller is not the owner");
        oracle.setCheckOracle(address(0));
        vm.expectRevert("Ownable: caller is not the owner");
        oracle.setSource(address(src));
        vm.expectRevert("Ownable: caller is not the owner");
        oracle.setPriceUnchecked(P * 2);
        vm.expectRevert("Ownable: caller is not the owner");
        oracle.setPusher(tc);
        vm.expectRevert("Ownable: caller is not the owner");
        oracle.setThresholdAdmin(stranger);
        vm.expectRevert(ICheckedOracle.NotPriceSetter.selector);
        oracle.setPrice(P);
        vm.stopPrank();
    }

    function testOwnerRotatesThresholdAdmin() public {
        vm.expectEmit(true, true, false, false, address(oracle));
        emit IGatedOracle.ThresholdAdminUpdated(tc, stranger);
        vm.prank(owner);
        oracle.setThresholdAdmin(stranger);

        vm.prank(tc);
        vm.expectRevert(IGatedOracle.NotThresholdSetter.selector);
        oracle.setMaxDiffBps(100);

        vm.prank(stranger);
        oracle.setMaxDiffBps(100);
        assertEq(oracle.maxDiffBps(), 100);
    }

    // ---------------------------------------------------------------------
    // previewPoke
    // ---------------------------------------------------------------------

    function testPreviewPoke() public {
        (bool ok, int256 price, uint256 updatedAt, uint256 dev) = oracle.previewPoke();
        assertFalse(ok);
        assertEq(price, P);
        assertEq(updatedAt, src.updatedAt());
        assertEq(dev, 0);

        _round(_bps(P, 300), 60);
        (ok, , , dev) = oracle.previewPoke();
        assertTrue(ok);
        assertEq(dev, 300);

        _round(_bps(P, 700), 60);
        (ok, , , dev) = oracle.previewPoke();
        assertFalse(ok);
        assertEq(dev, 700);
    }

    function testPreviewPokeDeadFeeds() public {
        _round(_bps(P, 100), 60);
        vm.etch(address(check), address(new RevertingHydraChainlinkOracle()).code);
        (bool ok, , , ) = oracle.previewPoke();
        assertFalse(ok);

        src.setBroken(true);
        (ok, , , ) = oracle.previewPoke();
        assertFalse(ok);
    }

    // ---------------------------------------------------------------------
    // fuzz
    // ---------------------------------------------------------------------

    function testFuzzPreviewMatchesPoke(int256 price, uint32 dt, int256 checkPrice) public {
        price = bound(price, 1, 1e30);
        checkPrice = bound(checkPrice, 1, 1e30);
        check.pushAnswer(checkPrice);
        uint256 t = src.updatedAt() + dt;
        vm.warp(t > block.timestamp ? t : block.timestamp);
        src.set(price, src.updatedAt() + dt);

        (bool ok, , , ) = oracle.previewPoke();
        try oracle.poke() returns (int256 stored) {
            assertTrue(ok);
            assertEq(stored, price);
            assertEq(oracle.latestAnswer(), price);
        } catch {
            assertFalse(ok);
            assertEq(oracle.latestAnswer(), P);
        }
    }

    function testFuzzSourceCannotLeaveBand(int256 price) public {
        price = bound(price, 1, type(int128).max);
        _round(price, 60);
        try oracle.poke() {} catch {}

        int256 stored = oracle.latestAnswer();
        uint256 diff = uint256(stored > P ? stored - P : P - stored);
        assertLe(diff * 10_000, BAND * uint256(P));
    }
}
