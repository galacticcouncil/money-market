// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IERC20, SafeERC20} from "oz5/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "oz5/utils/math/SafeCast.sol";
import {StrategyAccount} from "./StrategyAccount.sol";
import {Trade} from "./Trade.sol";
import {
    Book,
    Config,
    Strategy,
    Venues,
    Kind,
    Action,
    Op,
    Hop,
    LpPool,
    SwapPair,
    IPosition,
    ILooperPosition,
    IActivity,
    Invalid,
    Forbidden,
    BadFill
} from "./Types.sol";

library Operations {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    function pull(address token, address from, uint256 amount, bool scaled) external returns (uint256 received) {
        uint256 beforeBalance = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(from, address(this), amount);
        received = IERC20(token).balanceOf(address(this)) - beforeBalance;
        if (received == 0 || (scaled ? received + 1 < amount : received != amount)) revert BadFill();
    }

    function transfer(address token, address to, uint256 amount) external {
        IERC20(token).safeTransfer(to, amount);
    }

    function pay(Venues storage v, address owner, uint256 owed) external returns (uint256 idle) {
        idle = v.hollar.balanceOf(address(this));
        if (idle > owed) idle = owed;
        if (idle != 0) IERC20(address(v.hollar)).safeTransfer(owner, idle);
        if (idle < owed) v.hollar.mint(owner, owed - idle);
    }

    function run(Book storage b, uint256 id, Op calldata op) external {
        Strategy storage s = b.entries[id];
        if (id != 0 && s.kind == Kind.Idle) revert Invalid();
        Action action = op.action;
        address synthetic = address(b.venues.synthetic);
        if (synthetic != address(0) && (op.asset == synthetic || op.other == synthetic)) revert Forbidden();
        if (s.virtualAmount != 0) {
            address receipt = s.config.pool.getReserveData(synthetic).aTokenAddress;
            if (op.asset == receipt || op.other == receipt) revert Forbidden();
        }
        if (action != Action.LooperOpen && (op.leverage != 0 || op.feeBudget != 0)) revert Invalid();
        bool trading = action >= Action.Swap && action <= Action.RemoveLiquidity;
        if (!trading && op.other != address(0)) revert Invalid();
        if (action > Action.RemoveLiquidity && action != Action.SweepRewards && op.asset != address(0)) {
            revert Invalid();
        }
        bool noAmount = action == Action.BilClaim || action == Action.SweepRewards || action == Action.ClaimRewards
            || action == Action.LooperClose;
        if (noAmount != (op.amount == 0) && action != Action.LooperResume && action != Action.LooperCancel) {
            revert Invalid();
        }

        address input = op.asset;
        address output = op.other;
        uint256 amount = op.amount;
        uint256 received;
        if (action <= Action.Repay) {
            if (s.kind != Kind.Account) revert Forbidden();
            received = _account(s, op);
            output = input;
        } else if (trading) {
            if (s.kind == Kind.Looper) revert Forbidden();
            received = _trade(b, s, op);
        } else if (action <= Action.LooperCancel) {
            if (s.kind != Kind.Looper) revert Forbidden();
            input = _looper(b, id, s, op);
        } else if (action <= Action.SweepRewards) {
            if (id == 0 || s.account == address(0)) revert Forbidden();
            _rewards(b, id, s, op);
        } else {
            if (id != 0) revert Forbidden();
            (input, amount, output, received) = _bil(b.venues, op);
        }
        emit IActivity.OpExecuted(id, action, input, amount, output, received);
    }

    function _contains(address[] storage list, address token) private view returns (bool) {
        for (uint256 i; i < list.length; i++) {
            if (list[i] == token) return true;
        }
        return false;
    }

    function _account(Strategy storage s, Op calldata op) private returns (uint256) {
        StrategyAccount account = StrategyAccount(s.account);
        Config storage c = s.config;
        if (op.action == Action.Fund || op.action == Action.Defund) {
            if (!_contains(c.liquid, op.asset)) revert Forbidden();
            if (op.action == Action.Fund) IERC20(op.asset).safeTransfer(s.account, op.amount);
            else account.send(op.asset, op.amount);
            return op.amount;
        }
        bool debt = op.action == Action.Borrow || op.action == Action.Repay;
        if (!_contains(debt ? c.debt : c.collateral, op.asset)) revert Forbidden();
        return account.market(op.action, op.asset, op.amount);
    }

    function _bounds(Config storage c, Op calldata op) private view returns (uint16, Hop[] memory) {
        if (op.action == Action.Swap) {
            for (uint256 i; i < c.swaps.length; i++) {
                SwapPair storage pair = c.swaps[i];
                if (pair.assetIn == op.asset && pair.assetOut == op.other) return (pair.maxSlippageBps, pair.route);
            }
        } else {
            bool add = op.action == Action.AddLiquidity;
            for (uint256 i; i < c.lpPools.length; i++) {
                LpPool storage lp = c.lpPools[i];
                if (lp.share == (add ? op.other : op.asset) && lp.leg == (add ? op.asset : op.other)) {
                    return (lp.maxSlippageBps, new Hop[](0));
                }
            }
        }
        revert Forbidden();
    }

    function _trade(Book storage b, Strategy storage s, Op calldata op) private returns (uint256) {
        (uint16 bps, Hop[] memory hops) = _bounds(s.config, op);
        if (s.kind == Kind.Idle) return Trade.run(op, b.pricing[op.asset], b.pricing[op.other], bps, hops);
        return StrategyAccount(s.account).trade(op, b.pricing[op.asset], b.pricing[op.other], bps, hops);
    }

    function _bil(Venues storage v, Op calldata op) private returns (address, uint256, address, uint256) {
        address hollar = address(v.hollar);
        if (op.action == Action.BilDeposit) {
            uint256 beforeShares = IERC20(v.bilReceipt).balanceOf(address(this));
            IERC20(hollar).forceApprove(address(v.bil), op.amount.toUint128());
            uint256 shares = v.bil.deposit(op.amount, address(this));
            IERC20(hollar).forceApprove(address(v.bil), 0);
            // The approved BIL market pulls asset 550 through the multicurrency precompile.
            v.bilPool.supply(v.bilUnderlying, shares, address(this), 0);
            uint256 received = IERC20(v.bilReceipt).balanceOf(address(this)) - beforeShares;
            if (received == 0) revert BadFill();
            return (hollar, op.amount, v.bilReceipt, received);
        }
        if (op.action == Action.BilRequestRedeem) {
            if (v.bilPool.withdraw(v.bilUnderlying, op.amount, address(this)) != op.amount) revert BadFill();
            uint256 requestId = v.bil.requestRedeem(op.amount, address(this), address(this));
            emit IActivity.BilQueued(requestId, op.amount);
            return (v.bilReceipt, op.amount, address(v.bil), op.amount);
        }
        uint256 claimable = v.bil.maxRedeem(address(this));
        if (claimable == 0) revert Invalid();
        uint256 paid = v.bil.redeem(claimable, address(this), address(this));
        return (address(v.bil), claimable, hollar, paid);
    }

    function _looper(Book storage b, uint256 id, Strategy storage s, Op calldata op) private returns (address) {
        ILooperPosition.Params memory p = s.config.looper;
        address factory = address(b.venues.factory);
        IPosition pos = IPosition(s.account);
        if (op.action == Action.LooperOpen) {
            if (s.account != address(0) || op.leverage > p.leverage || op.leverage <= 1e18) revert Invalid();
            p.leverage = op.leverage;
            IERC20(p.collateral).forceApprove(factory, op.amount.toUint128());
            if (op.feeBudget > 0) IERC20(p.feeAsset).forceApprove(factory, op.feeBudget.toUint128());
            (s.tokenId, s.account) = b.venues.factory.open(p, op.amount, op.feeBudget);
            if (IPosition(s.account).owner() != address(this) || b.registered[s.account]) revert Invalid();
            b.registered[s.account] = true;
            IERC20(p.collateral).forceApprove(factory, 0);
            if (op.feeBudget > 0) IERC20(p.feeAsset).forceApprove(factory, 0);
            emit IActivity.LooperOpened(id, s.tokenId, s.account);
        } else {
            if (pos.owner() != address(this)) revert Forbidden();
            if (op.action == Action.LooperDeposit) {
                IERC20(p.collateral).forceApprove(factory, op.amount.toUint128());
                b.venues.factory.deposit(s.tokenId, op.amount);
                IERC20(p.collateral).forceApprove(factory, 0);
            } else if (op.action == Action.LooperWithdraw) {
                pos.withdraw(op.amount);
            } else if (op.action == Action.LooperClose) {
                pos.close();
            } else if (op.action == Action.LooperFee) {
                IERC20(p.feeAsset).safeTransfer(s.account, op.amount);
                return p.feeAsset;
            } else if (op.action == Action.LooperResume) {
                pos.resume(op.amount.toUint128());
            } else {
                pos.cancel(op.amount.toUint128());
            }
        }
        return p.collateral;
    }

    function _rewards(Book storage b, uint256 id, Strategy storage s, Op calldata op) private {
        Config storage c = s.config;
        if (op.action == Action.ClaimRewards) {
            if (c.rewardTokens.length == 0 || c.rewardSources.length == 0) revert Invalid();
            for (uint256 i; i < c.rewardTokens.length; i++) {
                address token = c.rewardTokens[i];
                if (token == address(b.venues.synthetic)) revert Forbidden();
                uint256 claimed = b.venues.rewards
                    .claimRewardsOnBehalf(c.rewardSources, type(uint256).max, s.account, address(this), token);
                emit IActivity.RewardsClaimed(id, token, claimed);
            }
            return;
        }
        address asset = op.asset;
        if (
            !_contains(c.rewardTokens, asset) || _contains(c.collateral, asset) || _contains(c.debt, asset)
                || _contains(c.rewardSources, asset)
        ) revert Forbidden();
        uint256 amount = IERC20(asset).balanceOf(s.account);
        if (amount == 0) revert Invalid();
        if (s.kind == Kind.Account) {
            StrategyAccount(s.account).send(asset, amount);
        } else {
            // Fixed ERC20.transfer to this vault. The position also blocks its reserve and fee tokens.
            bytes memory result =
                IPosition(s.account).execute(asset, 0, abi.encodeCall(IERC20.transfer, (address(this), amount)));
            if (result.length != 0 && !abi.decode(result, (bool))) revert BadFill();
        }
        emit IActivity.RewardsSwept(id, asset, amount);
    }
}
