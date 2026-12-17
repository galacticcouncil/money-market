// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IRevenueProcessorFactory {
    function owner() external view returns (address);
}

/// Receives one revenue stream and divides its own balance by lists the owner sets: a share of an
/// input asset is transferred, burned, or converted through a recurring ICE intent, and a target
/// asset is paid out to destinations. Every input asset follows the default actions unless it has
/// a list of its own.
///
/// Runs behind a proxy created by `RevenueProcessorFactory`; the factory's owner owns every
/// processor. Storage is shared with later implementations: only append to it.
contract RevenueProcessor {
    enum Kind {
        Transfer,
        Burn,
        Convert
    }

    struct Action {
        Kind kind;
        uint16 share;
        bytes32 destination;
        uint32 target;
    }

    /// A zero destination burns the share.
    struct Payout {
        bytes32 destination;
        uint16 share;
    }

    struct Conversion {
        uint128 maxTrade;
        /// Target base units per 10^18 input base units; the hard floor of every trade.
        uint128 minPrice;
        uint32 period;
        /// Parts per million below the oracle price.
        uint32 slippage;
    }

    uint16 internal constant FULL = 10_000;
    // Each entry is one runtime call, and the ICE callback has a fixed gas limit.
    uint256 internal constant MAX_ENTRIES = 10;
    uint32 internal constant HDX = 0;
    /// HDX the processor never pays out: below it the account cannot receive amounts under 1 HDX.
    uint128 internal constant MIN_FEE_FLOAT = 1e12;

    address internal constant DISPATCH = 0x0000000000000000000000000000000000000401;
    uint160 internal constant ASSET_ADDRESS = 1 << 32;
    // A failed runtime call consumes the gas it was given, so every call carries a limit.
    uint256 internal constant DISPATCH_GAS = 600_000;

    uint8 internal constant BALANCES = 7;
    uint8 internal constant BALANCES_BURN = 10;
    uint8 internal constant CURRENCIES = 79;
    uint8 internal constant CURRENCIES_TRANSFER = 0;
    uint8 internal constant INTENT = 98;
    uint8 internal constant INTENT_SUBMIT = 0;
    uint8 internal constant INTENT_REMOVE = 1;
    uint8 internal constant PAYMENT = 203;
    uint8 internal constant PAYMENT_SET_CURRENCY = 0;

    address public factory;
    bool public paused;
    /// HDX kept back from every payout to pay for ICE callbacks.
    uint128 public feeFloat;
    mapping(uint32 => uint128) public minAmount;
    mapping(uint32 => mapping(uint32 => Conversion)) public conversions;
    /// Input still held by open intents, per input asset; the asset is not processed again until
    /// it is zero. It falls only with a callback, so a trade whose callback never ran leaves the
    /// asset locked until the owner corrects the count.
    mapping(uint32 => uint256) public outstanding;
    Action[] internal defaultActions;
    /// Replaces the default actions for one asset.
    mapping(uint32 => Action[]) internal actions;
    mapping(uint32 => Payout[]) internal payouts;
    bool internal locked;

    event Processed(uint32 indexed asset, uint256 amount);
    event IntentOpened(uint32 indexed asset, uint32 indexed target, uint256 amountPerTrade, uint256 trades);
    event Converted(uint256 indexed intentId, uint32 indexed target, uint256 amountIn, uint256 amountOut);
    event PaidOut(uint32 indexed asset, uint256 amount);
    event Pulled(uint32 indexed asset, address indexed source, uint256 amount);
    event Paused(bool paused);

    modifier onlyOwner() {
        require(msg.sender == owner(), "caller is not the owner");
        _;
    }

    modifier nonReentrant() {
        require(!locked, "reentered");
        locked = true;
        _;
        locked = false;
    }

    /// Only proxies are initialised; this keeps the implementation itself unusable.
    constructor() {
        factory = address(1);
    }

    /// Called once, by the factory, in the transaction that creates the proxy.
    function initialize(Action[] calldata defaults) external {
        require(factory == address(0), "already initialised");
        factory = msg.sender;
        feeFloat = MIN_FEE_FLOAT;
        _setActions(defaultActions, defaults, false);
    }

    function owner() public view returns (address) {
        return IRevenueProcessorFactory(factory).owner();
    }

    // ── Owner ──

    function setDefaultActions(Action[] calldata list) external onlyOwner {
        _setActions(defaultActions, list, false);
    }

    /// An empty list puts the asset back on the default actions.
    function setActions(uint32 asset, Action[] calldata list) external onlyOwner {
        require(payouts[asset].length == 0, "asset is a target");
        _setActions(actions[asset], list, true);
    }

    /// An empty list removes the asset's payouts.
    function setPayouts(uint32 asset, Payout[] calldata list) external onlyOwner {
        require(actions[asset].length == 0, "asset is an input");
        require(list.length <= MAX_ENTRIES, "too many payouts");
        uint256 total;
        delete payouts[asset];
        for (uint256 i = 0; i < list.length; i++) {
            require(list[i].share != 0, "zero share");
            require(list[i].destination != bytes32(0) || asset == HDX, "only HDX can be burned");
            total += list[i].share;
            payouts[asset].push(list[i]);
        }
        require(list.length == 0 || total == FULL, "shares must total 100%");
    }

    function setConversion(uint32 asset, uint32 target, Conversion calldata settings) external onlyOwner {
        conversions[asset][target] = settings;
    }

    function setMinAmount(uint32 asset, uint128 amount) external onlyOwner {
        minAmount[asset] = amount;
    }

    function setFeeFloat(uint128 amount) external onlyOwner {
        require(amount >= MIN_FEE_FLOAT, "fee float below 1 HDX");
        feeFloat = amount;
    }

    /// Stops `process` and payouts. Open intents keep trading until they are cancelled.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit Paused(paused_);
    }

    /// The unspent budget of the intent returns to the processor. What returns in `asset`, the
    /// intent's input, no longer counts as outstanding.
    function cancelIntent(uint128 id, uint32 asset) external onlyOwner {
        IERC20 token = IERC20(address(ASSET_ADDRESS + asset));
        uint256 held = token.balanceOf(address(this));
        require(_dispatch(abi.encodePacked(INTENT, INTENT_REMOVE, _le(id, 16))), "cancel failed");
        _settle(asset, token.balanceOf(address(this)) - held);
    }

    /// Corrects the count after a trade whose callback never ran, or after a rebasing asset left dust in it.
    function setOutstanding(uint32 asset, uint256 amount) external onlyOwner {
        outstanding[asset] = amount;
    }

    // ── Views ──

    function getDefaultActions() external view returns (Action[] memory) {
        return defaultActions;
    }

    function getActions(uint32 asset) external view returns (Action[] memory) {
        return actions[asset];
    }

    function getPayouts(uint32 asset) external view returns (Payout[] memory) {
        return payouts[asset];
    }

    // ── Anyone ──

    /// Divides the processor's balance of `asset`: by its payout list when it is a target asset,
    /// otherwise by its action list. All or nothing.
    function process(uint32 asset) external nonReentrant {
        require(!paused, "paused");
        if (payouts[asset].length != 0) {
            require(_payOut(asset), "below minimum");
            return;
        }

        Action[] storage list = actions[asset];
        if (list.length == 0) list = defaultActions;
        require(outstanding[asset] == 0, "conversion is still running");

        // Best effort: the setting is lost if the account is ever emptied.
        _dispatch(abi.encodePacked(PAYMENT, PAYMENT_SET_CURRENCY, _le(HDX, 4)));

        uint256 amount = _available(asset);
        require(amount != 0 && amount >= minAmount[asset], "below minimum");

        uint256 left = amount;
        for (uint256 i = 0; i < list.length; i++) {
            Action storage item = list[i];
            uint256 part = i == list.length - 1 ? left : (amount * item.share) / FULL;
            left -= part;
            if (item.kind == Kind.Transfer) {
                _transfer(asset, item.destination, part);
            } else if (item.kind == Kind.Burn) {
                require(asset == HDX, "only HDX can be burned");
                _burn(part);
            } else {
                _convert(asset, item.target, part);
            }
        }
        emit Processed(asset, amount);
    }

    /// Takes what `source` lets this processor spend of `asset`, for a source that cannot be pointed
    /// at the processor: its whole balance, or the allowance when that is smaller. The allowance is
    /// the one given on the asset's own address, `0x…01` followed by the asset id.
    function pull(uint32 asset, address source) external nonReentrant returns (uint256 amount) {
        IERC20 token = IERC20(address(ASSET_ADDRESS + asset));
        amount = token.balanceOf(source);
        uint256 allowed = token.allowance(source, address(this));
        if (allowed < amount) amount = allowed;
        require(amount != 0, "nothing to pull");
        require(token.transferFrom(source, address(this), amount), "pull failed");
        emit Pulled(asset, source, amount);
    }

    /// ICE callback after every trade of an intent this processor opened. ICE makes the call as
    /// the intent owner, so only the processor's own intents pass.
    function execute(
        address,
        uint256 intentId,
        address,
        uint256 amountIn,
        address,
        uint256 amountOut,
        bytes calldata data
    ) external nonReentrant returns (bytes4) {
        require(msg.sender == address(this), "caller is not the processor");
        (uint32 target, uint32 asset) = abi.decode(data, (uint32, uint32));
        _settle(asset, amountIn);
        emit Converted(intentId, target, amountIn, amountOut);
        // A payout that fails must not undo the count above; `process(target)` pays it later.
        if (!paused) try this.payOut(target) {} catch {}
        return this.execute.selector;
    }

    function payOut(uint32 target) external {
        require(msg.sender == address(this), "caller is not the processor");
        _payOut(target);
    }

    // ── Internal ──

    function _setActions(Action[] storage stored, Action[] memory list, bool canBeEmpty) internal {
        require(list.length <= MAX_ENTRIES, "too many actions");
        uint256 total;
        while (stored.length != 0) stored.pop();
        for (uint256 i = 0; i < list.length; i++) {
            require(list[i].share != 0, "zero share");
            require(
                list[i].kind != Kind.Transfer || list[i].destination != bytes32(0), "transfer needs a destination"
            );
            total += list[i].share;
            stored.push(list[i]);
        }
        require(total == FULL || (canBeEmpty && list.length == 0), "shares must total 100%");
    }

    function _available(uint32 asset) internal view returns (uint256 amount) {
        amount = IERC20(address(ASSET_ADDRESS + asset)).balanceOf(address(this));
        if (asset == HDX) amount = amount > feeFloat ? amount - feeFloat : 0;
    }

    /// Returns false, and pays nothing, while the balance is below the asset's minimum.
    function _payOut(uint32 asset) internal returns (bool) {
        uint256 amount = _available(asset);
        if (amount == 0 || amount < minAmount[asset]) return false;

        Payout[] storage list = payouts[asset];
        if (list.length == 0) return false;
        uint256 left = amount;
        for (uint256 i = 0; i < list.length; i++) {
            uint256 part = i == list.length - 1 ? left : (amount * list[i].share) / FULL;
            left -= part;
            if (list[i].destination == bytes32(0)) {
                _burn(part);
            } else {
                _transfer(asset, list[i].destination, part);
            }
        }
        emit PaidOut(asset, amount);
        return true;
    }

    function _settle(uint32 asset, uint256 amount) internal {
        uint256 open = outstanding[asset];
        outstanding[asset] = amount < open ? open - amount : 0;
    }

    /// Opens one recurring intent that sells `amount` in equal trades no larger than the largest
    /// trade allowed.
    function _convert(uint32 asset, uint32 target, uint256 amount) internal {
        Conversion storage settings = conversions[asset][target];
        require(settings.maxTrade != 0, "no conversion settings");
        // Anyone can call `process`: without a minimum, dust would open intents too small to trade,
        // each holding one of the account's intent slots until the owner cancels it.
        uint256 minimum = minAmount[asset];
        require(minimum != 0, "no minimum amount");
        // Equal trades are never smaller than half the largest trade, so with these two checks no
        // trade is below the minimum, whatever the balance.
        require(settings.maxTrade >= 2 * minimum, "largest trade below twice the minimum");
        require(amount >= minimum, "share below minimum");
        // An asset with a payout list never follows the action lists, so output is not converted again.
        require(payouts[target].length != 0, "target has no payouts");

        uint256 trades = (amount + settings.maxTrade - 1) / settings.maxTrade;
        uint256 perTrade = amount / trades;
        uint256 minOut = (perTrade * settings.minPrice + 1e18 - 1) / 1e18;

        bytes memory data = abi.encode(target, asset);
        bytes memory payload = abi.encodePacked(
            INTENT,
            INTENT_SUBMIT,
            bytes1(0x01), // IntentDataInput::Dca
            _le(asset, 4),
            _le(target, 4),
            _le(perTrade, 16),
            _le(minOut, 16),
            _le(settings.slippage, 4),
            bytes1(0x01), // budget: Some
            _le(perTrade * trades, 16)
        );
        payload = abi.encodePacked(
            payload,
            _le(settings.period, 4),
            bytes1(0x00), // deadline: None
            bytes2(0x0100), // on_resolved: Some(Forward)
            address(this),
            _compact(data.length),
            data
        );
        require(_dispatch(payload), "intent failed");

        outstanding[asset] += perTrade * trades;
        emit IntentOpened(asset, target, perTrade, trades);
    }

    function _transfer(uint32 asset, bytes32 destination, uint256 amount) internal {
        require(
            _dispatch(abi.encodePacked(CURRENCIES, CURRENCIES_TRANSFER, destination, _le(asset, 4), _compact(amount))),
            "transfer failed"
        );
    }

    function _burn(uint256 amount) internal {
        require(_dispatch(abi.encodePacked(BALANCES, BALANCES_BURN, _compact(amount), false)), "burn failed");
    }

    /// Makes a runtime call as the processor's own account.
    function _dispatch(bytes memory payload) internal returns (bool ok) {
        (ok,) = DISPATCH.call{gas: DISPATCH_GAS}(payload);
    }

    // ── SCALE ──

    function _le(uint256 value, uint256 size) internal pure returns (bytes memory out) {
        require(size == 32 || value >> (8 * size) == 0, "value too big");
        out = new bytes(size);
        for (uint256 i = 0; i < size; i++) {
            out[i] = bytes1(uint8(value >> (8 * i)));
        }
    }

    function _compact(uint256 value) internal pure returns (bytes memory) {
        if (value < 1 << 6) return abi.encodePacked(uint8(value << 2));
        if (value < 1 << 14) return _le((value << 2) | 1, 2);
        if (value < 1 << 30) return _le((value << 2) | 2, 4);
        uint256 size = 4;
        while (value >> (8 * size) != 0) size++;
        return abi.encodePacked(uint8(((size - 4) << 2) | 3), _le(value, size));
    }
}
