// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Math} from "oz5/utils/math/Math.sol";
import {IERC20Metadata} from "oz5/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeCast} from "oz5/utils/math/SafeCast.sol";
import {Action, Op, Pricing, Hop, Invalid, BadFill} from "./Types.sol";

/// @dev All payloads run as the holder. Only the route and limits selected by governance reach this code.
library Trade {
    using SafeCast for uint256;
    address internal constant DISPATCH = 0x0000000000000000000000000000000000000401;

    function run(Op calldata op, Pricing memory input, Pricing memory output, uint16 bps, Hop[] memory hops)
        internal
        returns (uint256 received)
    {
        IERC20Metadata a = IERC20Metadata(op.asset);
        IERC20Metadata b = IERC20Metadata(op.other);
        uint256 p = input.oracle.getAssetPrice(input.priceAsset);
        uint256 q = output.oracle.getAssetPrice(output.priceAsset);
        if (p == 0 || q == 0 || bps >= 10000 || op.amount == 0 || a == b) revert Invalid();
        uint256 denominator = q * 10000 * 10 ** uint256(a.decimals());
        uint256 numerator = p * (10000 - bps) * 10 ** uint256(b.decimals());
        uint128 floor = Math.mulDiv(op.amount, numerator, denominator, Math.Rounding.Ceil).toUint128();
        bytes memory data = encode(op.action, input.id, output.id, op.amount.toUint128(), floor, hops);
        uint256 beforeOut = b.balanceOf(address(this));
        (bool ok,) = DISPATCH.call(data);
        if (!ok) revert BadFill();
        received = b.balanceOf(address(this)) - beforeOut;
        if (received < floor) revert BadFill();
    }

    function encode(Action action, uint32 src, uint32 dst, uint128 amount, uint128 floor, Hop[] memory hops)
        internal
        pure
        returns (bytes memory)
    {
        if (action == Action.AddLiquidity) {
            // Stableswap.add_assets_liquidity(pool, vec![AssetAmount], min_shares)
            return abi.encodePacked(hex"460c", le(dst), hex"04", le(src), le128(amount), le128(floor));
        }
        if (action == Action.RemoveLiquidity) {
            return abi.encodePacked(hex"4605", le(src), le(dst), le128(amount), le128(floor));
        }
        if (action != Action.Swap || hops.length > 9) revert Invalid();
        // Router.sell, SCALE compact Vec<Trade>. Empty selects the stored route.
        bytes memory route = abi.encodePacked(uint8(hops.length << 2));
        uint32 current = src;
        for (uint256 i; i < hops.length; i++) {
            Hop memory h = hops[i];
            if (h.venue > 5 || (h.venue != 2 && h.pool != 0)) revert Invalid();
            route = abi.encodePacked(route, h.venue);
            if (h.venue == 2) route = abi.encodePacked(route, le(h.pool));
            route = abi.encodePacked(route, le(current), le(h.assetOut));
            current = h.assetOut;
        }
        if (hops.length != 0 && current != dst) revert Invalid();
        return abi.encodePacked(hex"4300", le(src), le(dst), le128(amount), le128(floor), route);
    }

    function le(uint32 x) private pure returns (uint32) {
        return x >> 24 | ((x >> 8) & 0xff00) | ((x << 8) & 0xff0000) | (x << 24);
    }

    function le128(uint128 x) private pure returns (bytes memory) {
        return abi.encodePacked(le(uint32(x)), le(uint32(x >> 32)), le(uint32(x >> 64)), le(uint32(x >> 96)));
    }
}
