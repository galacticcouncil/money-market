// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "oz5/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC20} from "oz5/token/ERC20/ERC20.sol";
import {HODLARVault} from "../src/HODLARVault.sol";
import {HODLARToken} from "../src/HODLARToken.sol";
import {StrategyAccount} from "../src/StrategyAccount.sol";
import {Venues, IHollar, IBil, ISynthetic, IAavePool, IRewards, ILooperFactory, Op, Action} from "../src/Types.sol";

contract Token is ERC20 {
    uint8 private immutable places;

    constructor(uint8 d) ERC20("Token", "T") {
        places = d;
    }

    function decimals() public view override returns (uint8) {
        return places;
    }

    function mint(address to, uint256 amount) public virtual {
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) public {
        _burn(from, amount);
    }
}

contract Hollar is Token(18) {
    uint256 public capacity = 1_000_000e18;
    mapping(address => uint256) public level;

    function setCapacity(uint256 c) external {
        capacity = c;
    }

    function getFacilitatorBucket(address who) external view returns (uint256, uint256) {
        return (capacity, level[who]);
    }

    function mint(address to, uint256 amount) public override {
        level[msg.sender] += amount;
        require(level[msg.sender] <= capacity, "bucket");
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        level[msg.sender] -= amount;
        _burn(msg.sender, amount);
    }
}

contract Bil is Token(18) {
    Token public asset;
    uint256 public pending;
    mapping(address => uint256) public maxRedeem;

    constructor(Token h) {
        asset = h;
    }

    function deposit(uint256 amount, address receiver) external returns (uint256) {
        require(receiver == msg.sender);
        asset.transferFrom(msg.sender, address(this), amount);
        mint(receiver, amount);
        return amount;
    }

    function requestRedeem(uint256 amount, address controller, address owner) external returns (uint256) {
        require(controller == msg.sender && owner == msg.sender);
        _transfer(owner, address(this), amount);
        pending += amount;
        return 42;
    }

    function settle(address who) external {
        maxRedeem[who] = pending;
        pending = 0;
    }

    function redeem(uint256 amount, address receiver, address controller) external returns (uint256) {
        require(receiver == msg.sender && controller == msg.sender);
        maxRedeem[receiver] -= amount;
        _burn(address(this), amount);
        asset.transfer(receiver, amount);
        return amount;
    }
}

contract Market {
    Token public receipt = new Token(18);
    address public bil;
    bool public refuse;
    mapping(address => uint8) public getUserEMode;
    mapping(address => uint256) public borrowed;

    function setBil(address token) external {
        bil = token;
    }

    function setRefuse(bool on) external {
        refuse = on;
    }

    function setUserEMode(uint8 mode) external {
        getUserEMode[msg.sender] = mode;
    }

    function getReserveData(address) external view returns (IAavePool.ReserveData memory d) {
        d.aTokenAddress = address(receipt);
    }

    function supply(address token, uint256 amount, address to, uint16) external {
        require(to == msg.sender);
        if (token == bil) {
            Token(token).burn(msg.sender, amount);
            Token(token).mint(address(this), amount);
        } else {
            Token(token).transferFrom(msg.sender, address(this), amount);
        }
        receipt.mint(to, amount);
    }

    function withdraw(address token, uint256 amount, address to) external returns (uint256) {
        require(to == msg.sender && !refuse);
        receipt.burn(msg.sender, amount);
        Token(token).transfer(to, amount);
        return amount;
    }

    function borrow(address token, uint256 amount, uint256 mode, uint16, address user) external {
        require(mode == 2 && user == msg.sender);
        borrowed[user] += amount;
        Token(token).mint(user, amount);
    }

    function repay(address token, uint256 amount, uint256 mode, address user) external returns (uint256) {
        require(mode == 2 && user == msg.sender);
        borrowed[user] -= amount;
        Token(token).transferFrom(user, address(this), amount);
        return amount;
    }

    function claimRewardsOnBehalf(address[] calldata, uint256, address, address to, address token)
        external
        returns (uint256)
    {
        require(msg.sender == to);
        Token(token).mint(to, 2e18);
        return 2e18;
    }
}

abstract contract VaultFixture is Test {
    HODLARVault internal vault;
    HODLARToken internal token;
    Hollar internal h = new Hollar();
    Token internal usd = new Token(6);
    Token internal synthetic = new Token(18);
    Market internal market = new Market();
    Bil internal bil = new Bil(h);
    address internal board = makeAddr("multisig");
    address internal bot = makeAddr("agent");
    address internal guardian = makeAddr("guardian");
    address internal pauser = makeAddr("pauser");
    address internal root = makeAddr("root");

    function setUp() public virtual {
        market.setBil(address(bil));
        Venues memory v = Venues(
            IHollar(address(h)),
            IBil(address(bil)),
            IAavePool(address(market)),
            address(bil),
            address(market.receipt()),
            ILooperFactory(address(0)),
            IRewards(address(market)),
            ISynthetic(address(synthetic))
        );
        vault = HODLARVault(
            address(
                new ERC1967Proxy(
                    address(new HODLARVault()),
                    abi.encodeCall(
                        HODLARVault.initialize, (address(this), root, guardian, v, address(new StrategyAccount()))
                    )
                )
            )
        );
        token = vault.hodlar();
        vault.setStable(address(usd), true);
        vault.setDepositCap(1_000_000e18);
        vault.setMinAmount(1e18);
        vault.grantRole(vault.MANAGER(), board);
        vault.grantRole(vault.PAUSER(), pauser);
        vault.unpause(7);
        usd.mint(address(this), 1_000_000e6);
        usd.approve(address(vault), 1_000_000e6);
        token.approve(address(vault), 1_000_000e18);
        h.approve(address(vault), 1_000_000e18);
    }

    function exit(uint256 amount) internal {
        vault.mint(address(this), amount);
        uint256 id = vault.requestWithdrawal(amount);
        vm.warp(block.timestamp + 48 hours);
        vault.claim(id);
    }

    function op(Action a, address asset, uint256 amount) internal pure returns (Op[] memory ops) {
        ops = new Op[](1);
        ops[0] = Op(a, asset, address(0), amount, 0, 0);
    }
}
