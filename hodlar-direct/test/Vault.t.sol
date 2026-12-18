// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {VaultFixture, Token} from "./Fixture.sol";
import {HODLARVault} from "../src/HODLARVault.sol";
import {Recipe, Action, Op, Invalid, Forbidden, BadFill} from "../src/Types.sol";

contract VaultTest is VaultFixture {
    function testAccrualAndForwardAPR() public {
        vault.setFixedAPR(500);
        assertEq(vault.deposit(address(usd), 100e6, 100e18), 100e18);
        assertEq(usd.balanceOf(address(vault)), 100e6);
        vm.warp(block.timestamp + 365 days);
        assertApproxEqAbs(vault.hodlarPrice(), 1_051271096376024040, 2);
        vault.setFixedAPR(0);
        uint256 price = vault.hodlarPrice();
        vm.warp(block.timestamp + 365 days);
        h.mint(address(vault), 5e18);
        vault.mint(board, 25e18);
        vault.requestWithdrawal(30e18);
        assertApproxEqAbs(vault.hodlarPrice(), price, 1);
        assertEq(vault.activeSupply() + token.balanceOf(address(vault)), token.totalSupply());
    }

    function testFuzzRoundingAndQueue(uint96 flow, uint32 dt, uint96 redeem) public {
        uint256 x = bound(flow, 10e6, 300000e6);
        vault.setFixedAPR(650);
        vault.deposit(address(usd), x, 0);
        vm.warp(block.timestamp + bound(dt, 0, 365 days));
        uint256 price = vault.hodlarPrice();
        uint256 minted = vault.deposit(address(usd), x, 0);
        assertGe(vault.hodlarPrice(), price);
        assertLe(minted, x * 1e30 / price);
        uint256 beforeOwed = vault.obligations();
        uint256 shares = bound(redeem, 1e18, minted);
        uint256 id = vault.requestWithdrawal(shares);
        assertEq(vault.obligations(), beforeOwed);
        assertGe(vault.hodlarPrice(), price);
        uint256 fixedOwed = vault.queuedObligations();
        vm.warp(block.timestamp + 48 hours);
        vault.claim(id);
        assertEq(h.balanceOf(address(this)), fixedOwed);
        assertEq(vault.debt(), fixedOwed);
        assertEq(token.totalSupply(), vault.activeSupply());
    }

    function testGatesAndGovernanceBypass() public {
        vm.expectRevert(Invalid.selector);
        vault.deposit(address(usd), 999999, 0);
        vm.expectRevert(BadFill.selector);
        vault.deposit(address(usd), 1e6, 2e18);
        vault.setDepositCap(1e18);
        vault.deposit(address(usd), 1e6, 0);
        vault.requestWithdrawal(1e18);
        vm.expectRevert(Invalid.selector);
        vault.deposit(address(usd), 1e6, 0);
        vm.prank(pauser);
        vault.pauseDeposits();
        vault.mint(address(this), 5);
        assertEq(token.balanceOf(address(this)), 5);
        uint256 id = vault.requestWithdrawal(5);
        assertEq(vault.getRequest(id).owed, 5);
        vm.warp(block.timestamp + 48 hours);
        assertTrue(vault.claimable(id));
        assertEq(vault.claim(id), 5);
        vm.expectRevert();
        vault.deposit(address(usd), 1e6, 0);
        vm.expectRevert(Forbidden.selector);
        token.mint(board, 1e18);
    }

    function testDelayIdleAndBucketRetry() public {
        vault.mint(address(this), 10e18);
        vm.prank(guardian);
        vault.pauseClaims();
        uint256 id = vault.requestWithdrawal(10e18);
        vault.setWithdrawalDelay(0);
        assertFalse(vault.claimable(id));
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert();
        vault.claim(id);
        vault.unpauseClaims();
        h.mint(address(vault), 3e18);
        h.setCapacity(6e18);
        assertFalse(vault.claimable(id));
        vm.expectRevert("bucket");
        vault.claim(id);
        assertEq(h.balanceOf(address(this)), 0);
        assertEq(vault.queuedObligations(), 10e18);
        h.setCapacity(7e18);
        assertTrue(vault.claimable(id));
        vm.prank(bot);
        vault.claim(id);
        assertEq(h.balanceOf(address(this)), 10e18);
        assertEq(vault.debt(), 7e18);
        assertEq(vault.queuedObligations(), 0);
        assertEq(token.totalSupply(), 0);
        h.setCapacity(1e18);
        assertEq(vault.mintRoom(), 0);
        vm.expectRevert(Invalid.selector);
        vault.claim(id);
    }

    function testHollarBelowMinimumAfterDebtClipReverts() public {
        exit(11e18);
        h.transfer(address(vault), 1e18);
        vault.deposit(address(usd), 1e6, 0);
        h.transfer(address(vault), 9.5e18);
        assertEq(vault.settle(), 9.5e18);
        vm.expectRevert(Invalid.selector);
        vault.deposit(address(h), 10e18, 0);
        assertEq(vault.debt(), 0.5e18);
        assertEq(h.balanceOf(address(this)), 0.5e18);
    }

    function testHollarClipAtMinimumIssuesOnlyDebt() public {
        exit(1e18);
        vm.expectRevert(BadFill.selector);
        vault.deposit(address(h), 10e18, 1e18 + 1);
        assertEq(vault.deposit(address(h), 10e18, 1e18), 1e18);
        assertEq(token.balanceOf(address(this)), 1e18);
        assertEq(h.balanceOf(address(this)), 0);
        assertEq(vault.debt(), 0);
        assertEq(h.balanceOf(address(vault)), 0);
        vm.expectRevert(Invalid.selector);
        vault.deposit(address(h), 1e18, 0);
    }

    function testPartialRequestCanExitDustRemainder() public {
        vault.deposit(address(usd), 2e6, 0);
        uint256 first = vault.requestWithdrawal(2e18 - 1);
        uint256 last = vault.requestWithdrawal(1);
        assertEq(vault.getRequest(last).owed, 1);
        assertEq(vault.activeSupply(), 0);
        vm.warp(block.timestamp + 48 hours);
        assertEq(vault.claim(first), 2e18 - 1);
        assertEq(vault.claim(last), 1);
        assertEq(vault.queuedObligations(), 0);
    }

    function testSeedAtomicOneShot() public {
        Token receipt = market.receipt();
        receipt.mint(address(this), 100e18);
        vm.prank(pauser);
        vault.pause(7);
        vm.expectRevert();
        vault.seedBil(address(this), 100e18, 112e18);
        assertEq(vault.obligations(), 0);
        receipt.approve(address(vault), 100e18);
        vault.seedBil(address(this), 100e18, 112e18);
        assertEq(receipt.balanceOf(address(vault)), 100e18);
        assertEq(token.balanceOf(address(this)), 112e18);
        vm.expectRevert(Invalid.selector);
        vault.seedBil(address(this), 100e18, 112e18);
    }

    function testBilRoundTripAndDebtBurn() public {
        h.mint(address(vault), 50e18);
        vm.prank(board);
        vault.execute(0, op(Action.BilDeposit, address(0), 50e18));
        assertEq(market.receipt().balanceOf(address(vault)), 50e18);
        assertEq(h.allowance(address(vault), address(bil)), 0);
        vm.prank(board);
        vault.execute(0, op(Action.BilRequestRedeem, address(0), 30e18));
        assertEq(bil.pending(), 30e18);
        vm.expectRevert(Invalid.selector);
        vm.prank(board);
        vault.execute(0, op(Action.BilClaim, address(0), 0));
        exit(10e18);
        bil.settle(address(vault));
        vm.prank(board);
        vault.execute(0, op(Action.BilClaim, address(0), 0));
        assertEq(vault.debt(), 0);
        assertEq(h.balanceOf(address(vault)), 20e18);
    }

    function testRolesAndPauses() public {
        bytes32 manager = vault.MANAGER();
        bytes32 upgrader = vault.UPGRADER();
        vm.expectRevert();
        vault.grantRole(upgrader, address(this));
        vm.prank(board);
        vm.expectRevert();
        vault.mint(board, 10e18);
        vm.prank(board);
        vm.expectRevert();
        vault.withdrawProfit(address(usd), 1, board);
        vm.prank(guardian);
        vm.expectRevert();
        vault.setFixedAPR(1234);
        vm.startPrank(pauser);
        vault.pause(7);
        vm.expectRevert(Forbidden.selector);
        vault.unpause(7);
        vm.expectRevert();
        vault.grantRole(manager, pauser);
        vm.stopPrank();
        vm.prank(guardian);
        vault.unpauseBatches();
        assertEq(vault.paused(), 3);
    }

    function testScopeInvalidationAndPlanReplay() public {
        bytes32 manager = vault.MANAGER();
        uint256[] memory ids = new uint256[](1);
        bytes32 policy = keccak256("mandate");
        h.mint(address(vault), 40e18);
        vm.startPrank(board);
        vault.setMandate(policy);
        vault.setOperator(bot, ids, 1 << uint256(Action.BilDeposit));
        vm.stopPrank();
        Op[] memory ops = op(Action.BilDeposit, address(0), 5e18);
        uint256 seq = vault.sequence();
        vm.startPrank(bot);
        vm.expectRevert();
        vault.setOperator(guardian, ids, 1);
        vm.expectRevert(Forbidden.selector);
        vault.execute(1, ops);
        vm.expectRevert(Forbidden.selector);
        vault.execute(0, op(Action.BilClaim, address(0), 0));
        vm.expectRevert(HODLARVault.StalePlan.selector);
        vault.executePlan(0, ops, seq, block.timestamp - 1, policy);
        vault.executePlan(0, ops, seq, block.timestamp, policy);
        vm.expectRevert(HODLARVault.StalePlan.selector);
        vault.executePlan(0, ops, seq, block.timestamp, policy);
        vm.stopPrank();
        vm.prank(guardian);
        vault.revokeRole(manager, board);
        vault.grantRole(manager, board);
        vm.prank(bot);
        vm.expectRevert(Forbidden.selector);
        vault.execute(0, ops);
        vm.prank(board);
        vault.setOperator(bot, ids, 1);
        vm.prank(pauser);
        vault.pauseBatches();
        vm.startPrank(board);
        vm.expectRevert();
        vault.setOperator(bot, ids, 2);
        vm.expectRevert();
        vault.execute(0, ops);
        vault.removeOperator(bot);
        vm.stopPrank();
    }

    function testExactBotRecipeIsBoundToGrantAndCooldown() public {
        Op[] memory ops = op(Action.BilDeposit, address(0), 5e18);
        h.mint(address(vault), 40e18);
        uint256[] memory ids = new uint256[](1);
        uint256 mask = 1 << uint256(Action.BilDeposit);
        bytes32 policy = keccak256("approved");
        Recipe[] memory allowed = new Recipe[](1);
        allowed[0] = Recipe(0, keccak256(abi.encode(ops)), 1 hours);
        vm.startPrank(board);
        vault.setMandate(policy);
        uint256 seq = vault.sequence();
        vault.setAutomation(bot, ids, mask, allowed, policy, seq);
        vm.stopPrank();
        vm.startPrank(bot);
        vm.expectRevert(Forbidden.selector);
        vault.execute(0, op(Action.BilDeposit, address(0), 6e18));
        vault.executePlan(0, ops, vault.sequence(), block.timestamp, policy);
        vm.expectRevert(Forbidden.selector);
        vault.execute(0, ops);
        vm.warp(block.timestamp + 1 hours);
        vault.execute(0, ops);
        vm.stopPrank();
        vm.prank(guardian);
        vault.removeOperator(bot);
        vm.prank(board);
        vm.expectRevert(Invalid.selector);
        vault.setAutomation(bot, ids, mask, allowed, policy, seq);
        vm.startPrank(board);
        vault.setAutomation(bot, ids, mask, allowed, policy, vault.sequence());
        vault.setMandate(keccak256("replaced"));
        vm.stopPrank();
        vm.expectRevert(Forbidden.selector);
        vm.prank(bot);
        vault.execute(0, ops);
    }

    function testEscrowIsReservedAndDeployableSize() public {
        assertLe(address(new HODLARVault()).code.length, 24576);
        vault.mint(address(this), 10e18);
        vm.expectRevert(Forbidden.selector);
        token.transfer(address(vault), 10e18);
        vault.requestWithdrawal(10e18);
        vm.expectRevert(Invalid.selector);
        vault.withdrawProfit(address(token), 1e18, address(this));
        vm.prank(address(vault));
        vm.expectRevert(Forbidden.selector);
        token.transfer(address(this), 1e18);
    }
}
