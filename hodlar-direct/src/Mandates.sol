// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {Registry} from "./Registry.sol";
import {Recipe, Automation, Action, Op, Invalid, Forbidden} from "./Types.sol";

abstract contract Mandates is AccessControlUpgradeable {
    bytes32 public constant ADMIN = DEFAULT_ADMIN_ROLE;
    bytes32 public constant UPGRADER = keccak256("UPGRADER");
    bytes32 public constant GUARDIAN = keccak256("GUARDIAN");
    bytes32 public constant MANAGER = keccak256("MANAGER");
    bytes32 public constant PAUSER = keccak256("PAUSER");
    uint8 public constant DEPOSITS = 1;
    uint8 public constant CLAIMS = 2;
    uint8 public constant BATCHES = 4;
    uint8 public paused;
    uint256 public sequence; // expires outstanding board proposals on management/config changes

    struct Scope {
        address manager;
        uint256 epoch;
        uint256[] strategyIds;
        uint256 opMask;
        bytes32 recipes;
    }

    Automation private _automation;
    mapping(address => Scope) private _scope;
    mapping(address => uint256) private _epoch;
    mapping(address => bytes32) public mandate;

    event RecipesSet(address indexed operator, bytes32 digest);
    event OperatorSet(address indexed manager, address indexed operator, uint256[] strategyIds, uint256 opMask);
    event OperatorRemoved(address indexed operator, address indexed by);
    event MandateSet(address indexed manager, bytes32 hash);
    event Paused(uint8 which, address indexed by);
    event Unpaused(uint8 which, address indexed by);
    error Stopped(uint8 which);

    modifier live(uint8 which) {
        if (paused & which != 0) revert Stopped(which);
        _;
    }

    function _initRoles(address admin, address upgrader, address guardian) internal onlyInitializing {
        if (admin == upgrader || guardian == admin || guardian == upgrader) revert Invalid();
        _setRoleAdmin(UPGRADER, UPGRADER);
        _grantRole(ADMIN, admin);
        _grantRole(UPGRADER, upgrader);
        _grantRole(GUARDIAN, guardian);
        paused = DEPOSITS | CLAIMS | BATCHES;
        emit Paused(paused, msg.sender);
    }

    function grantRole(bytes32 role, address who) public override {
        if (role == PAUSER && hasRole(GUARDIAN, msg.sender)) _grantRole(role, who);
        else super.grantRole(role, who);
    }

    function revokeRole(bytes32 role, address who) public override {
        if ((role == MANAGER || role == PAUSER) && hasRole(GUARDIAN, msg.sender)) _revokeRole(role, who);
        else super.revokeRole(role, who);
    }

    function _grantRole(bytes32 role, address who) internal override returns (bool changed) {
        if (who == address(0)) revert Invalid();
        changed = super._grantRole(role, who);
        if (changed) ++sequence;
    }

    function _revokeRole(bytes32 role, address who) internal override returns (bool changed) {
        changed = super._revokeRole(role, who);
        if (changed) {
            ++sequence;
            if (role == MANAGER) {
                ++_epoch[who]; // also covers renounceRole, including a later re-grant
                delete mandate[who];
            }
        }
    }

    function pause(uint8 which) public {
        if (!hasRole(PAUSER, msg.sender) && !hasRole(GUARDIAN, msg.sender)) revert Forbidden();
        if (which == 0 || which > 7) revert Invalid();
        paused |= which;
        ++sequence;
        emit Paused(which, msg.sender);
    }

    function unpause(uint8 which) public {
        if (!hasRole(ADMIN, msg.sender) && !hasRole(GUARDIAN, msg.sender)) revert Forbidden();
        if (which == 0 || which > 7) revert Invalid();
        paused &= ~which;
        ++sequence;
        emit Unpaused(which, msg.sender);
    }

    function pauseDeposits() external {
        pause(DEPOSITS);
    }

    function pauseClaims() external {
        pause(CLAIMS);
    }

    function pauseBatches() external {
        pause(BATCHES);
    }

    function unpauseDeposits() external {
        unpause(DEPOSITS);
    }

    function unpauseClaims() external {
        unpause(CLAIMS);
    }

    function unpauseBatches() external {
        unpause(BATCHES);
    }

    /// @notice Commit the board's strategy document and clear delegations under the old policy.
    function setMandate(bytes32 hash) external onlyRole(MANAGER) live(BATCHES) {
        mandate[msg.sender] = hash;
        ++_epoch[msg.sender];
        ++sequence;
        emit MandateSet(msg.sender, hash);
    }

    function setOperator(address operator, uint256[] calldata ids, uint256 mask)
        public
        onlyRole(MANAGER)
        live(BATCHES)
    {
        if (
            operator == address(0) || operator == msg.sender || ids.length == 0 || mask == 0
                || mask >> (uint256(type(Action).max) + 1) != 0
        ) revert Invalid();
        Scope memory prior = operatorScope(operator);
        if (prior.manager != address(0) && prior.manager != msg.sender) revert Forbidden();
        for (uint256 i; i < ids.length; i++) {
            if (!_exists(ids[i])) revert Invalid();
        }
        _scope[operator] = Scope(msg.sender, _epoch[msg.sender], ids, mask, 0);
        ++sequence;
        emit OperatorSet(msg.sender, operator, ids, mask);
    }

    /// @notice Board grants for bots add exact strategy, batch hash and cooldown checks
    /// to the standard operator mask. A superseded grant cannot be replayed after revocation.
    function setAutomation(
        address operator,
        uint256[] calldata ids,
        uint256 mask,
        Recipe[] calldata recipes,
        bytes32 policy,
        uint256 expected
    ) external {
        if (policy == 0 || mandate[msg.sender] != policy || sequence != expected) {
            revert Invalid();
        }
        setOperator(operator, ids, mask);
        bytes32 digest = Registry.restrict(_automation, recipes);
        _scope[operator].recipes = digest;
        emit RecipesSet(operator, digest);
    }

    function removeOperator(address operator) external {
        if (!hasRole(GUARDIAN, msg.sender) && (!hasRole(MANAGER, msg.sender) || _scope[operator].manager != msg.sender))
        {
            revert Forbidden();
        }
        delete _scope[operator];
        ++sequence;
        emit OperatorRemoved(operator, msg.sender);
    }

    function operatorScope(address operator) public view returns (Scope memory scope) {
        Scope storage s = _scope[operator];
        if (hasRole(MANAGER, s.manager) && s.epoch == _epoch[s.manager]) scope = s;
    }

    function _authorize(uint256 id, Op[] calldata ops) internal returns (address) {
        if (ops.length == 0) revert Invalid();
        if (hasRole(MANAGER, msg.sender)) return msg.sender;
        Scope memory s = operatorScope(msg.sender);
        if (s.recipes != 0) Registry.consume(_automation, s.recipes, id, keccak256(abi.encode(ops)));
        for (uint256 i; i < ops.length; i++) {
            if (s.opMask & (uint256(1) << uint256(ops[i].action)) == 0) revert Forbidden();
        }
        for (uint256 i; i < s.strategyIds.length; i++) {
            if (s.strategyIds[i] == id) return s.manager;
        }
        revert Forbidden();
    }

    function _exists(uint256 id) internal view virtual returns (bool);
}
