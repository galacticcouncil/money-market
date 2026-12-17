// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

/// @dev DIA-adapter-shaped source: `latestRoundData` only, `updatedAt` set by the test.
contract MockRoundSource {
    uint8 public decimals = 8;
    int256 public answer;
    uint256 public updatedAt;
    bool public broken;

    function set(int256 answer_, uint256 updatedAt_) external {
        answer = answer_;
        updatedAt = updatedAt_;
    }

    function setDecimals(uint8 d) external {
        decimals = d;
    }

    function setBroken(bool b) external {
        broken = b;
    }

    function latestRoundData()
        external
        view
        returns (uint80, int256, uint256, uint256, uint80)
    {
        require(!broken, "broken");
        return (uint80(block.number), answer, updatedAt, updatedAt, uint80(block.number));
    }
}
