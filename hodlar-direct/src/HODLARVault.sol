// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {UpgradeableBeacon} from "oz5/proxy/beacon/UpgradeableBeacon.sol";
import {IERC20Metadata} from "oz5/token/ERC20/extensions/IERC20Metadata.sol";
import {EnumerableSet} from "oz5/utils/structs/EnumerableSet.sol";
import {Math} from "oz5/utils/math/Math.sol";
import {Book, Config, Strategy, Venues, Kind, Op, Pricing, IActivity, Invalid, BadFill} from "./Types.sol";
import {HODLARToken} from "./HODLARToken.sol";
import {Mandates} from "./Mandates.sol";
import {Registry} from "./Registry.sol";
import {Operations} from "./Operations.sol";

/// @notice Fixed-rate HODLAR. Only the facilitator pays exits. No strategy NAV enters the share price.
contract HODLARVault is Mandates, ReentrancyGuardUpgradeable, UUPSUpgradeable, IActivity {
    using EnumerableSet for EnumerableSet.AddressSet;
    using EnumerableSet for EnumerableSet.UintSet;

    struct Request {
        address owner;
        uint256 hodlar;
        uint256 owed;
        uint256 claimableAt;
    }

    enum Source {
        Deposit,
        Settle,
        Batch
    }

    HODLARToken public hodlar;
    uint256 public depositCap;
    uint256 public minAmount;
    uint256 public fixedAPRBps;
    uint256 public withdrawalDelay;
    uint256 private _active;
    uint256 private _lastAccrual;
    uint256 public activeSupply;
    uint256 public queuedObligations;
    uint256 public lastRequest;
    mapping(uint256 => Request) private _requests;
    EnumerableSet.AddressSet private _stables;
    EnumerableSet.UintSet private _ids;
    Book private _book;
    bool public seeded;

    event Deposited(address indexed user, address indexed token, uint256 amount, uint256 value, uint256 hodlar);
    event HollarDeposited(address indexed user, uint256 burned, uint256 hodlar);
    event Settled(uint256 hollarBurned);
    event DebtBurned(uint256 amount, Source source);
    event WithdrawalRequested(
        uint256 indexed id, address indexed owner, uint256 hodlar, uint256 owed, uint256 claimableAt
    );
    event Claimed(uint256 indexed id, uint256 paidFromIdle, uint256 minted, uint256 remaining);
    event Minted(address indexed to, uint256 value, uint256 hodlar);
    event BilSeeded(address indexed treasury, uint256 shares, uint256 value);
    event ProfitWithdrawn(address indexed token, uint256 amount, address indexed to);
    event ParameterSet(bytes32 indexed name, uint256 value);
    event StableSet(address indexed token, bool allowed);
    event PricingSet(address indexed token, uint32 id, address oracle, address priceAsset);
    event BatchExecuted(uint256 indexed strategyId, address indexed caller, bytes32 opsHash);
    error StalePlan();

    constructor() {
        _disableInitializers();
    }

    function initialize(
        address admin,
        address upgrader,
        address guardian,
        Venues calldata v,
        address accountImplementation
    ) external initializer {
        __ReentrancyGuard_init();
        _initRoles(admin, upgrader, guardian);
        hodlar = Registry.bootstrap(_book, v, accountImplementation);
        _ids.add(0);
        withdrawalDelay = 48 hours;
        _lastAccrual = block.timestamp;
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER) {
        ++sequence;
    }

    function upgradeAccounts(address implementation) external onlyRole(UPGRADER) {
        ++sequence;
        UpgradeableBeacon(_book.beacon).upgradeTo(implementation);
    }

    function beacon() external view returns (address) {
        return _book.beacon;
    }

    function venues() external view returns (Venues memory) {
        return _book.venues;
    }

    function stables() external view returns (address[] memory) {
        return _stables.values();
    }

    function strategies() external view returns (uint256[] memory) {
        return _ids.values();
    }

    function pricing(address token) external view returns (Pricing memory) {
        return _book.pricing[token];
    }

    function collateralValue(uint256 id) external view returns (uint256) {
        return _book.entries[id].virtualAmount;
    }

    function _exists(uint256 id) internal view override returns (bool) {
        return _ids.contains(id);
    }

    function getStrategy(uint256 id) external view returns (Strategy memory) {
        if (!_exists(id)) revert Invalid();
        return _book.entries[id];
    }

    function activeObligations() public view returns (uint256) {
        return Registry.accrue(_active, fixedAPRBps, block.timestamp - _lastAccrual);
    }

    function _accrue() private {
        _active = activeObligations();
        _lastAccrual = block.timestamp;
    }

    function obligations() public view returns (uint256) {
        return activeObligations() + queuedObligations;
    }

    function hodlarPrice() external view returns (uint256) {
        return activeSupply == 0 ? 1e18 : Math.mulDiv(activeObligations(), 1e18, activeSupply);
    }

    function debt() public view returns (uint256 level) {
        (, level) = _book.venues.hollar.getFacilitatorBucket(address(this));
    }

    function mintRoom() public view returns (uint256) {
        (uint256 capacity, uint256 level) = _book.venues.hollar.getFacilitatorBucket(address(this));
        return capacity > level ? capacity - level : 0;
    }

    function deposit(address token, uint256 amount, uint256 minHodlarOut)
        external
        nonReentrant
        live(DEPOSITS)
        returns (uint256 shares)
    {
        bool hollar = token == address(_book.venues.hollar);
        if (!hollar && !_stables.contains(token)) revert Invalid();
        uint256 scale = hollar ? 1 : 10 ** (18 - IERC20Metadata(token).decimals());
        if (amount * scale < minAmount) revert Invalid();
        if (hollar) amount = Math.min(amount, debt());
        uint256 value = amount * scale;
        if (value == 0 || obligations() + value > depositCap) revert Invalid();
        Operations.pull(token, msg.sender, amount, false);
        shares = _issue(msg.sender, value);
        if (shares < minHodlarOut) revert BadFill();
        _settle(Source.Deposit);
        if (hollar) emit HollarDeposited(msg.sender, amount, shares);
        emit Deposited(msg.sender, token, amount, value, shares);
    }

    // Use the unrounded ratio once. Both issuance and withdrawal round down.
    function _issue(address to, uint256 value) private returns (uint256 shares) {
        _accrue();
        shares = activeSupply == 0 ? value : Math.mulDiv(value, activeSupply, _active);
        if (shares == 0 || to == address(this)) revert Invalid();
        activeSupply += shares;
        _active += value;
        hodlar.mint(to, shares);
    }

    /// @notice One governance call pulls the treasury's asset 55 and issues at the referendum valuation.
    function seedBil(address treasury, uint256 shares, uint256 value) external onlyRole(ADMIN) nonReentrant {
        if (seeded || hodlar.totalSupply() != 0 || shares == 0 || paused != 7) revert Invalid();
        seeded = true;
        // Aave stores scaled balances. A transfer can round by one atomic unit.
        uint256 received = Operations.pull(_book.venues.bilReceipt, treasury, shares, true);
        emit BilSeeded(treasury, received, value);
        emit Minted(treasury, value, _issue(treasury, value));
    }

    function mint(address to, uint256 value) external onlyRole(ADMIN) nonReentrant returns (uint256 shares) {
        shares = _issue(to, value);
        emit Minted(to, value, shares);
    }

    function settle() external nonReentrant returns (uint256 burned) {
        burned = _settle(Source.Settle);
        emit Settled(burned);
    }

    function _settle(Source source) private returns (uint256 burned) {
        burned = Math.min(debt(), _book.venues.hollar.balanceOf(address(this)));
        if (burned > 0) {
            _book.venues.hollar.burn(burned);
            emit DebtBurned(burned, source);
        }
    }

    function requestWithdrawal(uint256 shares) external nonReentrant returns (uint256 id) {
        _accrue();
        if (shares == 0 || shares > activeSupply) revert Invalid();
        uint256 owed = Math.mulDiv(shares, _active, activeSupply);
        if (owed == 0 || owed < minAmount) revert Invalid();
        Operations.pull(address(hodlar), msg.sender, shares, false);
        activeSupply -= shares;
        _active -= owed;
        queuedObligations += owed;
        id = ++lastRequest;
        uint256 at = block.timestamp + withdrawalDelay;
        _requests[id] = Request(msg.sender, shares, owed, at);
        emit WithdrawalRequested(id, msg.sender, shares, owed, at);
    }

    function getRequest(uint256 id) external view returns (Request memory) {
        return _requests[id];
    }

    function claimable(uint256 id) public view returns (bool) {
        Request storage r = _requests[id];
        return r.owed != 0 && block.timestamp >= r.claimableAt
            && r.owed <= _book.venues.hollar.balanceOf(address(this)) + mintRoom();
    }

    function claim(uint256 id) external nonReentrant live(CLAIMS) returns (uint256 paid) {
        Request memory r = _requests[id];
        if (r.owed == 0 || block.timestamp < r.claimableAt) revert Invalid();
        delete _requests[id];
        paid = r.owed;
        queuedObligations -= paid;
        hodlar.burn(r.hodlar);
        uint256 idle = Operations.pay(_book.venues, r.owner, paid);
        emit Claimed(id, idle, paid - idle, 0);
    }

    function execute(uint256 id, Op[] calldata ops) external nonReentrant live(BATCHES) {
        _authorize(id, ops);
        _execute(id, ops);
    }

    /// @notice One-shot, expiring calldata for the board and its bot. Any intervening batch invalidates it.
    function executePlan(uint256 id, Op[] calldata ops, uint256 expected, uint256 deadline, bytes32 policy)
        external
        nonReentrant
        live(BATCHES)
    {
        address manager = _authorize(id, ops);
        if (block.timestamp > deadline || sequence != expected || policy == 0 || mandate[manager] != policy) {
            revert StalePlan();
        }
        _execute(id, ops);
    }

    function _execute(uint256 id, Op[] calldata ops) private {
        ++sequence;
        _settle(Source.Batch);
        for (uint256 i; i < ops.length; i++) {
            Operations.run(_book, id, ops[i]);
            _settle(Source.Batch);
        }
        emit BatchExecuted(id, msg.sender, keccak256(abi.encode(ops)));
    }

    function addStrategy(Kind kind, uint256 position, Config calldata c)
        external
        onlyRole(ADMIN)
        nonReentrant
        returns (uint256 id)
    {
        ++sequence;
        id = Registry.add(_book, kind, position, c);
        _ids.add(id);
    }

    function setStrategyConfig(uint256 id, Config calldata c) external onlyRole(ADMIN) nonReentrant {
        ++sequence;
        Registry.configure(_book, id, c);
    }

    function removeStrategy(uint256 id) external onlyRole(ADMIN) {
        ++sequence;
        Registry.remove(_book, id);
        _ids.remove(id);
    }

    function valueCollateral(uint256 id, uint256 amount) external onlyRole(ADMIN) nonReentrant {
        ++sequence;
        Registry.value(_book, id, amount);
    }

    function setPricing(address token, Pricing calldata p) external onlyRole(ADMIN) {
        ++sequence;
        _book.pricing[token] = p;
        emit PricingSet(token, p.id, address(p.oracle), p.priceAsset);
    }

    function setStable(address token, bool allowed) external onlyRole(ADMIN) {
        if (allowed) {
            if (
                token == address(_book.venues.hollar) || token == address(_book.venues.synthetic)
                    || token == address(hodlar) || IERC20Metadata(token).decimals() > 18
            ) revert Invalid();
            _stables.add(token);
        } else {
            _stables.remove(token);
        }
        ++sequence;
        emit StableSet(token, allowed);
    }

    function setFixedAPR(uint256 bps) external onlyRole(ADMIN) {
        if (bps > 10000) revert Invalid();
        _accrue();
        fixedAPRBps = bps;
        ++sequence;
        emit ParameterSet("fixedAPRBps", bps);
    }

    function setMinAmount(uint256 minimum) external onlyRole(ADMIN) {
        minAmount = minimum;
        ++sequence;
        emit ParameterSet("minAmount", minimum);
    }

    function setWithdrawalDelay(uint256 delay) external onlyRole(ADMIN) {
        withdrawalDelay = delay;
        ++sequence;
        emit ParameterSet("withdrawalDelay", delay);
    }

    function setDepositCap(uint256 cap) external onlyRole(ADMIN) {
        depositCap = cap;
        ++sequence;
        emit ParameterSet("depositCap", cap);
    }

    function withdrawProfit(address token, uint256 amount, address to) external onlyRole(ADMIN) nonReentrant {
        ++sequence;
        if (token == address(hodlar)) revert Invalid(); // never transfer escrow
        Operations.transfer(token, to, amount);
        emit ProfitWithdrawn(token, amount, to);
    }
}
