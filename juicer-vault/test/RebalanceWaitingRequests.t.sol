// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test, Vm} from "forge-std/Test.sol";
import {CollateralVault} from "../src/CollateralVault.sol";
import {JuicerMainDebt} from "../src/JuicerMainDebt.sol";
import {RoundingReserveFixture} from "./helpers/RoundingReserveFixture.sol";
import {SubLoop} from "../src/SubLoop.sol";
import {SyntheticToken} from "../src/SyntheticToken.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockPool} from "./mocks/MockPool.sol";
import {DcaDispatch} from "../src/lib/DcaDispatch.sol";
import {MockDispatch} from "./mocks/MockDispatch.sol";
import {Artifacts} from "./helpers/Artifacts.t.sol";

// the mainnet jETH band: max LTV 80%, LT 85%, 500/1000/800 → target 75%, re-lever below 65%, de-lever above 83%
contract RebalanceWaitingRequestsTest is Test {
    event Rebalanced(uint256 ltvBefore, uint256 ltvAfter);
    event UnwindStarted(uint256 indexed requestId, uint256 collateralOwed, uint256 debtShare);

    MockERC20 eth;
    MockERC20 aEth;
    MockERC20 hollar;
    MockERC20 hollarDebt;
    MockERC20 prime;
    MockERC20 aPrime;

    MockPool pool;
    SyntheticToken synth;
    SubLoop loop;
    CollateralVault vault;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        eth = new MockERC20("ETH", "ETH", 18);
        aEth = new MockERC20("aETH", "aETH", 18);
        hollar = new MockERC20("HOLLAR", "HOLLAR", 18);
        hollarDebt = new MockERC20("dHOLLAR", "dHOLLAR", 18);
        prime = new MockERC20("PRIME", "PRIME", 6);
        aPrime = new MockERC20("aPRIME", "aPRIME", 6);
        synth = SyntheticToken(Artifacts.syntheticToken("Juicer Synthetic", "jsHOLLAR", address(this)));

        pool = new MockPool();
        pool.initReserve(
            address(eth), address(aEth), address(new MockERC20("dETH", "dETH", 18)), 8500, 8000, 18, 3_000e18
        );
        pool.initReserve(
            address(hollar), address(new MockERC20("aHOLLAR", "aHOLLAR", 18)), address(hollarDebt), 0, 0, 18, 1e18
        );
        pool.initReserve(
            address(prime), address(aPrime), address(new MockERC20("dPRIME", "dPRIME", 6)), 8800, 8500, 6, 1e18
        );
        pool.initReserve(
            address(synth),
            address(new MockERC20("aSYNTH", "aSYNTH", 18)),
            address(new MockERC20("dSYNTH", "dSYNTH", 18)),
            9800,
            100,
            18,
            1e18
        );
        pool.setIsolationMode(address(prime), true);

        loop = SubLoop(
            Artifacts.proxy(
                Artifacts.subLoop(),
                abi.encodeCall(
                    SubLoop.initialize,
                    (address(pool), address(hollar), address(prime), address(aPrime), 1.05e18, 1.1e18, address(this))
                )
            )
        );
        vault = CollateralVault(
            Artifacts.proxy(
                Artifacts.collateralVault(),
                abi.encodeCall(
                    CollateralVault.initialize,
                    (
                        "Juicer ETH",
                        "jETH",
                        address(eth),
                        address(pool),
                        address(loop),
                        address(0),
                        address(hollar),
                        address(synth),
                        address(aEth),
                        address(hollarDebt),
                        1_000e18,
                        address(this)
                    )
                )
            )
        );
        vm.etch(DcaDispatch.DISPATCH, address(new MockDispatch()).code);
        MockDispatch(payable(DcaDispatch.DISPATCH)).configure(address(pool), address(hollar), address(prime), 222, 1043);
        loop.configureDca(222, 43, 1043, 143, 10_000);
        synth.grantRole(synth.MINTER_ROLE(), address(vault));
        RoundingReserveFixture.fund(vault);
        loop.registerVault(address(vault));
        loop.setTranches(10_000_000e18, 10_000_000e6);
        loop.setRebalanceBand(address(vault), 500, 1000, 800);
        vault.setWithdrawalDelay(7 days);
        // as at launch: the protocol reserve covers an exit's 8dp/6dp rounding tail
        hollar.mint(address(this), 1e18);
        hollar.approve(address(_ledger()), 1e18);
        _ledger().fundReserve(1e18);

        _deposit(address(this), 10e18);
        _deposit(alice, 2e18);
        for (uint256 i; i < 40; ++i) {
            loop.pokeBorrow();
        }
        assertApproxEqAbs(_ltv(), 7500, 1, "deployed at the band target");
        assertEq(vault.reinvestAssets(), 0, "no undeployed credit");
    }

    function _deposit(address who, uint256 amount) internal returns (uint256 shares) {
        eth.mint(who, amount);
        vm.startPrank(who);
        eth.approve(address(vault), amount);
        shares = vault.deposit(amount, who);
        vm.stopPrank();
        vault.rebalance();
    }

    function _ltv() internal view returns (uint256) {
        (uint256 coll8, uint256 debt8,,,,) = pool.getUserAccountData(address(vault));
        return debt8 * 10_000 / (coll8 - vault.syntheticSupplied() / 1e10);
    }

    function _hf() internal view returns (uint256 hf) {
        (,,,,, hf) = pool.getUserAccountData(address(vault));
    }

    function _floored() internal view returns (bool) {
        return vault.syntheticSupplied() * vault.synthLtBps() / 10_000 >= hollarDebt.balanceOf(address(vault));
    }

    function _ledger() internal view returns (JuicerMainDebt) {
        return JuicerMainDebt(address(vault.mainDebt()));
    }

    function _request(address who) internal returns (uint256 id) {
        vm.prank(who);
        id = vault.requestRedeem(type(uint256).max, who);
    }

    function _rebalanceEvent() internal returns (bool found, uint256 before_, uint256 after_) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == Rebalanced.selector) {
                (before_, after_) = abi.decode(logs[i].data, (uint256, uint256));
                found = true;
            }
        }
    }

    function _grind(uint256 budget) internal {
        for (uint256 i; i < budget; ++i) {
            bool done = vault.deleverTarget() == 0 && _ledger().activeSourceRemaining() == 0
                && vault.queueHead() == vault.queueUnwind() && loop.pendingUnwindOf(address(vault)) == 0;
            if (done) return;
            loop.pokeRepay();
            vault.pokeSettle();
            assertGe(_hf(), 1e18, "Main never liquidatable mid-settlement");
            assertTrue(_floored(), "synthetic floor holds mid-settlement");
        }
        revert("settlement did not finish");
    }

    function test_deleverStartsWhileRequestWaits() public {
        uint256 id = _request(alice);
        uint256 waiting = vault.pendingWithdrawalShares();
        assertGt(waiting, 0);
        assertEq(vault.queueHead(), vault.queueUnwind(), "nothing started");
        assertEq(loop.pendingUnwindOf(address(vault)), 0);

        pool.setPrice(address(eth), 2_600e18);
        assertGt(_ltv(), 8300, "above the de-lever band");
        uint256 shares = vault.loopShares();
        uint256 debt = hollarDebt.balanceOf(address(vault));

        vm.recordLogs();
        uint256 work = vault.rebalance();
        (bool found, uint256 ltvBefore,) = _rebalanceEvent();

        assertTrue(found, "Rebalanced emitted");
        assertGt(ltvBefore, 8300);
        assertGt(work, 0);
        assertLt(vault.loopShares(), shares, "a loop slice unwinds");
        assertGt(vault.deleverTarget(), 0, "de-lever committed");
        assertEq(loop.pendingUnwindOf(address(vault)), vault.deleverTarget(), "the loop owes exactly the target");
        assertEq(_ledger().activeSourceRemaining(), vault.deleverTarget(), "the active cohort carries it");
        assertEq(hollarDebt.balanceOf(address(vault)), debt, "debt falls only as the loop pays");
        assertEq(vault.pendingWithdrawalShares(), waiting, "the request keeps waiting");
        assertEq(vault.queueUnwind(), id, "and is not started");

        _grind(400);
        assertApproxEqAbs(_ltv(), 7500, 25, "back at the band target");
        assertLt(hollarDebt.balanceOf(address(vault)), debt);
    }

    function test_dustRequestNoLongerFreezesResizing() public {
        vm.prank(alice);
        vault.transfer(bob, 1);
        vm.prank(bob);
        vault.requestRedeem(1, bob);
        assertEq(vault.pendingWithdrawalShares(), 1);

        pool.setPrice(address(eth), 2_600e18);
        vault.rebalance();
        assertGt(vault.deleverTarget(), 0, "de-lever starts");
        _grind(400);

        pool.setPrice(address(eth), 4_000e18);
        uint256 debt = hollarDebt.balanceOf(address(vault));
        vault.rebalance();
        assertGt(hollarDebt.balanceOf(address(vault)), debt, "re-lever too");
        assertEq(vault.pendingWithdrawalShares(), 1, "the dust request still waits");
    }

    function test_startedExitStillPausesResizing() public {
        uint256 id = _request(alice);
        vm.warp(vault.unwindEligibleAt(id));
        vault.startUnwinds(8);
        assertEq(vault.queueUnwind(), id + 1, "started");
        assertGt(vault.queueUnwind(), vault.queueHead(), "in flight");

        pool.setPrice(address(eth), 2_600e18);
        uint256 shares = vault.loopShares();
        uint256 debt = hollarDebt.balanceOf(address(vault));
        assertEq(vault.rebalance(), 0, "no de-lever under an exit in flight");
        assertEq(vault.deleverTarget(), 0);
        assertEq(vault.loopShares(), shares);

        pool.setPrice(address(eth), 4_000e18);
        assertLt(_ltv(), 6500, "below the re-lever band");
        assertEq(vault.rebalance(), 0, "no re-lever either");
        assertEq(hollarDebt.balanceOf(address(vault)), debt);

        _grind(400);
        vault.rebalance();
        assertGt(hollarDebt.balanceOf(address(vault)), 0);
        assertApproxEqAbs(_ltv(), 7500, 25, "re-levered to the target");
    }

    function test_pendingLoopUnwindStillPausesResizing() public {
        _request(alice);
        pool.setPrice(address(eth), 2_600e18);
        vm.mockCall(address(loop), abi.encodeCall(SubLoop.pendingUnwindOf, (address(vault))), abi.encode(uint256(1)));
        uint256 shares = vault.loopShares();
        assertEq(vault.rebalance(), 0, "an unpaid loop claim pauses resizing");
        assertEq(vault.deleverTarget(), 0);
        assertEq(vault.loopShares(), shares);

        vm.clearMockedCalls();
        vault.rebalance();
        assertGt(vault.deleverTarget(), 0, "and resumes once it is paid");
    }

    function test_startUnwindsWaitsForTheDeleverThenProceeds() public {
        uint256 id = _request(alice);
        pool.setPrice(address(eth), 2_600e18);
        vault.rebalance();
        assertGt(vault.deleverTarget(), 0);

        vm.warp(vault.unwindEligibleAt(id));
        vm.recordLogs();
        vault.startUnwinds(8);
        assertEq(vault.queueUnwind(), id, "an eligible exit waits for the running de-lever");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != UnwindStarted.selector);
        }

        loop.pokeRepay();
        vault.pokeSettle();
        if (vault.deleverTarget() != 0 || _ledger().activeSourceRemaining() != 0) {
            vault.startUnwinds(8);
            assertEq(vault.queueUnwind(), id, "still waiting on a partly settled de-lever");
        }
        _grind(400);
        assertEq(vault.deleverTarget(), 0);
        assertEq(_ledger().activeSourceRemaining(), 0);
        assertApproxEqAbs(_ltv(), 7500, 25);

        uint256 supply = vault.totalSupply() - vault.totalQueuedShares();
        uint256 expected =
            (vault.totalAssets() - vault.totalQueuedCollateral()) * vault.pendingWithdrawalShares() / supply;
        vault.startUnwinds(8);
        assertEq(vault.queueUnwind(), id + 1, "starts once the de-lever settled");
        (,, uint256 owed, uint256 debtShare,,,,,) = vault.redemptions(id);
        assertApproxEqAbs(owed, expected, 1, "quoted on the post-de-lever book");
        assertGt(debtShare, 0);

        _grind(400);
        vm.prank(alice);
        assertEq(vault.claim(id, alice, type(uint256).max), owed, "full collateral paid");
    }

    function test_releverWhileRequestWaits() public {
        uint256 id = _request(alice);
        uint256 waiting = vault.pendingWithdrawalShares();
        uint256 reserveBefore = _ledger().protocolReserve();

        pool.setPrice(address(eth), 4_000e18);
        assertLt(_ltv(), 6500, "below the re-lever band");
        uint256 debt = hollarDebt.balanceOf(address(vault));
        uint256 shares = vault.loopShares();
        vault.rebalance();
        assertGt(hollarDebt.balanceOf(address(vault)), debt, "borrowed back to the target");
        assertGt(vault.loopShares(), shares);
        assertApproxEqAbs(_ltv(), 7500, 1);
        assertEq(vault.deleverTarget(), 0);
        assertTrue(_floored(), "the new debt is floored");
        assertEq(vault.pendingWithdrawalShares(), waiting, "the request keeps waiting");

        vm.warp(vault.unwindEligibleAt(id));
        uint256 supply = vault.totalSupply() - vault.totalQueuedShares();
        uint256 expected = (vault.totalAssets() - vault.totalQueuedCollateral()) * waiting / supply;
        uint256 debtNow = hollarDebt.balanceOf(address(vault));
        vault.startUnwinds(8);
        (,, uint256 owed, uint256 debtShare,,,,,) = vault.redemptions(id);
        assertApproxEqAbs(owed, expected, 1);
        assertApproxEqRel(debtShare, debtNow * waiting / supply, 1e15, "carries its share of the re-lever");

        _grind(400);
        vm.prank(alice);
        assertEq(vault.claim(id, alice, type(uint256).max), owed);
        assertLt(reserveBefore - _ledger().protocolReserve(), 1e13, "the protocol reserve pays only a rounding tail");
        assertApproxEqAbs(_ltv(), 7500, 25, "the holders who stay keep the target");
        assertGe(_hf(), 1e18);
    }

    function test_deleverAboveFullLtvCompletesOnTheSyntheticFloor() public {
        uint256 id = _request(alice);
        pool.setPrice(address(eth), 2_000e18);
        assertGt(_ltv(), 10_000, "debt exceeds the collateral");
        assertGe(_hf(), 1e18, "the synthetic floors HF");
        assertTrue(_floored());
        uint256 debt = hollarDebt.balanceOf(address(vault));
        uint256 synthBefore = vault.syntheticSupplied();

        vault.rebalance();
        assertGt(vault.deleverTarget(), 0, "de-lever committed above 100% LTV");
        _grind(400);

        uint256 repaid = debt - hollarDebt.balanceOf(address(vault));
        assertGt(repaid, 0, "Main repaid");
        assertLt(vault.syntheticSupplied(), synthBefore, "synthetic withdrawn and burned");
        assertApproxEqRel(
            synthBefore - vault.syntheticSupplied(), synthBefore * repaid / debt, 1e15, "burn follows the repayment"
        );
        assertEq(synth.totalSupply(), vault.syntheticSupplied(), "no stray synthetic");
        assertTrue(_floored());
        assertGe(_hf(), 1e18);
        assertApproxEqAbs(_ltv(), 7500, 25, "back at the band target");

        vm.warp(vault.unwindEligibleAt(id));
        vault.startUnwinds(8);
        _grind(400);
        vm.prank(alice);
        assertGt(vault.claim(id, alice, type(uint256).max), 0, "the waiting exit completes after");
    }
}
