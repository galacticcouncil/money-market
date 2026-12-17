// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.10;

interface IGatedOracle {
    error InvalidSource();
    error SourceUnavailable();
    error StaleSourceRound(uint256 updatedAt, uint256 sourceUpdatedAt);
    error FutureSourceRound(uint256 updatedAt, uint256 blockTimestamp);
    error NotThresholdSetter();
    error VoidedSourceRound(uint256 updatedAt);

    event SourceUpdated(address indexed previousSource, address indexed newSource);
    event Poked(uint80 indexed roundId, int256 price, uint256 sourceUpdatedAt);
    event ThresholdAdminUpdated(address indexed previousAdmin, address indexed newAdmin);

    function source() external view returns (address);

    /// @notice Source timestamp of the seed or the last round copied by `poke`.
    function sourceUpdatedAt() external view returns (uint256);

    /// @notice A future-dated source round that was visible when a price was set by hand; that
    /// exact round can never be copied. 0 when none.
    function voidedSourceAt() external view returns (uint256);

    function poke() external returns (int256 price);

    function previewPoke()
        external
        view
        returns (bool ok, int256 price, uint256 updatedAt, uint256 deviationBps);

    function setSource(address source_) external;

    /// @notice May set `maxDiffBps` besides the owner; nothing else.
    function thresholdAdmin() external view returns (address);

    function setThresholdAdmin(address thresholdAdmin_) external;
}
