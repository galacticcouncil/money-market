// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import "forge-std/Test.sol";

import {USDRoundAdapter} from "../../contracts/USDRoundAdapter.sol";
import {GatedOracle} from "../../contracts/GatedOracle.sol";

import {MockHydraChainlinkOracle} from "./mocks/MockHydraChainlinkOracle.sol";
import {RevertingHydraChainlinkOracle} from "./mocks/RevertingHydraChainlinkOracle.sol";
import {MockRoundSource} from "./mocks/MockRoundSource.sol";

contract USDRoundAdapterTest is Test {
    MockHydraChainlinkOracle shareInX; // share priced in the pool's non-HOLLAR asset
    MockRoundSource xToUsd; // that asset's USD round
    MockHydraChainlinkOracle shareInHollar; // the check
    USDRoundAdapter adapter;

    address owner = address(0xA11CE);
    address tc = address(0xAA7E1);

    function setUp() public {
        vm.warp(1_000_000);
        shareInX = new MockHydraChainlinkOracle();
        shareInX.pushAnswer(1.02e8);
        xToUsd = new MockRoundSource();
        xToUsd.set(0.999e8, block.timestamp - 60);
        shareInHollar = new MockHydraChainlinkOracle();
        shareInHollar.pushAnswer(1.0215e8);
        adapter = new USDRoundAdapter(address(shareInX), address(xToUsd), "2-Pool-HUSDC/USD");
    }

    function _gate(uint256 band) internal returns (GatedOracle) {
        return new GatedOracle("2-Pool-HUSDC/USD", 1, owner, address(adapter), address(shareInHollar), band, tc);
    }

    function testProductOnABlockRound() public view {
        (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answered) = adapter.latestRoundData();
        assertEq(answer, int256(uint256(1.02e8) * 0.999e8 / 1e8));
        assertEq(updatedAt, block.timestamp);
        assertEq(startedAt, updatedAt);
        assertEq(roundId, block.number);
        assertEq(roundId, answered);
        assertEq(adapter.latestAnswer(), answer);
        assertEq(adapter.decimals(), 8);
    }

    function testDeadOrNonPositiveLegAnswersZero() public {
        vm.etch(address(shareInX), address(new RevertingHydraChainlinkOracle()).code);
        (, int256 answer, , , ) = adapter.latestRoundData();
        assertEq(answer, 0);

        setUp();
        xToUsd.set(0, block.timestamp);
        (, answer, , , ) = adapter.latestRoundData();
        assertEq(answer, 0);

        setUp();
        xToUsd.setBroken(true);
        (, answer, , , ) = adapter.latestRoundData();
        assertEq(answer, 0);
    }

    function testRejectsWrongDecimals() public {
        xToUsd.setDecimals(18);
        vm.expectRevert("xToUsd decimals");
        new USDRoundAdapter(address(shareInX), address(xToUsd), "x");
    }

    function testGateFollowsTheEmaWithAFlatUsdLeg() public {
        GatedOracle g = _gate(200);

        shareInX.pushAnswer(1.021e8);
        vm.expectRevert();
        g.poke(); // same block: nothing newer

        vm.warp(block.timestamp + 6);
        vm.roll(block.number + 1);
        g.poke(); // the USD leg hasn't moved; the EMA has
        assertEq(g.latestAnswer(), int256(uint256(1.021e8) * 0.999e8 / 1e8));
    }

    function testGateFollowsTheUsdLeg() public {
        GatedOracle g = _gate(200);
        vm.warp(block.timestamp + 60);
        xToUsd.set(0.9995e8, block.timestamp);
        g.poke();
        assertEq(g.latestAnswer(), int256(uint256(1.02e8) * 0.9995e8 / 1e8));
    }

    function testGateRefusesWhenTheUsdLegDisagreesWithThePool() public {
        GatedOracle g = _gate(200);
        int256 held = g.latestAnswer();

        // a bad USD print for the pool's asset: share × 1.10 strays 10 % from the HOLLAR-priced share
        vm.warp(block.timestamp + 60);
        xToUsd.set(1.10e8, block.timestamp);
        vm.expectRevert();
        g.poke();
        assertEq(g.latestAnswer(), held);
    }

    function testTcRetunesThePoolBand() public {
        GatedOracle g = _gate(200);
        vm.warp(block.timestamp + 60);
        xToUsd.set(1.03e8, block.timestamp);
        vm.expectRevert();
        g.poke();

        vm.prank(tc);
        g.setMaxDiffBps(400);
        g.poke();
    }
}
