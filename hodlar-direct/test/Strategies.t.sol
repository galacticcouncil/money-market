// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {VaultFixture, Token} from "./Fixture.sol";
import {HODLARVault} from "../src/HODLARVault.sol";
import {StrategyAccount} from "../src/StrategyAccount.sol";
import {
    Action,
    Op,
    Kind,
    Config,
    Pricing,
    IAavePool,
    IAaveOracle,
    SwapPair,
    Hop,
    LpPool,
    Invalid,
    Forbidden,
    BadFill
} from "../src/Types.sol";

contract DispatchFixture {
    Token src;
    Token dst;
    uint256 take;
    uint256 give;
    bytes public last;

    function quote(Token a, Token b, uint256 input, uint256 output) external {
        (src, dst, take, give) = (a, b, input, output);
    }

    fallback() external {
        last = msg.data;
        src.burn(msg.sender, take);
        dst.mint(msg.sender, give);
    }
}

contract StrategiesTest is VaultFixture {
    DispatchFixture constant dispatch = DispatchFixture(address(0x401));
    Token reward = new Token(18);
    Token lp = new Token(18);
    uint256 price = 1e8;
    uint256 id;
    address account;

    function getAssetPrice(address) external view returns (uint256) {
        return price;
    }

    function setUp() public override {
        super.setUp();
        vm.etch(address(dispatch), address(new DispatchFixture()).code);
        vault.setPricing(address(usd), Pricing(21, IAaveOracle(address(this)), address(usd)));
        vault.setPricing(address(h), Pricing(222, IAaveOracle(address(this)), address(h)));
        vault.setPricing(address(lp), Pricing(114, IAaveOracle(address(this)), address(lp)));
        Config memory c;
        c.swaps = new SwapPair[](1);
        Hop[] memory hops = new Hop[](2);
        hops[0] = Hop(4, 0, 1001);
        hops[1] = Hop(2, 114, 222);
        c.swaps[0] = SwapPair(address(usd), address(h), hops, 30);
        vault.setStrategyConfig(0, c);
        c.pool = IAavePool(address(market));
        c.eMode = 3;
        c.liquid = new address[](2);
        c.liquid[0] = address(usd);
        c.liquid[1] = address(h);
        c.collateral = new address[](2);
        c.collateral[0] = address(lp);
        c.collateral[1] = address(synthetic);
        c.debt = new address[](1);
        c.debt[0] = address(usd);
        c.rewardTokens = new address[](2);
        c.rewardTokens[0] = address(reward);
        c.rewardTokens[1] = address(lp);
        c.rewardSources = new address[](1);
        c.rewardSources[0] = address(market.receipt());
        c.lpPools = new LpPool[](2);
        c.lpPools[0] = LpPool(address(lp), address(usd), 25);
        c.lpPools[1] = LpPool(address(lp), address(h), 25);
        id = vault.addStrategy(Kind.Account, 0, c);
        account = vault.getStrategy(id).account;
        vault.deposit(address(usd), 100e6, 0);
    }

    function testOracleAndPinnedRoute() public {
        exit(3e18);
        Op[] memory ops = op(Action.Swap, address(usd), 5e6);
        ops[0].other = address(h);
        uint256 floor = 4.985e18;
        dispatch.quote(usd, h, 5e6, floor - 1);
        vm.expectRevert(BadFill.selector);
        vm.prank(board);
        vault.execute(0, ops);
        assertEq(usd.balanceOf(address(vault)), 100e6);
        dispatch.quote(usd, h, 5e6, floor);
        vm.prank(board);
        vault.execute(0, ops);
        assertEq(
            dispatch.last(),
            hex"430015000000de000000404b4c000000000000000000000000000080529d16472e450000000000000000080415000000e90300000272000000e9030000de000000"
        );
        assertEq(vault.debt(), 0);
        assertEq(h.balanceOf(address(vault)), floor - 3e18);
        price = 0;
        vm.expectRevert(Invalid.selector);
        vm.prank(board);
        vault.execute(0, ops);
        ops[0].other = address(lp);
        vm.expectRevert(Forbidden.selector);
        vm.prank(board);
        vault.execute(0, ops);
    }

    function testLPAndDefund() public {
        exit(3e18);
        dispatch.quote(usd, lp, 10e6, 9.9e18);
        Op[] memory ops = new Op[](3);
        ops[0] = op(Action.Fund, address(usd), 10e6)[0];
        ops[1] = Op(Action.AddLiquidity, address(usd), address(lp), 10e6, 0, 0);
        ops[2] = op(Action.Supply, address(lp), 10e18)[0];
        vm.expectRevert(BadFill.selector);
        vm.prank(board);
        vault.execute(id, ops);
        assertEq(usd.balanceOf(account), 0);
        dispatch.quote(usd, lp, 10e6, 10e18);
        vm.prank(board);
        vault.execute(id, ops);
        assertEq(lp.allowance(account, address(market)), 0);
        assertEq(market.receipt().balanceOf(account), 10e18);
        dispatch.quote(lp, h, 10e18, 10e18);
        ops[0] = op(Action.Withdraw, address(lp), 10e18)[0];
        ops[1] = Op(Action.RemoveLiquidity, address(lp), address(h), 10e18, 0, 0);
        ops[2] = op(Action.Defund, address(h), 10e18)[0];
        vm.prank(board);
        vault.execute(id, ops);
        assertEq(vault.debt(), 0);
        assertEq(h.balanceOf(address(vault)), 7e18);
    }

    function testVirtualEModeAndUpgrades() public {
        assertEq(market.getUserEMode(account), 3);
        vault.valueCollateral(id, 12e18);
        assertEq(synthetic.balanceOf(address(market)), 12e18);
        vm.expectRevert(Forbidden.selector);
        vm.prank(board);
        vault.execute(id, op(Action.Withdraw, address(synthetic), 12e18));
        vm.expectRevert();
        vm.prank(board);
        vault.valueCollateral(id, 13e18);
        vm.prank(board);
        vault.execute(id, op(Action.Borrow, address(usd), 5e6));
        assertEq(market.borrowed(account), 5e6);
        vm.prank(board);
        vault.execute(id, op(Action.Repay, address(usd), 5e6));
        market.setRefuse(true);
        vm.expectRevert();
        vault.valueCollateral(id, 0);
        market.setRefuse(false);
        vm.expectRevert(Invalid.selector);
        vault.removeStrategy(id);
        address next = address(new StrategyAccount());
        address impl = address(new HODLARVault());
        vm.expectRevert();
        vault.upgradeAccounts(next);
        vm.expectRevert();
        vault.upgradeToAndCall(impl, "");
        vm.startPrank(root);
        vault.upgradeAccounts(next);
        vault.upgradeToAndCall(impl, "");
        vm.stopPrank();
        assertEq(StrategyAccount(account).vault(), address(vault));
        assertEq(vault.collateralValue(id), 12e18);
        vault.valueCollateral(id, 2e18);
        assertEq(synthetic.totalSupply(), 2e18);
        vault.valueCollateral(id, 0);
        Config memory c = vault.getStrategy(id).config;
        vault.removeStrategy(id);
        uint256 newId = vault.addStrategy(Kind.Account, uint160(account), c);
        assertEq(vault.getStrategy(newId).account, account);
    }

    function testRewardsAndContainment() public {
        reward.mint(account, 3e18);
        vm.expectRevert(Forbidden.selector);
        StrategyAccount(account).send(address(reward), 1e18);
        vm.expectRevert(Forbidden.selector);
        vault.execute(id, op(Action.ClaimRewards, address(0), 0));
        vm.startPrank(board);
        vault.execute(id, op(Action.ClaimRewards, address(0), 0));
        vault.execute(id, op(Action.SweepRewards, address(reward), 0));
        assertEq(reward.balanceOf(address(vault)), 5e18);
        vm.expectRevert(Forbidden.selector);
        vault.execute(id, op(Action.SweepRewards, address(lp), 0));
        vm.expectRevert(Forbidden.selector);
        vault.execute(id, op(Action.Borrow, address(lp), 1e18));
        vm.expectRevert(Forbidden.selector);
        vault.execute(id, op(Action.Fund, address(reward), 1e18));
        vm.stopPrank();
        vm.prank(pauser);
        vault.pauseBatches();
        vm.expectRevert();
        vm.prank(board);
        vault.execute(id, op(Action.ClaimRewards, address(0), 0));
    }
}
