// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import "forge-std/Test.sol";

import {GatedQuoteAdapter} from "../../contracts/GatedQuoteAdapter.sol";
import {GatedOracle} from "../../contracts/GatedOracle.sol";
import {ICheckedOracle} from "../../contracts/interfaces/ICheckedOracle.sol";

import {MockHydraChainlinkOracle} from "./mocks/MockHydraChainlinkOracle.sol";
import {RevertingHydraChainlinkOracle} from "./mocks/RevertingHydraChainlinkOracle.sol";
import {MockRoundSource} from "./mocks/MockRoundSource.sol";

contract GatedQuoteAdapterTest is Test {
    MockRoundSource usdtSource; // DIA USDT/USD
    MockHydraChainlinkOracle usdtCheck; // USDC→USDT EMA
    GatedOracle usdt; // the quote gate
    MockHydraChainlinkOracle ethInUsdt; // USDT→ETH EMA
    GatedQuoteAdapter check; // ETH check: EMA × gated USDT
    MockRoundSource ethSource; // DIA ETH/USD
    GatedOracle eth; // the dependent gate

    address owner = address(0xA11CE);
    address tc = address(0xAA7E1);

    function setUp() public {
        vm.warp(1_000_000);
        usdtSource = new MockRoundSource();
        usdtSource.set(1e8, block.timestamp - 60);
        usdtCheck = new MockHydraChainlinkOracle();
        usdtCheck.pushAnswer(1e8);
        usdt = new GatedOracle("USDT/USD", 1, owner, address(usdtSource), address(usdtCheck), 300, tc);

        ethInUsdt = new MockHydraChainlinkOracle();
        ethInUsdt.pushAnswer(2_000e8);
        check = new GatedQuoteAdapter(address(ethInUsdt), address(usdt));

        ethSource = new MockRoundSource();
        ethSource.set(2_000e8, block.timestamp - 60);
        eth = new GatedOracle("ETH/USD", 1, owner, address(ethSource), address(check), 500, tc);
    }

    function testProductOfEmaAndAcceptedQuote() public view {
        assertEq(check.latestAnswer(), 2_000e8);
        assertEq(check.getAnswer(0), 2_000e8);
        assertEq(check.decimals(), 8);
    }

    function testUnavailableWhileTheQuoteHasAnEligibleRound() public {
        vm.warp(block.timestamp + 60);
        usdtSource.set(1.02e8, block.timestamp); // in the USDT band, not yet poked
        assertEq(check.latestAnswer(), 0);

        // a dependent value at the edge under the old quote waits for the quote
        ethSource.set(2_098e8, block.timestamp);
        vm.expectRevert(ICheckedOracle.CheckPriceUnavailable.selector);
        eth.poke();

        usdt.poke(); // anyone
        assertEq(check.latestAnswer(), 2_040e8);
        eth.poke();
        assertEq(eth.latestAnswer(), 2_098e8);
    }

    function testAQuoteRoundDatedWithinTheLeadBlocksDependentsUntilPoked() public {
        uint256 ahead = block.timestamp + 30;
        usdtSource.set(1.02e8, ahead); // in band, dated ahead of the chain: eligible at once
        (bool ok, , , ) = usdt.previewPoke();
        assertTrue(ok);
        assertEq(check.latestAnswer(), 0);

        ethSource.set(2_098e8, block.timestamp);
        vm.expectRevert(ICheckedOracle.CheckPriceUnavailable.selector);
        eth.poke();

        usdt.poke();
        assertEq(check.latestAnswer(), 2_040e8);
        eth.poke();
        assertEq(eth.latestAnswer(), 2_098e8);
    }

    function testAQuoteRoundDatedBeyondTheLeadDoesNotBlockDependents() public {
        usdtSource.set(1.02e8, block.timestamp + 1 days);
        (bool ok, , , ) = usdt.previewPoke();
        assertFalse(ok);
        assertEq(check.latestAnswer(), 2_000e8);
        ethSource.set(2_010e8, block.timestamp);
        eth.poke();
        assertEq(eth.latestAnswer(), 2_010e8);
    }

    function testARefusedQuoteRoundDoesNotBlockDependents() public {
        vm.warp(block.timestamp + 60);
        usdtSource.set(1.5e8, block.timestamp); // out of the USDT band
        assertEq(check.latestAnswer(), 2_000e8);
        ethSource.set(2_010e8, block.timestamp);
        eth.poke();
    }

    function testDeadEmaOrQuoteIsUnavailable() public {
        vm.etch(address(ethInUsdt), address(new RevertingHydraChainlinkOracle()).code);
        assertEq(check.latestAnswer(), 0);
    }
}
