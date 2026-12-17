// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {ERC1967Proxy} from "oz5/proxy/ERC1967/ERC1967Proxy.sol";
import {Fixture} from "looper/test/helpers/Fixture.t.sol";
import {LooperPosition} from "looper/src/LooperPosition.sol";
import {Bil, Hollar, Market, Token} from "./Fixture.sol";
import {HODLARVault} from "../src/HODLARVault.sol";
import {StrategyAccount} from "../src/StrategyAccount.sol";
import {
    Venues,
    IHollar,
    IBil,
    ISynthetic,
    IAavePool,
    IRewards,
    ILooperFactory,
    Config,
    Kind,
    Action,
    Op,
    Invalid
} from "../src/Types.sol";

/// @dev Exercise the repo's real factory and position against the Looper pallet and market fixtures.
contract DirectLooperTest is Fixture {
    function testPrimeLifecycle() public {
        Hollar settlement = new Hollar();
        Bil bil = new Bil(settlement);
        Market market = new Market();
        Venues memory v = Venues(
            IHollar(address(settlement)),
            IBil(address(bil)),
            IAavePool(address(market)),
            address(bil),
            address(market.receipt()),
            ILooperFactory(address(factory)),
            IRewards(address(market)),
            ISynthetic(address(0))
        );
        HODLARVault vault = HODLARVault(
            address(
                new ERC1967Proxy(
                    address(new HODLARVault()),
                    abi.encodeCall(
                        HODLARVault.initialize, (address(this), bob, stranger, v, address(new StrategyAccount()))
                    )
                )
            )
        );
        vault.grantRole(vault.MANAGER(), alice);
        vault.unpauseBatches();
        Config memory c;
        c.pool = IAavePool(address(pool));
        c.looper = defaultParams(3e18);
        Token reward = new Token(18);
        c.rewardTokens = new address[](1);
        c.rewardTokens[0] = address(reward);
        uint256 id = vault.addStrategy(Kind.Looper, 0, c);
        prime.mint(address(vault), DEPOSIT * 2);
        hdx.mint(address(vault), FEE_BUDGET);
        Op[] memory ops = new Op[](1);
        ops[0] = Op(Action.LooperOpen, address(0), address(0), DEPOSIT, 4e18, FEE_BUDGET);
        vm.expectRevert(Invalid.selector);
        vm.prank(alice);
        vault.execute(id, ops);
        ops[0].leverage = 3e18;
        vm.prank(alice);
        vault.execute(id, ops);
        LooperPosition pos = LooperPosition(payable(vault.getStrategy(id).account));
        assertEq(pos.owner(), address(vault));
        ramp(pos);
        ops[0] = Op(Action.LooperDeposit, address(0), address(0), DEPOSIT, 0, 0);
        vm.prank(alice);
        vault.execute(id, ops);
        ramp(pos);
        assertGt(pos.nav(), DEPOSIT);
        ops[0] = Op(Action.LooperWithdraw, address(0), address(0), 300e6, 0, 0);
        vm.prank(alice);
        vault.execute(id, ops);
        drive(pos, 80);
        assertEq(prime.balanceOf(address(vault)), 300e6);
        c.looper.slippageBps = 30;
        vault.setStrategyConfig(id, c);
        assertEq(pos.slippageBps(), 30);
        reward.mint(address(pos), 10e18);
        ops[0] = Op(Action.SweepRewards, address(reward), address(0), 0, 0, 0);
        vm.prank(alice);
        vault.execute(id, ops);
        assertEq(reward.balanceOf(address(vault)), 10e18);
    }
}
