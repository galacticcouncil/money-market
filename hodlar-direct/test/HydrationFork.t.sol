// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "oz5/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "oz5/token/ERC20/IERC20.sol";
import {HODLARVault} from "../src/HODLARVault.sol";
import {StrategyAccount} from "../src/StrategyAccount.sol";
import {Venues} from "../src/Types.sol";
import {Hydration} from "../script/Hydration.sol";

interface IRegistration {
    function addFacilitator(address who, string calldata label, uint128 capacity) external;
}

/// @dev eth_getStorageAt fork. Runtime dispatch and asset precompiles need a Hydration runtime rehearsal.
contract HydrationForkTest is Test {
    function testTreasurySeedAndFacilitatorExit() public {
        string memory rpc = vm.envOr("HYDRATION_RPC", string(""));
        vm.skip(bytes(rpc).length == 0);
        vm.createSelectFork(rpc, 18219963);
        Venues memory v = Hydration.mainnet();
        HODLARVault vault = HODLARVault(
            address(
                new ERC1967Proxy(
                    address(new HODLARVault()),
                    abi.encodeCall(
                        HODLARVault.initialize,
                        (Hydration.ADMIN, address(1), address(2), v, address(new StrategyAccount()))
                    )
                )
            )
        );
        uint256 shares = 292062753540941449153705;
        uint256 value = 312060067914576613714611;
        IERC20 receipt = IERC20(v.bilReceipt);
        assertEq(receipt.balanceOf(Hydration.TREASURY), shares);
        vm.prank(Hydration.TREASURY);
        receipt.approve(address(vault), shares);
        vm.startPrank(Hydration.ADMIN);
        vault.seedBil(Hydration.TREASURY, shares, value);
        IRegistration(address(v.hollar)).addFacilitator(address(vault), "HODLAR", 100e18);
        vault.unpause(2);
        vm.stopPrank();
        assertEq(receipt.balanceOf(address(vault)), shares);
        IERC20 token = vault.hodlar();
        assertEq(token.balanceOf(Hydration.TREASURY), value);
        vm.startPrank(Hydration.TREASURY);
        token.approve(address(vault), 10e18);
        uint256 request = vault.requestWithdrawal(10e18);
        vm.stopPrank();
        vm.warp(block.timestamp + 48 hours);
        uint256 beforeBalance = v.hollar.balanceOf(Hydration.TREASURY);
        vault.claim(request);
        assertEq(v.hollar.balanceOf(Hydration.TREASURY) - beforeBalance, 10e18);
        assertEq(vault.debt(), 10e18);
    }
}
