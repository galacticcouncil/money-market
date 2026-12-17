// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.10;

import {CheckedOracle} from "./CheckedOracle.sol";
import {IGatedOracle} from "./interfaces/IGatedOracle.sol";
import {AggregatorV3Interface} from "./dependencies/chainlink/AggregatorV3Interface.sol";

/// @notice A CheckedOracle fed from a source feed (DIA) instead of a pusher.
/// The constructor applies the timestamp and band checks to the source seed.
/// Anyone may `poke()`: it copies the source's latest round when that round is
/// newer than the last one copied and within `maxDiffBps` of the check feed,
/// and reverts otherwise, leaving the stored price as it was. The check feed
/// can only veto a round, so every stored price is a source price (or an owner
/// push via the inherited `setPrice` / `setPriceUnchecked`, which also move the source cutoff
/// to that moment). `thresholdAdmin`
/// can retune `maxDiffBps` without a full governance cycle and nothing else.
contract GatedOracle is CheckedOracle, IGatedOracle {
    /// @notice How far ahead of the block a source round may be dated. DIA stamps its rounds a few
    /// seconds into the future; a round dated further out is refused, since as the cursor it
    /// would make every honest round until then look stale.
    uint256 public constant MAX_SOURCE_LEAD = 60;

    address public override source;
    uint256 public override sourceUpdatedAt;
    address public override thresholdAdmin;
    uint256 public override voidedSourceAt;

    constructor(
        string memory description_,
        uint256 version_,
        address initialOwner,
        address source_,
        address checkOracle_,
        uint256 maxDiffBps_,
        address thresholdAdmin_
    )
        CheckedOracle(
            description_,
            version_,
            initialOwner,
            _seedFromSource(source_),
            checkOracle_,
            maxDiffBps_,
            address(0)
        )
    {
        _validateRound(latestAnswer(), sourceUpdatedAt);
        source = source_;

        emit SourceUpdated(address(0), source_);
        _setThresholdAdmin(thresholdAdmin_);
    }

    // ---------------------------------------------------------------------
    // price updates
    // ---------------------------------------------------------------------

    function poke() external override returns (int256 price) {
        uint256 updatedAt;
        (price, updatedAt) = _sourceRound(source);

        if (updatedAt <= sourceUpdatedAt)
            revert StaleSourceRound(updatedAt, sourceUpdatedAt);
        if (updatedAt == voidedSourceAt) revert VoidedSourceRound(updatedAt);
        _validateRound(price, updatedAt);

        sourceUpdatedAt = updatedAt;
        uint80 roundId = _setPrice(price);

        emit Poked(roundId, price, updatedAt);
    }

    // ---------------------------------------------------------------------
    // views
    // ---------------------------------------------------------------------

    /// @notice Whether `poke()` would store the source's latest round right
    /// now. `deviationBps` is reported whenever both feeds answer, also for a
    /// round `poke` would refuse as stale.
    function previewPoke()
        external
        view
        override
        returns (bool ok, int256 price, uint256 updatedAt, uint256 deviationBps)
    {
        bool live;
        (live, price, updatedAt) = _trySourceRound(source);
        if (!live) return (false, price, updatedAt, 0);

        bool fresh = updatedAt > sourceUpdatedAt &&
            updatedAt <= block.timestamp + MAX_SOURCE_LEAD &&
            updatedAt != voidedSourceAt;
        if (!checked()) return (fresh, price, updatedAt, 0);

        (bool hasCheck, uint256 check) = _checkPrice();
        if (!hasCheck) return (false, price, updatedAt, 0);

        uint256 p = uint256(price);
        deviationBps = _deviationBps(p, check);
        ok = fresh && _withinBand(p, check);
    }

    // ---------------------------------------------------------------------
    // configuration (owner)
    // ---------------------------------------------------------------------

    /// @notice Swaps the source. The next `poke` copies the new source's
    /// latest round, checked as usual.
    /// @notice Swaps the source. A new source's latest round is eligible on the next `poke`,
    /// checked as usual; reapplying the current source keeps the cursor.
    function setSource(address source_) external override onlyOwner {
        if (source_ == address(this)) revert InvalidSource();
        _validateSource(source_);

        emit SourceUpdated(source, source_);
        if (source_ != source) sourceUpdatedAt = 0;
        source = source_;
    }

    function setMaxDiffBps(uint256 maxDiffBps_) external override {
        if (msg.sender != owner() && msg.sender != thresholdAdmin)
            revert NotThresholdSetter();
        _setMaxDiffBps(maxDiffBps_);
    }

    function setThresholdAdmin(
        address thresholdAdmin_
    ) external override onlyOwner {
        _setThresholdAdmin(thresholdAdmin_);
    }

    // ---------------------------------------------------------------------
    // internals
    // ---------------------------------------------------------------------

    /// @dev A price set by hand also sets the source cutoff to now, so a source round published
    /// before the correction can't replace it on the next poke. A round already visible with a
    /// future timestamp would still pass the cutoff once the clock reaches it, so that exact round
    /// is voided — the cursor itself isn't moved into the future, which would lock out every
    /// honest round in between.
    function _afterManualPrice() internal override {
        if (block.timestamp > sourceUpdatedAt) sourceUpdatedAt = block.timestamp;
        (bool live, , uint256 visible) = _trySourceRound(source);
        if (live && visible > sourceUpdatedAt) voidedSourceAt = visible;
    }

    function _setThresholdAdmin(address thresholdAdmin_) internal {
        emit ThresholdAdminUpdated(thresholdAdmin, thresholdAdmin_);
        thresholdAdmin = thresholdAdmin_;
    }

    /// @dev Capture one source observation for the parent constructor's price
    /// and our timestamp. The constructor body validates it once the check feed is set.
    function _seedFromSource(address source_) private returns (int256 price) {
        (price, sourceUpdatedAt) = _validateSource(source_);
    }

    function _validateRound(int256 price, uint256 updatedAt) private view {
        if (updatedAt > block.timestamp + MAX_SOURCE_LEAD)
            revert FutureSourceRound(updatedAt, block.timestamp);
        _requireInBand(price);
    }

    /// @dev The source must answer in this oracle's decimals and have a live
    /// round now.
    function _validateSource(
        address source_
    ) internal view returns (int256 price, uint256 updatedAt) {
        if (source_ == address(0)) revert InvalidSource();
        try AggregatorV3Interface(source_).decimals() returns (uint8 d) {
            if (d != decimals) revert InvalidSource();
        } catch {
            revert InvalidSource();
        }
        return _sourceRound(source_);
    }

    function _sourceRound(
        address source_
    ) internal view returns (int256 price, uint256 updatedAt) {
        bool live;
        (live, price, updatedAt) = _trySourceRound(source_);
        if (!live) revert SourceUnavailable();
    }

    function _trySourceRound(
        address source_
    ) internal view returns (bool live, int256 price, uint256 updatedAt) {
        try AggregatorV3Interface(source_).latestRoundData() returns (
            uint80,
            int256 answer,
            uint256,
            uint256 roundUpdatedAt,
            uint80
        ) {
            return (answer > 0 && roundUpdatedAt != 0, answer, roundUpdatedAt);
        } catch {
            return (false, 0, 0);
        }
    }
}
