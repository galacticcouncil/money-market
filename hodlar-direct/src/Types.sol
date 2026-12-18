// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IERC20} from "oz5/token/ERC20/IERC20.sol";
import {ILooperPosition} from "looper/src/interfaces/ILooperPosition.sol";
import {ILooperFactory} from "looper/src/interfaces/ILooperFactory.sol";
import {IAavePool, IAaveOracle} from "looper/src/interfaces/IAavePool.sol";

interface IHollar is IERC20 {
    function mint(address to, uint256 amount) external;
    function burn(uint256 amount) external;
    function getFacilitatorBucket(address who) external view returns (uint256 capacity, uint256 level);
}

interface ISynthetic is IERC20 {
    function mint(address to, uint256 amount) external;
    function burn(address from, uint256 amount) external;
}

interface IBil is IERC20 {
    function asset() external view returns (address);
    function deposit(uint256 assets, address receiver) external returns (uint256);
    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256);
    function maxRedeem(address controller) external view returns (uint256);
    function redeem(uint256 shares, address receiver, address controller) external returns (uint256);
}

interface IPosition is ILooperPosition {
    function withdraw(uint256 amount) external;
    function close() external;
    function cancel(uint128 id) external;
    function resume(uint128 id) external;
    function setSlippage(uint16 bps) external;
    function setFeeReserve(uint256 amount) external;
    function execute(address token, uint256 value, bytes calldata data) external payable returns (bytes memory);
}

interface IRewards {
    function claimRewardsOnBehalf(address[] calldata assets, uint256 amount, address user, address to, address reward)
        external
        returns (uint256);
}

enum Kind {
    Idle,
    Account,
    Looper
}

// Append only. Values are also the bit indices of operator permissions.
enum Action {
    Fund,
    Defund,
    Supply,
    Withdraw,
    Borrow,
    Repay,
    Swap,
    AddLiquidity,
    RemoveLiquidity,
    LooperOpen,
    LooperDeposit,
    LooperWithdraw,
    LooperClose,
    LooperFee,
    LooperResume,
    LooperCancel,
    ClaimRewards,
    SweepRewards,
    BilDeposit,
    BilRequestRedeem,
    BilClaim
}

struct Op {
    Action action;
    address asset;
    address other;
    uint256 amount;
    uint256 leverage;
    uint256 feeBudget;
}

struct Hop {
    uint8 venue;
    uint32 pool;
    uint32 assetOut;
}

// The token contract, runtime id and price feed key can all differ (e.g. aTokens).
struct Pricing {
    uint32 id;
    IAaveOracle oracle;
    address priceAsset;
}

struct SwapPair {
    address assetIn;
    address assetOut;
    Hop[] route;
    uint16 maxSlippageBps;
}

struct LpPool {
    address share;
    address leg;
    uint16 maxSlippageBps;
}

struct Config {
    IAavePool pool;
    uint8 eMode;
    address[] collateral;
    address[] debt;
    address[] liquid;
    SwapPair[] swaps;
    LpPool[] lpPools;
    address[] rewardTokens;
    address[] rewardSources;
    ILooperPosition.Params looper; // leverage is the upper bound
}

struct Strategy {
    Kind kind;
    address account;
    uint256 tokenId;
    uint256 virtualAmount;
    Config config;
}

struct Venues {
    IHollar hollar;
    IBil bil;
    IAavePool bilPool;
    address bilUnderlying;
    address bilReceipt;
    ILooperFactory factory;
    IRewards rewards;
    ISynthetic synthetic;
}

struct Book {
    Venues venues;
    address beacon;
    uint256 lastId;
    mapping(uint256 => Strategy) entries;
    mapping(address => bool) registered;
    mapping(address => bool) created;
    mapping(address => Pricing) pricing;
}

error Invalid();
error Forbidden();
error BadFill();

interface IActivity {
    event StrategyAdded(uint256 indexed id, Kind kind, address account);
    event StrategyConfigured(uint256 indexed id);
    event StrategyRemoved(uint256 indexed id);
    event LooperOpened(uint256 indexed id, uint256 tokenId, address account);
    event CollateralValued(uint256 indexed id, uint256 amount);
    event RewardsClaimed(uint256 indexed id, address token, uint256 amount);
    event RewardsSwept(uint256 indexed id, address token, uint256 amount);
    event BilQueued(uint256 indexed requestId, uint256 shares);
    event OpExecuted(
        uint256 indexed id, Action action, address assetIn, uint256 amountIn, address assetOut, uint256 amountOut
    );
}

struct Recipe {
    uint256 id;
    bytes32 opsHash;
    uint256 cooldown;
}

struct Automation {
    mapping(bytes32 => uint256) cooldown;
    mapping(bytes32 => uint256) nextAllowed;
}
