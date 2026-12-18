// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {IERC20, SafeERC20} from "oz5/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "oz5/utils/math/SafeCast.sol";
import {IAavePool, Action, Op, Pricing, Hop, Invalid, Forbidden} from "./Types.sol";
import {Trade} from "./Trade.sol";

/// @dev One proxy per Aave user. No manager, delegation, arbitrary calls or user-supplied recipient.
contract StrategyAccount is Initializable {
    using SafeERC20 for IERC20;
    address public vault;
    IAavePool public pool;

    constructor() {
        _disableInitializers();
    }

    modifier onlyVault() {
        if (msg.sender != vault) revert Forbidden();
        _;
    }

    function initialize(IAavePool pool_) external initializer {
        vault = msg.sender;
        pool = pool_;
    }

    function setEMode(uint8 mode) external onlyVault {
        pool.setUserEMode(mode);
    }

    function send(address token, uint256 amount) external onlyVault {
        IERC20(token).safeTransfer(vault, amount);
    }

    function trade(Op calldata op, Pricing calldata input, Pricing calldata output, uint16 bps, Hop[] calldata hops)
        external
        onlyVault
        returns (uint256)
    {
        return Trade.run(op, input, output, bps, hops);
    }

    function market(Action action, address token, uint256 amount) external onlyVault returns (uint256 used) {
        if (action == Action.Withdraw) return pool.withdraw(token, amount, address(this));
        if (action == Action.Borrow) {
            pool.borrow(token, amount, 2, 0, address(this));
            return amount;
        }
        IERC20(token).forceApprove(address(pool), SafeCast.toUint128(amount));
        if (action == Action.Supply) {
            pool.supply(token, amount, address(this), 0);
            used = amount;
        } else if (action == Action.Repay) {
            used = pool.repay(token, amount, 2, address(this));
        } else {
            revert Invalid();
        }
        IERC20(token).forceApprove(address(pool), 0);
    }
}
