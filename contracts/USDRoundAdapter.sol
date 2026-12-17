// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.10;

import {AggregatorV3Interface} from "./dependencies/chainlink/AggregatorV3Interface.sol";
import {IHydraChainlinkOracle} from "./dependencies/hydra-chainlink/IHydraChainlinkOracle.sol";

/// @notice `assetToX × xToUsd` as a round source for a GatedOracle. The EMA leg has no round of
/// its own, so the round is the block: a gate over this can take a new value in any later block,
/// and its keeper decides when a change is worth a poke. A leg that fails or answers <= 0 makes the
/// answer 0, which a gate treats as no round.
contract USDRoundAdapter {
    uint8 public constant decimals = 8;
    uint256 internal constant ONE = 1e8;

    IHydraChainlinkOracle public immutable assetToX;
    AggregatorV3Interface public immutable xToUsd;
    string public description;

    constructor(address assetToX_, address xToUsd_, string memory description_) {
        require(IHydraChainlinkOracle(assetToX_).decimals() == decimals, "assetToX decimals");
        require(AggregatorV3Interface(xToUsd_).decimals() == decimals, "xToUsd decimals");
        assetToX = IHydraChainlinkOracle(assetToX_);
        xToUsd = AggregatorV3Interface(xToUsd_);
        description = description_;
    }

    function latestRoundData()
        public
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        roundId = uint80(block.number);
        answeredInRound = roundId;
        startedAt = block.timestamp;
        updatedAt = block.timestamp;

        int256 a;
        int256 x;
        try assetToX.latestAnswer() returns (int256 v) {
            a = v;
        } catch {}
        try xToUsd.latestRoundData() returns (uint80, int256 v, uint256, uint256, uint80) {
            x = v;
        } catch {}
        if (a > 0 && x > 0) answer = int256((uint256(a) * uint256(x)) / ONE);
    }

    function latestAnswer() external view returns (int256 answer) {
        (, answer, , , ) = latestRoundData();
    }
}
