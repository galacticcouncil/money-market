// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Script.sol";
import {CollateralVault} from "../src/CollateralVault.sol";
import {CompoundLogic} from "../src/lib/CompoundLogic.sol";
import {SubLoop} from "../src/SubLoop.sol";
import {Harvester} from "../src/Harvester.sol";

/// @notice The HOLLAR harvest's four deployments, no proxies and no wiring: a CompoundLogic, the vault
///         implementation bound to it, a SubLoop implementation bound to the loop's live SubLoopLogic, and a
///         Harvester paid in HOLLAR. Governance upgrades and rewires in one Root referendum
///         (scripts/juicer/harvest-hollar-proposal.sh). Each runs as its own transaction: two bytecodes in one
///         exceed what a Hydration transaction carries. scripts/juicer/harvest-hollar-deploy.mjs does the same
///         with a resumable manifest and runtime checks, which the mainnet deploy should prefer.
///
///         forge script script/DeployHarvestHollar.s.sol:DeployHarvestHollar \
///           --rpc-url https://hdx.tarn.hydration.cloud --broadcast \
///           --evm-version london --legacy --slow --gas-estimate-multiplier 200
contract DeployHarvestHollar is Script {
    address constant SUBLOOP = 0x2dF1D70f413b5EDd16bB794791117948A7436a45;
    address constant GOV = 0xAa7e0000000000000000000000000000000Aa7e0;

    function run() external {
        uint256 deployerKey = vm.envUint("PRIVATE_KEY");
        SubLoop loop = SubLoop(vm.envOr("SUBLOOP", SUBLOOP));
        address gov = vm.envOr("GOV", GOV);
        address logic = loop.logic();
        address prime = address(loop.prime());
        address hollar = address(loop.hollar());
        vm.startBroadcast(deployerKey);
        CompoundLogic compoundLogic = new CompoundLogic();
        CollateralVault vaultImpl = new CollateralVault(address(compoundLogic));
        SubLoop loopImpl = new SubLoop(logic);
        Harvester harvester = new Harvester(address(loop), prime, hollar, gov);
        vm.stopBroadcast();
        console2.log("CompoundLogic:", address(compoundLogic));
        console2.log("CollateralVault impl:", address(vaultImpl));
        console2.log("SubLoop impl:", address(loopImpl), "logic", logic);
        console2.log("Harvester:", address(harvester));
    }
}
