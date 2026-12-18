// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {BeaconProxy} from "oz5/proxy/beacon/BeaconProxy.sol";
import {UpgradeableBeacon} from "oz5/proxy/beacon/UpgradeableBeacon.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {Math} from "oz5/utils/math/Math.sol";
import {HODLARToken} from "./HODLARToken.sol";
import {StrategyAccount} from "./StrategyAccount.sol";
import {
    Recipe,
    Automation,
    Forbidden,
    Book,
    Config,
    Strategy,
    Venues,
    Kind,
    Action,
    IPosition,
    ILooperPosition,
    IActivity,
    Invalid
} from "./Types.sol";

/// @dev Linked library. All deployments and position calls originate from the vault proxy.
library Registry {
    function accrue(uint256 active, uint256 bps, uint256 elapsed) external pure returns (uint256) {
        uint256 exponent = bps * elapsed * 1e18 / (10000 * 365 days);
        if (exponent == 0 || active == 0) return active;
        return Math.mulDiv(active, uint256(FixedPointMathLib.expWad(int256(exponent))), 1e18);
    }

    /// @dev The digest identifies an immutable set of exact batches. Replacing a grant cannot
    /// alter limits under a different digest or reset a running cooldown for this operator.
    function restrict(Automation storage a, Recipe[] calldata recipes) external returns (bytes32 digest) {
        if (recipes.length == 0) revert Invalid();
        digest = keccak256(abi.encode(recipes));
        for (uint256 i; i < recipes.length; ++i) {
            Recipe calldata r = recipes[i];
            bytes32 key = keccak256(abi.encode(digest, r.id, r.opsHash));
            uint256 prior = a.cooldown[key];
            if (r.cooldown == 0 || (prior != 0 && prior != r.cooldown)) revert Invalid();
            a.cooldown[key] = r.cooldown;
        }
    }

    function consume(Automation storage a, bytes32 digest, uint256 id, bytes32 opsHash) external {
        uint256 delay = a.cooldown[keccak256(abi.encode(digest, id, opsHash))];
        bytes32 slot = keccak256(abi.encode(msg.sender, id, opsHash));
        if (delay == 0 || block.timestamp < a.nextAllowed[slot]) revert Forbidden();
        a.nextAllowed[slot] = block.timestamp + delay;
    }

    function bootstrap(Book storage b, Venues calldata v, address implementation) external returns (HODLARToken) {
        if (
            address(v.hollar) == address(0) || v.bil.asset() != address(v.hollar) || v.bilReceipt == address(0)
                || v.bilPool.getReserveData(v.bilUnderlying).aTokenAddress != v.bilReceipt
        ) revert Invalid();
        b.venues = v;
        b.beacon = address(new UpgradeableBeacon(implementation, address(this)));
        b.entries[0].account = address(this);
        return new HODLARToken();
    }

    function add(Book storage b, Kind kind, uint256 position, Config calldata c) external returns (uint256 id) {
        id = ++b.lastId;
        Strategy storage s = b.entries[id];
        s.kind = kind;
        if (kind == Kind.Account) {
            if (position == 0) {
                s.account = address(new BeaconProxy(b.beacon, abi.encodeCall(StrategyAccount.initialize, (c.pool))));
                b.created[s.account] = true;
            } else {
                if (position > type(uint160).max) revert Invalid();
                s.account = address(uint160(position));
                if (!b.created[s.account]) revert Invalid();
            }
        } else if (kind == Kind.Looper) {
            if (position != 0) {
                s.account = b.venues.factory.predict(position);
                s.tokenId = position;
            }
        } else {
            revert Invalid();
        }
        if (s.account != address(0)) {
            if (b.registered[s.account]) revert Invalid();
            b.registered[s.account] = true;
        }
        emit IActivity.StrategyAdded(id, kind, s.account);
        configure(b, id, c);
    }

    function configure(Book storage b, uint256 id, Config calldata c) public {
        Strategy storage s = b.entries[id];
        if (s.kind == Kind.Account) {
            StrategyAccount account = StrategyAccount(s.account);
            if (address(c.pool) == address(0) || c.pool != account.pool()) revert Invalid();
            if (c.pool.getUserEMode(s.account) != c.eMode) account.setEMode(c.eMode);
        } else if (s.kind == Kind.Looper) {
            ILooperPosition.Params memory p = c.looper;
            if (
                c.pool != b.venues.factory.pool() || p.leverage < 1e18 || p.collateral == p.feeAsset
                    || p.collateral == address(b.venues.synthetic) || p.debt == address(b.venues.synthetic)
                    || p.feeAsset == address(b.venues.synthetic) || p.eMode != c.eMode
            ) revert Invalid();
            if (s.account != address(0)) {
                IPosition pos = IPosition(s.account);
                if (pos.owner() != address(this)) revert Invalid();
                pos.setSlippage(p.slippageBps);
                pos.setFeeReserve(p.feeReserve);
                // Other parameters were fixed at open. Never silently accept a different pair or HF.
                ILooperPosition.Params memory existing = pos.params();
                if (existing.leverage > p.leverage) revert Invalid();
                p.leverage = existing.leverage;
                if (keccak256(abi.encode(existing)) != keccak256(abi.encode(p))) revert Invalid();
            }
        } else if (id != 0 || address(c.pool) != address(0)) {
            revert Invalid();
        }

        for (uint256 i; i < c.swaps.length; i++) {
            if (c.swaps[i].maxSlippageBps >= 10000 || c.swaps[i].route.length > 9) revert Invalid();
        }
        for (uint256 i; i < c.lpPools.length; i++) {
            if (c.lpPools[i].maxSlippageBps >= 10000) revert Invalid();
        }
        s.config = c;
        emit IActivity.StrategyConfigured(id);
    }

    function remove(Book storage b, uint256 id) external {
        Strategy storage s = b.entries[id];
        if (s.kind == Kind.Idle || s.virtualAmount != 0) revert Invalid();
        delete b.registered[s.account];
        delete b.entries[id];
        emit IActivity.StrategyRemoved(id);
    }

    function value(Book storage b, uint256 id, uint256 amount) external {
        Strategy storage s = b.entries[id];
        if (s.kind != Kind.Account || address(b.venues.synthetic) == address(0) || amount == s.virtualAmount) {
            revert Invalid();
        }
        StrategyAccount account = StrategyAccount(s.account);
        address token = address(b.venues.synthetic);
        if (amount > s.virtualAmount) {
            uint256 delta = amount - s.virtualAmount;
            b.venues.synthetic.mint(s.account, delta);
            account.market(Action.Supply, token, delta);
        } else {
            uint256 delta = s.virtualAmount - amount;
            if (account.market(Action.Withdraw, token, delta) != delta) revert Invalid();
            account.send(token, delta);
            b.venues.synthetic.burn(address(this), delta);
        }
        s.virtualAmount = amount;
        emit IActivity.CollateralValued(id, amount);
    }
}
