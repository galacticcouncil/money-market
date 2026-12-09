// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.10;

import {IHydraChainlinkOracle} from "./dependencies/hydra-chainlink/IHydraChainlinkOracle.sol";
import {IGatedOracle} from "./interfaces/IGatedOracle.sol";

/// @notice A check feed quoted through a gated quote: `assetToX × quote`, e.g. a USDT-quoted EMA
/// times the gated USDT/USD. While the quote gate holds a newer round it would accept — or a newer
/// one still dated in the future — this answers 0, check unavailable, so no dependent gate is
/// checked against a quote about to move. Poking the quote, which anyone may do, unblocks it; a
/// newer round the quote refuses as out of band doesn't block dependents.
contract GatedQuoteAdapter is IHydraChainlinkOracle {
    uint8 public constant override decimals = 8;
    uint256 internal constant ONE = 1e8;

    IHydraChainlinkOracle public immutable assetToX;
    address public immutable quote;

    constructor(address assetToX_, address quote_) {
        require(IHydraChainlinkOracle(assetToX_).decimals() == decimals, "assetToX decimals");
        require(IHydraChainlinkOracle(quote_).decimals() == decimals, "quote decimals");
        assetToX = IHydraChainlinkOracle(assetToX_);
        quote = quote_;
    }

    function latestAnswer() public view override returns (int256) {
        // pending: a round the quote would accept now, or a newer one still dated in the future
        try IGatedOracle(quote).previewPoke() returns (bool ok, int256, uint256 updatedAt, uint256) {
            if (ok) return 0;
            if (updatedAt > block.timestamp && updatedAt > IGatedOracle(quote).sourceUpdatedAt()) return 0;
        } catch {
            return 0;
        }
        int256 a;
        try assetToX.latestAnswer() returns (int256 v) {
            a = v;
        } catch {}
        int256 q = IHydraChainlinkOracle(quote).latestAnswer();
        if (a <= 0 || q <= 0) return 0;
        return int256((uint256(a) * uint256(q)) / ONE);
    }

    function getAnswer(uint256) external view override returns (int256) {
        return latestAnswer();
    }
}
