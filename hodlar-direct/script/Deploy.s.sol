// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Script, console2} from "forge-std/Script.sol";
import {ERC1967Proxy} from "oz5/proxy/ERC1967/ERC1967Proxy.sol";
import {HODLARVault} from "../src/HODLARVault.sol";
import {StrategyAccount} from "../src/StrategyAccount.sol";
import {Hydration} from "./Hydration.sol";

contract Deploy is Script {
    function run() external returns (HODLARVault vault) {
        require(block.chainid == 222222, "Hydration only");
        address root = vm.envAddress("UPGRADER");
        address guardian = vm.envAddress("GUARDIAN");
        vm.startBroadcast();
        StrategyAccount account = new StrategyAccount();
        HODLARVault implementation = new HODLARVault();
        vault = HODLARVault(
            address(
                new ERC1967Proxy(
                    address(implementation),
                    abi.encodeCall(
                        HODLARVault.initialize, (Hydration.ADMIN, root, guardian, Hydration.mainnet(), address(account))
                    )
                )
            )
        );
        vm.stopBroadcast();
        console2.log("Vault", address(vault));
        console2.log("Token", address(vault.hodlar()));
        console2.log("Account beacon", vault.beacon());
    }
}
