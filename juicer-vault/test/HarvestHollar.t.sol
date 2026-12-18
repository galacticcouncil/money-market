// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {HarvestTest} from "./Harvest.t.sol";
import {Harvester} from "../src/Harvester.sol";
import {JuicerMainDebt} from "../src/JuicerMainDebt.sol";
import {ISwapper} from "../src/interfaces/ISwapper.sol";
import {Artifacts} from "./helpers/Artifacts.t.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

/// @notice the loop pays harvests in HOLLAR (free cash, then a borrow bounded by deployHfFloor) and keeps
/// its PRIME; the vault pays Main interest from that HOLLAR and swaps only the rest into collateral
contract HarvestHollarTest is HarvestTest {
    uint256 constant WAD = 1e18;

    function _account() internal view returns (uint256 coll8, uint256 debt8, uint256 lt) {
        (coll8, debt8,, lt,,) = pool.getUserAccountData(address(loop));
    }

    function _yield(uint256 divisor) internal {
        aPrime.mint(address(loop), aPrime.balanceOf(address(loop)) / divisor);
    }

    function test_harvestTokenIsHollar() public view {
        assertEq(loop.harvestToken(), address(hollar));
        assertEq(address(harvester.harvestToken()), address(hollar));
        assertEq(address(harvester.prime()), address(prime), "the fee binding still reads the loop's prime");
    }

    function test_harvestBorrowsHollarAndKeepsPrime() public {
        _depositAndRamp();
        _yield(20);
        uint256 primeBefore = aPrime.balanceOf(address(loop));
        uint256 debtBefore = hollarDebt.balanceOf(address(loop));
        uint256 preview = loop.previewHarvest(loop.harvestCapacity());
        uint256 assets = vault.totalAssets();
        assertGt(preview, 0);

        uint256 surplus = harvester.harvest(new uint256[](1));

        assertEq(surplus, preview, "the preview is what the loop pays");
        assertEq(aPrime.balanceOf(address(loop)), primeBefore, "the PRIME position stays");
        assertEq(hollarDebt.balanceOf(address(loop)) - debtBefore, surplus, "no idle cash: all borrowed");
        assertEq(hollar.balanceOf(address(harvester)), 0);
        assertEq(hollar.balanceOf(address(loop)), 0);
        assertGt(vault.totalAssets(), assets, "compounded into collateral");
        assertGe(loop.healthFactor(), loop.deployHfFloor() - 1e12, "the borrow kept the deploy floor");
    }

    function test_freeCashGoesFirstThenTheBorrow() public {
        _depositAndRamp();
        _yield(20);
        uint256 idle = 50e18;
        hollar.mint(address(loop), idle);
        uint256 debtBefore = hollarDebt.balanceOf(address(loop));

        uint256 surplus = harvester.harvest(new uint256[](1));

        assertGt(surplus, idle);
        assertEq(hollar.balanceOf(address(loop)), 0, "free cash spent first");
        assertEq(hollarDebt.balanceOf(address(loop)) - debtBefore, surplus - idle, "only the rest is borrowed");
    }

    function test_freeCashAloneServesASmallHarvest() public {
        _depositAndRamp();
        uint256 basis = loop.principalEquity() + loop.executionCostReserve();
        uint256 equity = loop.totalEquity() * 1e10;
        // enough cash to clear the reservations and the threshold
        uint256 idle = (basis > equity ? basis - equity : 0) + basis / 50;
        hollar.mint(address(loop), idle);
        uint256 debtBefore = hollarDebt.balanceOf(address(loop));
        uint256 surplus = harvester.harvest(new uint256[](1));
        assertGt(surplus, 0);
        assertLe(surplus, idle);
        assertEq(hollarDebt.balanceOf(address(loop)), debtBefore, "no borrow while cash covers it");
    }

    function test_capacityRespectsTheDeployFloorUnderBorrowMath() public {
        _depositAndRamp();
        // a big gain: the floor, not the surplus, binds
        _yield(4);
        (uint256 coll8, uint256 debt8, uint256 lt) = _account();
        uint256 floor = loop.deployHfFloor();
        uint256 borrowable = (coll8 * lt * WAD / (floor * 10_000) - debt8) * 1e10;
        uint256 surplus = loop.totalEquity() * 1e10 - loop.principalEquity() - loop.executionCostReserve();
        assertLt(borrowable, surplus, "the floor binds");
        uint256 equity = loop.totalEquity() * 1e10;
        uint256 shares = loop.totalShares();
        assertApproxEqAbs(loop.previewHarvest(shares), borrowable, 1e10);

        harvester.harvest(new uint256[](1));

        assertApproxEqRel(loop.healthFactor(), floor, 1e12, "lands on the floor");
        assertGe(loop.healthFactor(), floor - 1e10);
        // withdrawing the same value would have left more HF: borrowing costs 1/lt·floor more per unit
        uint256 withdrawable = (coll8 - debt8 * floor * 10_000 / (lt * WAD)) * 1e10;
        assertGt(withdrawable, borrowable);
        assertLt(loop.totalEquity() * 1e10, equity);
    }

    function test_noBorrowAtTheFloor() public {
        _depositAndRamp();
        // a 20% PRIME gain, then debt up to the floor: equity clears the basis, but no borrow fits
        pool.setPrice(address(prime), 1.2e18);
        (uint256 coll8, uint256 debt8, uint256 lt) = _account();
        uint256 max8 = coll8 * lt * WAD / (loop.deployHfFloor() * 10_000);
        hollarDebt.mint(address(loop), (max8 - debt8) * 1e10);
        assertGt(loop.totalEquity() * 1e10, loop.principalEquity() + loop.executionCostReserve() + 100e18);
        assertEq(loop.harvestCapacity(), 0, "no free cash and no borrow room");
        assertEq(harvester.harvest(new uint256[](1)), 0);
        // free cash alone is harvestable at the floor
        hollar.mint(address(loop), 30e18);
        assertGt(loop.harvestCapacity(), 0);
        uint256 debt = hollarDebt.balanceOf(address(loop));
        assertApproxEqAbs(harvester.harvest(new uint256[](1)), 30e18, 1e10, "the equity's USD8 precision");
        assertEq(hollarDebt.balanceOf(address(loop)), debt, "paid from cash");
    }

    function test_reservedHollarIsNeverSpent() public {
        uint256 shares = _depositAndRamp();
        // small slices keep the unwind open across pokes
        loop.setTranches(10_000_000e18, 100e6);
        uint256 reqId = vault.requestRedeem(shares / 2, address(this));
        vm.warp(vm.getBlockTimestamp() + vault.withdrawalDelay());
        vault.startUnwinds(100);
        // one unwind round: some HOLLAR credited to the vault, unpulled
        for (uint256 i; i < 3 && loop.reservedFreed() == 0; ++i) loop.pokeRepay();
        uint256 reserved = loop.reservedFreed();
        assertGt(reserved, 0, "freed HOLLAR waits for the vault");
        uint256 target = loop.unwindTargetEquity();
        assertGt(target, 0, "unwind still open");
        // stray cash during an unwind belongs to the spiral, not to the harvest
        hollar.mint(address(loop), 7e18);
        _yield(20);
        uint256 cash = hollar.balanceOf(address(loop));
        uint256 debtBefore = hollarDebt.balanceOf(address(loop));

        uint256 surplus = harvester.harvest(new uint256[](1));

        assertGt(surplus, 0);
        assertEq(hollar.balanceOf(address(loop)), cash, "neither reserved nor spiral cash moved");
        assertEq(loop.reservedFreed(), reserved);
        assertEq(hollarDebt.balanceOf(address(loop)) - debtBefore, surplus, "all of it borrowed");
        assertGe(loop.unwindTargetEquity(), target, "the in-flight equity untouched");
        vault.pokeSettle();
        assertEq(vault.availableHollar(), 0);
        reqId;
    }

    function test_safetyDeleverKeepsItsCash() public {
        _depositAndRamp();
        // a safety target set on a dip, then the price recovers before a poke drops it
        pool.setPrice(address(prime), 0.95e18);
        loop.deLever();
        assertGt(loop.deleverDebtTarget(), 0);
        pool.setPrice(address(prime), 1.1e18);
        hollar.mint(address(loop), 10e18);
        uint256 debtBefore = hollarDebt.balanceOf(address(loop));
        uint256 surplus = harvester.harvest(new uint256[](1));
        assertGt(surplus, 10e18);
        assertEq(hollar.balanceOf(address(loop)), 10e18, "the de-lever's cash stays");
        assertEq(hollarDebt.balanceOf(address(loop)) - debtBefore, surplus, "all of it borrowed");
        assertGe(loop.healthFactor(), loop.deployHfFloor() - 1e10);
    }

    function test_sharesBurnAtThePreHarvestNav() public {
        _depositAndRamp();
        _yield(20);
        uint256 total = loop.totalShares();
        uint256 equity18 = loop.totalEquity() * 1e10;
        uint256 navBefore = equity18 * WAD / total;
        uint256 held = loop.sharesOf(address(vault));

        uint256 surplus = harvester.harvest(new uint256[](1));

        uint256 burned = held - loop.sharesOf(address(vault));
        assertEq(burned, total - loop.totalShares());
        assertApproxEqAbs(burned, surplus * total / equity18, 1, "burned at the NAV before the borrow");
        uint256 navAfter = loop.totalEquity() * 1e10 * WAD / loop.totalShares();
        assertApproxEqRel(navAfter, navBefore, 1e9, "the remaining shares keep their price");
        assertEq(vault.loopShares(), loop.sharesOf(address(vault)));
    }

    function test_interestIsPaidFromHollarWithoutACollateralSale() public {
        _depositAndRamp();
        JuicerMainDebt buffer = JuicerMainDebt(address(vault.mainDebt()));
        hollarDebt.mint(address(vault), 25e18);
        vault.maintainPeg();
        _yield(20);
        uint256 due = buffer.interestOf(0);
        assertEq(due, 25e18);
        // no collateral → HOLLAR leg at all
        vm.expectCall(address(swapper), abi.encodeWithSelector(ISwapper.sell.selector, address(eth)), 0);
        uint256 surplus = harvester.harvest(new uint256[](1));
        assertGt(surplus, due);
        assertEq(buffer.interestOf(0), 0, "interest paid");
        assertEq(buffer.ownedCash(), 0, "exactly the interest, nothing parked as cash");
        assertEq(hollar.balanceOf(address(vault)), 0);
        assertEq(hollar.balanceOf(address(buffer)), 0);
    }

    function test_onlyTheRemainderIsSold() public {
        _depositAndRamp();
        hollarDebt.mint(address(vault), 25e18);
        vault.maintainPeg();
        _yield(20);
        uint256 amount = loop.previewHarvest(loop.harvestCapacity());
        // 25 HOLLAR interest out of service; the rest is sold at no worse than the oracle less 1%
        vm.expectCall(address(swapper), abi.encodeCall(ISwapper.sell, (address(hollar), address(eth), amount - 25e18,
            (amount - 25e18) * 1e18 / 3000e18 * 9900 / 10_000, "")));
        uint256 assets = vault.totalAssets();
        harvester.harvest(new uint256[](1));
        uint256 out = (amount - 25e18) * 1e18 / 3000e18;
        uint256 fee = fees.claimableProtocolFees(address(eth));
        assertApproxEqRel(fee, amount * 500 / 10_000 * 1e18 / 3000e18, 1e12, "the fee is 5% of the gross HOLLAR's value");
        assertEq(vault.totalAssets() - assets, out - fee);
    }

    function test_insufficientHarvestPaysWhatItCanAndSellsNothing() public {
        _depositAndRamp();
        JuicerMainDebt buffer = JuicerMainDebt(address(vault.mainDebt()));
        hollarDebt.mint(address(vault), 10_000e18);
        vault.maintainPeg();
        _yield(20);
        uint256 amount = loop.previewHarvest(loop.harvestCapacity());
        uint256 assets = vault.totalAssets();
        uint256 due = buffer.interestOf(0);
        harvester.harvest(new uint256[](1));
        uint256 fee = fees.claimableProtocolFees(address(eth)) * 3000;
        assertApproxEqRel(fee, amount * 500 / 10_000, 1e12, "the fee alone is sold");
        assertApproxEqAbs(due - buffer.interestOf(0), amount - fee, 3000, "everything but the fee services interest");
        assertEq(vault.totalAssets(), assets, "no collateral for the holders, none taken from them");
    }

    /// value parity: the same yield in HOLLAR and in PRIME (both $1, no friction) pays the same fee,
    /// the same interest and leaves the same collateral and reward shares
    function test_feeSplitAndInterestMatchThePrimePath() public {
        _depositAndRamp();
        hollarDebt.mint(address(vault), 25e18);
        vault.maintainPeg();
        _yield(20);
        JuicerMainDebt buffer = JuicerMainDebt(address(vault.mainDebt()));
        uint256 burned = loop.harvestCapacity();
        uint256 weight = vault.sync();
        if (weight < burned) burned = weight;
        // a whole number of PRIME base units, so both inputs carry the same value
        uint256 amount = loop.previewHarvest(burned) / 1e12 * 1e12;
        uint256 snap = vm.snapshotState();
        uint256[6] memory h = _compoundAs(address(hollar), burned, amount, buffer);
        vm.revertToState(snap);
        uint256[6] memory p = _compoundAs(address(prime), burned, amount / 1e12, buffer);
        assertEq(h[4], p[4], "the same interest paid");
        assertApproxEqAbs(h[0], p[0], 1e6, "the same fee in collateral");
        // the PRIME path pads its collateral sale by the slippage allowance and parks the excess as Main cash
        assertApproxEqAbs(h[1] * 3000 + h[3], p[1] * 3000 + p[3], 1e13, "the same value for the holders");
        assertGt(p[3], 0, "the old path parks cash");
        assertEq(h[3], 0, "the HOLLAR path pays exactly the interest");
        // the old path's padded sale spends more of the reward fund and hands the excess back as source shares
        assertApproxEqRel(h[2], p[2], 1e15, "the same reward shares, within the padding");
        assertGe(h[2], p[2]);
        assertGt(p[5], h[5], "the padding's excess returns as reserved source shares");
    }

    /// the harvest's burn and compound, by the loop and the harvester, with `token` as the input:
    /// [fee, assets, reward shares, Main cash, interest paid, reserved source shares]
    function _compoundAs(address token, uint256 burned, uint256 amount, JuicerMainDebt buffer)
        internal
        returns (uint256[6] memory out)
    {
        uint256 assetsBefore = vault.totalAssets();
        uint256 fundBefore = vault.walletOf(address(vault.yieldAccounting()));
        uint256 cashBefore = buffer.ownedCash();
        uint256 interestBefore = buffer.interestOf(0);
        vm.prank(address(loop));
        vault.burnYieldShares(burned);
        MockERC20(token).mint(address(harvester), amount);
        vm.startPrank(address(harvester));
        MockERC20(token).approve(address(vault), amount);
        vault.compound(token, amount, 0, "");
        vm.stopPrank();
        out[0] = fees.claimableProtocolFees(address(eth));
        out[1] = vault.totalAssets() - assetsBefore;
        out[2] = vault.walletOf(address(vault.yieldAccounting())) - fundBefore;
        out[3] = buffer.ownedCash() - cashBefore;
        out[4] = interestBefore - buffer.interestOf(0);
        out[5] = vault.yieldAccounting().sourceShares();
    }

    function test_primeDonationStillCompounds() public {
        _depositAndRamp();
        JuicerMainDebt buffer = JuicerMainDebt(address(vault.mainDebt()));
        hollarDebt.mint(address(vault), 10e18);
        vault.maintainPeg();
        prime.mint(address(harvester), 300e6);
        uint256 assets = vault.totalAssets();
        vm.startPrank(address(harvester));
        prime.approve(address(vault), 300e6);
        vault.compound(address(prime), 300e6, 0, "");
        vm.stopPrank();
        assertEq(buffer.interestOf(0), 0, "the old path still sells collateral for interest");
        assertEq(fees.claimableProtocolFees(address(eth)), 0.005e18, "5% of 300 PRIME, in collateral");
        assertGt(vault.totalAssets(), assets);
    }

    function test_hollarGiftsParkAndCompound() public {
        _depositAndRamp();
        hollar.mint(address(harvester), 300e18);
        uint256 assets = vault.totalAssets();
        assertTrue(harvester.harvestable());
        harvester.harvest(new uint256[](1));
        assertEq(hollar.balanceOf(address(harvester)), 0);
        assertEq(harvester.totalParkedGifts(), 0);
        assertEq(fees.claimableProtocolFees(address(eth)), 0.005e18, "the harvester's gift pays the fee");
        assertEq(vault.totalAssets() - assets, 0.095e18);
    }

    function test_hollarDonationByOthersPaysNoFee() public {
        _depositAndRamp();
        address donor = address(0xD0);
        hollar.mint(donor, 300e18);
        uint256 assets = vault.totalAssets();
        vm.startPrank(donor);
        hollar.approve(address(vault), 300e18);
        vault.compound(address(hollar), 300e18, 0, "");
        vm.stopPrank();
        assertEq(fees.claimableProtocolFees(address(eth)), 0);
        assertEq(vault.totalAssets() - assets, 0.1e18);
    }

    function test_hollarSaleKeepsTheOracleFloor() public {
        _depositAndRamp();
        _yield(20);
        swapper.setHaircut(101);
        vm.expectRevert(bytes("MockSwapper: minOut"));
        harvester.harvest(new uint256[](1));
        swapper.setHaircut(100);
        harvester.harvest(new uint256[](1));
    }

    function test_aPrimeHarvesterRefusesAHollarLoop() public {
        _depositAndRamp();
        _yield(20);
        Harvester stale = Harvester(Artifacts.harvester(address(loop), address(prime), address(prime), address(this)));
        stale.setFeeController(address(fees));
        stale.addVault(address(vault));
        loop.setHarvester(address(stale));
        fees.registerVault(address(vault), address(stale));
        vm.expectRevert(Harvester.HarvestConfigurationChanged.selector);
        stale.harvest(new uint256[](1));
    }
}
