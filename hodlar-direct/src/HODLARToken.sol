// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {ERC20, ERC20Permit} from "oz5/token/ERC20/extensions/ERC20Permit.sol";
import {Forbidden} from "./Types.sol";

contract HODLARToken is ERC20Permit {
    address public immutable vault;

    constructor() ERC20("HODLAR", "HODLAR") ERC20Permit("HODLAR") {
        vault = msg.sender;
    }

    // Only the request path may escrow shares. Direct transfers would have no owner record.
    function _update(address from, address to, uint256 amount) internal override {
        if (to == vault && msg.sender != vault) revert Forbidden();
        if (from == vault && to != address(0)) revert Forbidden();
        super._update(from, to, amount);
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != vault) revert Forbidden();
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        if (msg.sender != vault) revert Forbidden();
        _burn(vault, amount);
    }
}
