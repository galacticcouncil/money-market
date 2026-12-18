// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {HarvestTest} from "./Harvest.t.sol";
import {ExecutionController} from "../src/ExecutionController.sol";
import {CollateralVault} from "../src/CollateralVault.sol";
import {SubLoop} from "../src/SubLoop.sol";
import {Harvester} from "../src/Harvester.sol";
import {JuicerMainDebt} from "../src/JuicerMainDebt.sol";
import {JuicerYieldAccounting} from "../src/JuicerYieldAccounting.sol";
import {RoundingReserveFixture} from "./helpers/RoundingReserveFixture.sol";
import {Artifacts} from "./helpers/Artifacts.t.sol";

/// @notice lane policy, waiting exits and pending source accounting must not
/// freeze unrelated maintenance
contract ReviewFindingsTest is HarvestTest {
    ExecutionController control;
    bytes32 constant ENTRY = keccak256("entry");
    bytes32 constant HARVEST = keccak256("harvest");
    bytes32 constant SERVICE = keccak256("service");
    bytes32 constant UNWIND = keccak256("unwind");
    bytes32 constant QUOTED_HASH = keccak256("quoted block");
    address constant NEWCOMER = address(0xB0B);

    function _enable() private {
        control = ExecutionController(Artifacts.executionController(address(this), 60, 5));
        vm.roll(100);
        vm.setBlockhash(99, QUOTED_HASH);
        control.configureBudget(ENTRY, address(hollar), 5000e18, 1e18);
        control.configureBudget(HARVEST, address(hollar), 150e18, 1e18);
        control.configureBudget(SERVICE, address(eth), 1e18, 1e15);
        control.configureBudget(UNWIND, address(aPrime), 5000e6, 1e6);
        control.configureLimit(address(loop), address(hollar), address(aPrime), ENTRY, 10e18, 2500e18);
        control.configureLimit(address(vault), address(hollar), address(eth), HARVEST, 1e18, 100e18);
        control.configureLimit(address(vault.mainDebt()), address(eth), address(hollar), SERVICE, 1, 1e18);
        control.configureLimit(address(loop), address(aPrime), address(hollar), UNWIND, 1, 2500e6);
        control.configurePrice(control.lane(address(loop), address(hollar), address(aPrime)), 10, false);
        control.configurePrice(control.lane(address(vault), address(hollar), address(eth)), 10, false);
        control.configurePrice(control.lane(address(vault.mainDebt()), address(eth), address(hollar)), 10, false);
        control.configurePrice(control.lane(address(loop), address(aPrime), address(hollar)), 10, true);
        control.configureAction(address(vault), CollateralVault.rebalance.selector, true);
        control.configureAction(address(loop), SubLoop.pokeBorrow.selector, true);
        control.configureAction(address(loop), SubLoop.pokeRepay.selector, true);
        control.configureAction(address(harvester), Harvester.harvest.selector, true);
        loop.setExecutionController(address(control));
        vault.setExecutionController(address(control));
        harvester.setExecutionController(address(control));
    }

    /// @dev as the keeper quotes a harvest: the HOLLAR legs at the surplus and a standing quote on every
    /// configured servicing lane without a fill (an unconfigured lane stays blocked)
    function _quotes(address target, bytes memory data) private returns (ExecutionController.Quote[] memory quotes) {
        (bytes memory result, ExecutionController.Trade[] memory fills) = control.preview(target, data);
        bool harvest = target == address(harvester);
        uint256 n = harvest ? harvester.vaultCount() : 0;
        bytes32[] memory service = new bytes32[](n);
        uint128[] memory least = new uint128[](n);
        uint256 extra;
        for (uint256 j; j < n; ++j) {
            CollateralVault v = CollateralVault(harvester.vaults(j));
            service[j] = control.lane(address(v.mainDebt()), address(eth), address(hollar));
            (, least[j],) = control.limits(service[j]);
            for (uint256 i; i < fills.length; ++i) if (fills[i].lane == service[j]) least[j] = 0;
            if (least[j] != 0) ++extra;
        }
        uint256 sold;
        for (uint256 i; i < fills.length; ++i) {
            bool servicing;
            for (uint256 j; j < n; ++j) if (fills[i].lane == service[j]) servicing = true;
            if (!servicing) sold += fills[i].amountIn;
        }
        uint256 surplus = harvest ? abi.decode(result, (uint256)) : 0;
        quotes = new ExecutionController.Quote[](fills.length + extra);
        for (uint256 i; i < fills.length; ++i) {
            (uint256 amountIn, uint256 minOut) = (fills[i].amountIn, fills[i].amountOut * 9998 / 10000);
            bool servicing;
            for (uint256 j; j < n; ++j) if (fills[i].lane == service[j]) servicing = true;
            if (!servicing && surplus > sold) (amountIn, minOut) = (amountIn * surplus / sold, minOut * surplus / sold);
            quotes[i] = ExecutionController.Quote(fills[i].lane, amountIn, minOut);
        }
        uint256 k = fills.length;
        for (uint256 j; j < n; ++j) {
            if (least[j] != 0) quotes[k++] = ExecutionController.Quote(service[j], least[j], uint256(least[j]) * 3000);
        }
    }

    function _execute(address target, bytes memory data) private returns (bytes memory) {
        vm.roll(block.number + 1);
        vm.setBlockhash(block.number - 1, QUOTED_HASH);
        ExecutionController.Quote[] memory quotes = _quotes(target, data);
        return control.execute(target, data, block.number - 1, QUOTED_HASH, block.timestamp + 60, quotes);
    }

    function _deposit(CollateralVault target, uint256 amount) private {
        eth.mint(address(this), amount);
        eth.approve(address(target), amount);
        target.deposit(amount, address(this));
    }

    function _ledger(CollateralVault target) private view returns (JuicerMainDebt) {
        return JuicerMainDebt(address(target.mainDebt()));
    }

    function _secondVault() private returns (CollateralVault second) {
        second = CollateralVault(Artifacts.proxy(Artifacts.collateralVault(),
            abi.encodeCall(CollateralVault.initialize, ("Second ETH", "jETH2", address(eth), address(pool),
                address(loop), address(swapper), address(hollar), address(synth), address(aEth),
                address(hollarDebt), 1000e18, address(this)))));
        synth.grantRole(synth.MINTER_ROLE(), address(second));
        RoundingReserveFixture.fund(second);
        loop.registerVault(address(second));
        second.setCompoundSlippageBps(100);
        second.setFeeController(address(fees));
        harvester.addVault(address(second));
        fees.registerVault(address(second), address(harvester));
    }

    /// two ramped vaults with carry and accrued main interest; the second
    /// vault's servicing lane is not configured
    function _twoVaultsWithoutService() private returns (CollateralVault second) {
        second = _secondVault();
        _deposit(vault, 1e18);
        _deposit(second, 1e18);
        vault.rebalance();
        second.rebalance();
        for (uint256 i; i < 40; ++i) loop.pokeBorrow();
        aPrime.mint(address(loop), aPrime.balanceOf(address(loop)) / 10);
        hollarDebt.mint(address(vault), 1e18);
        hollarDebt.mint(address(second), 1e18);
        _enable();
        second.setExecutionController(address(control));
        control.configureLimit(address(second), address(hollar), address(eth), HARVEST, 1e18, 100e18);
        control.configurePrice(control.lane(address(second), address(hollar), address(eth)), 10, false);
        vm.warp(block.timestamp + 2 hours);
    }

    // interest below the service lane minimum is paid from the harvest's HOLLAR, with no minimum sale
    function test_reviewSubMinimumInterestIsPaidFromHollar() public {
        _depositAndRamp();
        aPrime.mint(address(loop), aPrime.balanceOf(address(loop)) / 10);
        hollarDebt.mint(address(vault), 1e18);
        _enable();
        // about three dollars of ETH: the old path sold all of it for one HOLLAR of interest
        control.configureLimit(address(vault.mainDebt()), address(eth), address(hollar), SERVICE, 1e15, 1e18);
        uint256 harvested = abi.decode(
            _execute(address(harvester), abi.encodeCall(Harvester.harvest, (new uint256[](1)))), (uint256));
        assertGt(harvested, 0);
        assertEq(_ledger(vault).interestOf(0), 0, "interest serviced");
        (,, uint256 cash) = _ledger(vault).activePosition();
        assertEq(cash, 0, "exactly the interest: no surplus parked as active cash");
    }

    // one vault's closed service lane must not roll back every vault's harvest
    function test_reviewMissingServiceLaneSkipsOnlyThatVault() public {
        CollateralVault second = _twoVaultsWithoutService();
        uint256 sourceShares = loop.sharesOf(address(second));
        _execute(address(harvester), abi.encodeCall(Harvester.harvest, (new uint256[](2))));
        assertEq(_ledger(vault).interestOf(0), 0, "the healthy vault is harvested and serviced");
        assertEq(_ledger(second).interestOf(0), 1e18, "the blocked vault waits");
        assertEq(loop.sharesOf(address(second)), sourceShares, "its owned yield stays invested");
    }

    // a parked donation cannot route around the skipped vault's lane either
    function test_reviewDonationCannotForceABlockedServiceSale() public {
        CollateralVault second = _twoVaultsWithoutService();
        hollar.mint(address(harvester), 20e18);
        _execute(address(harvester), abi.encodeCall(Harvester.harvest, (new uint256[](2))));
        assertEq(_ledger(second).interestOf(0), 1e18);
        assertEq(_ledger(vault).interestOf(0), 0);
    }

    // a waiting dust request cannot stop pending collateral from deploying
    function test_reviewWaitingRedeemDoesNotBlockDeployment() public {
        loop.setTranches(1000e18, 10_000_000e6);
        _deposit(vault, 1e18);
        vault.rebalance();
        uint256 debt = hollarDebt.balanceOf(address(vault));
        assertEq(debt, 1000e18);
        vault.requestRedeem(1e9, address(this));
        vault.rebalance();
        assertGt(hollarDebt.balanceOf(address(vault)), debt, "deployment continues");
    }

    // a settled request that is never claimed cannot block deployment forever
    function test_reviewUnclaimedSettledRedeemDoesNotBlockDeployment() public {
        loop.setTranches(1000e18, 10_000_000e6);
        _deposit(vault, 1e18);
        vault.rebalance();
        vault.requestRedeem(vault.balanceOf(address(this)) / 10, address(this));
        vm.warp(block.timestamp + vault.withdrawalDelay());
        vault.startUnwinds(1);
        for (uint256 i; i < 20 && loop.unwindTargetEquity() != 0; ++i) loop.pokeRepay();
        vault.pokeSettle();
        assertEq(vault.queueHead(), vault.queueUnwind(), "settled");
        assertGt(vault.totalQueuedShares(), 0, "but never claimed");
        aPrime.mint(address(loop), 10e6);
        uint256 debt = hollarDebt.balanceOf(address(vault));
        vault.rebalance();
        assertGt(hollarDebt.balanceOf(address(vault)), debt, "deployment continues");
    }

    // budgets never lapse: years on, exits still sell and new risk still fits its credit
    function test_reviewBudgetsNeverLapse() public {
        uint256 shares = _depositAndRamp();
        _enable();
        vault.requestRedeem(shares / 2, address(this));
        vm.warp(block.timestamp + 3 * 365 days);
        vault.startUnwinds(1);
        uint256 target = loop.unwindTargetEquity();
        assertGt(target, 0);
        _execute(address(loop), abi.encodeCall(SubLoop.pokeRepay, ()));
        assertLt(loop.unwindTargetEquity(), target, "the exit keeps selling");
        assertGt(control.available(address(loop), address(hollar), address(aPrime)), 0, "entry is still open");
    }

    // a delever on an unflagged lane falls back to the normal budget
    function test_reviewUnflaggedUnwindLaneStillServesDelever() public {
        _depositAndRamp();
        _enable();
        control.configurePrice(control.lane(address(loop), address(aPrime), address(hollar)), 10, false);
        pool.setPrice(address(prime), 0.99e18);
        loop.deLever();
        assertGt(loop.deleverDebtTarget(), 0);
        uint256 debt = hollarDebt.balanceOf(address(loop));
        _execute(address(loop), abi.encodeCall(SubLoop.pokeRepay, ()));
        assertLt(hollarDebt.balanceOf(address(loop)), debt);
    }

    // an exit whose remaining need is below the lane minimum still completes
    function test_reviewUnwindTailBelowLaneMinimumStillSells() public {
        uint256 shares = _depositAndRamp();
        _enable();
        control.configureLimit(address(loop), address(aPrime), address(hollar), UNWIND, 200e6, 2500e6);
        vault.requestRedeem(shares / 100, address(this));
        vm.warp(block.timestamp + vault.withdrawalDelay());
        vault.startUnwinds(1);
        assertGt(loop.unwindTargetEquity(), 0);
        _execute(address(loop), abi.encodeCall(SubLoop.pokeRepay, ()));
        assertEq(loop.unwindTargetEquity(), 0, "a sub-minimum need sells the lane minimum");
    }

    // unallocated source accounting delays allocation, not share transfers
    function test_reviewPendingSourceAccountingKeepsTransfersAndHarvestLive() public {
        _depositAndRamp();
        aPrime.mint(address(loop), aPrime.balanceOf(address(loop)) / 20);
        vault.sync();
        JuicerYieldAccounting rewards = vault.yieldAccounting();
        uint256 earned = rewards.earnedAssets(address(this));
        assertGt(earned, 0);
        vm.mockCall(address(loop), abi.encodeWithSelector(loop.unwindExecutionCost.selector, address(vault)),
            abi.encode(uint256(1)));
        assertTrue(vault.mainDebt().pendingSourceAccounting());
        vault.transfer(NEWCOMER, vault.balanceOf(address(this)) / 2);
        assertEq(harvester.harvest(new uint256[](1)), 0, "the pending vault waits; the batch does not revert");
        vm.clearMockedCalls();
        assertApproxEqAbs(rewards.earnedAssets(address(this)), earned, 1e9, "earlier yield stays with the sender");
        assertEq(rewards.earnedAssets(NEWCOMER), 0);
        assertGt(harvester.harvest(new uint256[](1)), 0, "harvest resumes once accounting settles");
        assertGt(rewards.fundedOf(address(this)), 0);
    }

    // new borrowing re-checks the synthetic floor
    function test_reviewRebalanceCannotBorrowAgainstBreachedSyntheticFloor() public {
        loop.setTranches(1000e18, 10_000_000e6);
        _deposit(vault, 1e18);
        vault.rebalance();
        aPrime.mint(address(loop), 300e6);
        hollarDebt.mint(address(vault), 100e18);
        assertLt(vault.syntheticSupplied() * vault.synthLtBps() / 1e4, hollarDebt.balanceOf(address(vault)));
        vm.expectRevert(CollateralVault.PrincipalNotFloored.selector);
        vault.rebalance();
        vault.maintainPeg();
        vault.rebalance();
        assertGt(hollarDebt.balanceOf(address(vault)), 1100e18, "borrowing resumes once the floor is restored");
    }

    // a slice below the entry lane minimum waits instead of reverting
    function test_reviewSubMinimumDeploymentWaitsWithoutReverting() public {
        _enable();
        _deposit(vault, 1e18);
        _execute(address(vault), abi.encodeCall(CollateralVault.rebalance, ()));
        assertEq(vault.reinvestAssets(), 0);
        _deposit(vault, 1e15);
        vm.roll(block.number + 1);
        uint256 debt = hollarDebt.balanceOf(address(vault));
        (bytes memory result,) = control.preview(address(vault), abi.encodeCall(CollateralVault.rebalance, ()));
        assertEq(abi.decode(result, (uint256)), 0, "a sub-minimum slice waits");
        assertEq(hollarDebt.balanceOf(address(vault)), debt);
        assertEq(vault.reinvestAssets(), 1e15);
    }
}
