// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {ExecutionController} from "../ExecutionController.sol";
import {JuicerYieldAccounting} from "../JuicerYieldAccounting.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IMainDebtVault} from "../JuicerMainDebt.sol";
import {IMainDebt} from "../interfaces/IMainDebt.sol";
import {IYieldSource} from "../interfaces/IYieldSource.sol";
import {IJuicerFeeController} from "../interfaces/IJuicerFeeController.sol";
import {ISwapper} from "../interfaces/ISwapper.sol";
import {IAavePool} from "../interfaces/IAavePool.sol";
import {ISyntheticToken} from "../interfaces/ISyntheticToken.sol";

interface IEntrySource {
    function primeAToken() external view returns (address);
}

/// @dev shared by the vault's peg top-up and the helper's borrowing path
library SyntheticFloor {
    using SafeERC20 for IERC20;

    /// @dev synthetic that floors `debt` at liquidation threshold `lt`, plus a 0.5% buffer
    function buffered(uint256 debt, uint256 lt) internal pure returns (uint256 amount) {
        amount = Math.ceilDiv(debt * 10_000, lt);
        amount += amount / 200;
    }

    /// @dev aave auto-enables collateral only on a first ltv>0 supply; a failed
    /// enable reverts, since unflagged synthetic would leave the floor inert
    function supply(IAavePool pool, ISyntheticToken synthetic, uint256 amount) internal {
        synthetic.mint(address(this), amount);
        IERC20(address(synthetic)).forceApprove(address(pool), amount);
        pool.supply(address(synthetic), amount, address(this), 0);
        pool.setUserUseReserveAsCollateral(address(synthetic), true);
    }
}

interface IExitHeadroom {
    function exitHeadroom(address vault) external view returns (bool enabled, uint16 gapBps);
}

interface IReserveLedger {
    function protocolReserve() external view returns (uint256);
    function sourceFees(uint256 key) external view returns (uint256 yieldRemaining, uint256 feeRemaining);
}

interface IHarvestSource {
    function harvester() external view returns (address);
}

interface ICompoundVault is IMainDebtVault {
    function totalQueuedDebt() external view returns (uint256);
    function roundingReserve() external view returns (uint256);
    function collateralAToken() external view returns (IERC20);
    function feeController() external view returns (IJuicerFeeController);
    function mainDebt() external view returns (IMainDebt);
    function yieldAccounting() external view returns (JuicerYieldAccounting);
    function synthetic() external view returns (ISyntheticToken);
    function syntheticSupplied() external view returns (uint256);
    function loopShares() external view returns (uint256);
    function reinvestAssets() external view returns (uint256);
    function totalAssets() external view returns (uint256);
    function totalQueuedCollateral() external view returns (uint256);
    function synthLtBps() external view returns (uint256);
}

/// @dev stateless delegatecall logic bound into the vault implementation, which supplies the
/// reentrancy and pause guards. no storage, delegate targets or approvals survive a call.
contract CompoundLogic {
    using SafeERC20 for IERC20;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant VARIABLE_RATE = 2;
    uint256 internal constant LTV_MASK = 0xFFFF; // reserve configuration bits 0-15
    error ZeroAmount();
    error ZeroAddress();
    error PrincipalShortfall();
    error NoLoopEquity();
    error PrincipalNotFloored();
    event Rebalanced(uint256 ltvBefore, uint256 ltvAfter);
    event Harvested(uint256 collateralAmount);
    event HeadroomExit(uint256 indexed id, uint256 keptShares, uint256 unwoundShares, uint256 shortfall);

    struct Exit {
        uint256 id;
        address owner;
        uint256 shares;
        uint256 supply;
        uint256 slice;
        uint256 activeSlice;
        uint256 feeSlice;
        uint256 basis;
    }

    /// @dev `paid` is cash spent, a de-lever target's unit; the synthetic burn follows the debt reduction
    function repay(uint256 key, uint256 amount, uint256 recovery)
        external returns (uint256 principalPaid, uint256 burn, uint256 paid)
    {
        ICompoundVault v = ICompoundVault(address(this));
        uint256 debt = v.hollarDebtToken().balanceOf(address(this));
        IERC20 hollar = v.hollar();
        IMainDebt buffer = v.mainDebt();
        hollar.forceApprove(address(buffer), recovery);
        uint256 reduced;
        (paid, principalPaid, reduced) = buffer.repay(key, amount, recovery);
        hollar.forceApprove(address(buffer), 0);
        burn = debt == 0 ? 0 : v.syntheticSupplied() * reduced / debt;
        if (burn != 0) {
            ISyntheticToken synthetic = v.synthetic();
            v.pool().withdraw(address(synthetic), burn, address(this));
            synthetic.burn(address(this), burn);
        }
    }

    /// @notice Supply collateral without borrowing or trading. Deployment is a
    /// separately quoted rebalance; waiting collateral incurs no HOLLAR debt.
    function deposit(uint256 assets) external {
        ICompoundVault v = ICompoundVault(address(this));
        IMainDebt ledger = v.mainDebt();
        (uint256 debt,,) = ledger.activePosition();
        if (debt != 0) {
            JuicerYieldAccounting accounting = v.yieldAccounting();
            IYieldSource source = v.yieldSource();
            uint256 equity = source.equityOf(address(this)) * 1e10;
            uint256 sourceValue = accounting.sourceValue();
            uint256 backing = equity > sourceValue ? equity - sourceValue : 0;
            uint256 cash = ledger.activeFunds();
            uint256 afterBacking = debt > backing ? debt - backing : 0;
            uint256 uncovered = afterBacking > cash ? afterBacking - cash : 0;
            uint256 required = accounting.requiredSourceBacking();
            uint256 unbacked = required > backing ? required - backing : 0;
            uint256 shortfall = Math.max(uncovered, unbacked);
            if (Math.mulDiv(shortfall, BPS, debt, Math.Rounding.Up) > source.admissionMaxDeficitBps()) {
                revert PrincipalShortfall();
            }
        }
        IAavePool pool = v.pool();
        IERC20 collateral = v.collateral();
        ExecutionController control = v.executionController();
        address payer = msg.sender == address(control) ? control.caller() : msg.sender;
        collateral.safeTransferFrom(payer, address(this), assets);
        collateral.forceApprove(address(pool), assets);
        pool.supply(address(collateral), assets, address(this), 0);
    }

    /// @dev the yield accounting already released the exit's reward and fee slices from its reserve
    function startExit(uint256 id, address owner, uint256 shares, uint256 supply, uint256 rewardSlice, uint256 feeSlice)
        external returns (uint256 remainingShares, uint256 debt)
    {
        ICompoundVault v = ICompoundVault(address(this));
        IYieldSource source = v.yieldSource();
        uint256 held = v.loopShares();
        uint256 activeSlice = Math.mulDiv(held - v.yieldAccounting().reservedShares() - rewardSlice - feeSlice,
            shares, supply);
        uint256 slice = activeSlice + rewardSlice + feeSlice;
        uint256 basis = Math.mulDiv(source.principalOf(address(this)), shares, supply);
        bool settled;
        (settled, remainingShares, debt) = _fromHeadroom(v, source, held,
            Exit(id, owner, shares, supply, slice, activeSlice, feeSlice, basis));
        if (settled) return (remainingShares, debt);
        uint256 before_ = source.pendingUnwindOf(address(this));
        if (slice != 0) source.requestUnwindProtected(slice, basis);
        uint256 claim = source.pendingUnwindOf(address(this)) - before_;
        uint256 activeClaim = slice == 0 ? 0 : Math.mulDiv(claim, activeSlice, slice);
        uint256 taxable = activeClaim > basis ? activeClaim - basis : 0;
        uint256 fee = address(v.feeController()) == address(0) ? 0
            : Math.mulDiv(taxable, v.feeController().protocolFeeBps(address(this)), 10_000);
        if (slice != 0) fee += Math.mulDiv(claim, feeSlice, slice);
        (,,uint256 cash) = v.mainDebt().activePosition();
        debt = v.mainDebt().startExit(id, owner, shares, supply, claim, basis, fee);
        if (slice == 0 && debt > Math.mulDiv(cash, shares, supply)) revert NoLoopEquity();
        remainingShares = held - slice;
    }
    /// @dev settles an exit from the vault's LTV headroom: the holders who stay keep the exiter's loop
    /// slice with the Main debt it backs, so nothing is sold; only a surplus over that debt unwinds.
    /// a shortfall is the protocol reserve's at settlement, as on any exit; without room there, it queues
    function _fromHeadroom(ICompoundVault v, IYieldSource source, uint256 held, Exit memory e)
        private returns (bool, uint256, uint256)
    {
        if (e.slice == 0 || !_headroomOpen(v, e)) return (false, 0, 0);
        uint256 value = Math.mulDiv(source.equityOf(address(this)) * 1e10, e.slice, source.sharesOf(address(this)));
        (uint256 activeDebt,, uint256 cash) = v.mainDebt().activePosition();
        uint256 need = Math.mulDiv(activeDebt, e.shares, e.supply);
        cash = Math.mulDiv(cash, e.shares, e.supply);
        // a debt share the exiter's cash covers leaves them owed cash the ledger pays on the queue
        if (value == 0 || cash >= need) return (false, 0, 0);
        need -= cash;
        uint256 debt;
        if (need > value) {
            uint256 shortfall = need - value;
            if (v.totalQueuedDebt() + shortfall > IReserveLedger(address(v.mainDebt())).protocolReserve()) {
                return (false, 0, 0);
            }
            // the exit keeps only the shortfall's share of the debt and cash
            debt = v.mainDebt().startExit(e.id, e.owner, Math.mulDiv(e.shares, shortfall, need, Math.Rounding.Up),
                e.supply, 0, 0, 0);
            emit HeadroomExit(e.id, e.slice, 0, shortfall);
            return (true, held, debt);
        }
        uint256 unwind = e.slice - Math.mulDiv(e.slice, need, value, Math.Rounding.Up);
        uint256 claim;
        if (unwind != 0) {
            uint256 before_ = source.pendingUnwindOf(address(this));
            source.requestUnwindProtected(unwind, 0);
            claim = source.pendingUnwindOf(address(this)) - before_;
        }
        // the fee a full exit would pay, out of the surplus the unwind returns
        uint256 fee = _fee(v, Math.mulDiv(value, e.activeSlice, e.slice), e.basis)
            + Math.mulDiv(value, e.feeSlice, e.slice);
        debt = v.mainDebt().startExit(e.id, e.owner, 0, e.supply, claim, 0, fee);
        emit HeadroomExit(e.id, e.slice - unwind, unwind, 0);
        return (true, held - unwind, debt);
    }

    /// @dev on for this vault, and its LTV after this exit and the releases still owed stays under the cap:
    /// the band's delever point less the gap, past which a delever would sell what the exit saved
    function _headroomOpen(ICompoundVault v, Exit memory e) private view returns (bool) {
        uint256 cap;
        try IExitHeadroom(address(v.yieldSource())).exitHeadroom(address(this)) returns (bool enabled, uint16 gap) {
            (uint256 target,, uint256 delever) = _band(v, v.pool());
            cap = target + delever;
            if (!enabled || cap <= gap) return false;
            cap -= gap;
        } catch {
            return false;
        }
        uint256 supplied = v.collateralAToken().balanceOf(address(this));
        uint256 idle = v.collateral().balanceOf(address(this));
        idle = idle > v.roundingReserve() ? idle - v.roundingReserve() : 0;
        uint256 queued = v.totalQueuedCollateral();
        uint256 leaving = Math.ceilDiv((v.totalAssets() - queued) * e.shares, e.supply) + (queued > idle ? queued - idle : 0);
        if (leaving >= supplied) return false;
        (uint256 coll8, uint256 debt8,,,,) = v.pool().getUserAccountData(address(this));
        uint256 synth8 = v.syntheticSupplied() / 1e10;
        if (coll8 <= synth8) return false;
        return debt8 * BPS <= Math.mulDiv(coll8 - synth8, supplied - leaving, supplied) * cap;
    }

    /// @dev the protocol fee on an exit's gain over its cost basis
    function _fee(ICompoundVault v, uint256 activeValue, uint256 basis) private view returns (uint256) {
        if (address(v.feeController()) == address(0) || activeValue <= basis) return 0;
        return Math.mulDiv(activeValue - basis, v.feeController().protocolFeeBps(address(this)), BPS);
    }


    /// @dev returns state to the vault. while exits are in flight only deposited/earned
    /// credit deploys; price resizing waits
    /// @dev the band's target LTV under the reserve's live max LTV, and its gaps; a loop from
    /// before per-vault bands keeps the original band instead of reverting
    function _band(ICompoundVault v, IAavePool pool) private view returns (uint256 target, uint256, uint256) {
        uint256 gap;
        uint256 relever = 500;
        uint256 delever = 300;
        try v.yieldSource().rebalanceBand(address(this)) returns (uint16 g, uint16 r, uint16 d) {
            (gap, relever, delever) = (g, r, d);
        } catch {}
        target = pool.getConfiguration(address(v.collateral())) & LTV_MASK;
        return (target > gap ? target - gap : 0, relever, delever);
    }

    function rebalance(bool exiting) external returns (uint256 shares, uint256 supplied, uint256 target, uint256 credit) {
        ICompoundVault v = ICompoundVault(address(this));
        IAavePool pool = v.pool();
        shares = v.loopShares();
        supplied = v.syntheticSupplied();
        credit = v.reinvestAssets();
        (uint256 coll8, uint256 debt8,,,,) = pool.getUserAccountData(address(this));
        uint256 value8 = coll8 > supplied / 1e10 ? coll8 - supplied / 1e10 : 0;
        if (value8 == 0) return (shares, supplied, 0, credit);
        uint256 ltv = debt8 * 10_000 / value8;
        // hysteresis around a target below the reserve's live max LTV, set per vault on the source
        (uint256 targetLtv, uint256 relever, uint256 delever) = _band(v, pool);
        uint256 targetDebt8 = value8 * targetLtv / 10_000;
        bool resize = !exiting && ltv + relever < targetLtv;
        if (resize || (credit != 0 && debt8 < targetDebt8)) {
            IERC20 hollar = v.hollar();
            IMainDebt ledger = v.mainDebt();
            uint256 previousDebt = ledger.beforeDeposit();
            uint256 add = (targetDebt8 - debt8) * 1e10;
            if (!resize) {
                // Earned collateral bypasses price-move hysteresis, only up to
                // its own borrowing capacity and the band target.
                // priced against the collateral behind value8: settled exits wait in the vault, not in aave
                uint256 held = v.collateralAToken().balanceOf(address(this));
                uint256 credit8 = held == 0 ? 0 : Math.mulDiv(value8, Math.min(credit, held), held);
                add = Math.min(add, credit8 * targetLtv / 10_000 * 1e10);
            }
            uint256 wanted = add;
            add = Math.min(add, v.yieldSource().admissionCapacity());
            // a slice below the entry lane minimum waits for more credit
            ExecutionController control = v.executionController();
            if (add != 0 && address(control) != address(0)) add = control.fit(address(v.yieldSource()),
                address(hollar), IEntrySource(address(v.yieldSource())).primeAToken(), add);
            if (add == 0) return (shares, supplied, 0, credit);
            pool.borrow(address(hollar), add, VARIABLE_RATE, 0, address(this));
            uint256 lt = v.synthLtBps();
            uint256 extra = SyntheticFloor.buffered(add, lt);
            SyntheticFloor.supply(pool, v.synthetic(), extra);
            supplied += extra;
            // INV-1: never add debt against a breached floor; maintainPeg restores it
            if (supplied * lt / 10_000 < v.hollarDebtToken().balanceOf(address(this))) revert PrincipalNotFloored();
            hollar.forceApprove(address(v.yieldSource()), add);
            shares += v.yieldSource().deposit(add);
            ledger.borrowed(previousDebt);
            // Preserve unused reinvestment credit when the shared trade budget
            // only admits part of the intended additional borrow.
            credit = Math.mulDiv(credit, wanted - add, wanted);
        } else if (!exiting && ltv > targetLtv + delever) {
            uint256 activeShares = shares - v.yieldAccounting().reservedShares();
            uint256 equity8 = shares == 0 ? 0 : Math.mulDiv(v.yieldSource().equityOf(address(this)), activeShares, shares);
            uint256 repayment8 = Math.min(debt8 - targetDebt8, equity8);
            uint256 slice = equity8 == 0 ? 0 : Math.mulDiv(activeShares, repayment8, equity8);
            if (slice != 0) {
                uint256 pending = v.yieldSource().pendingUnwindOf(address(this));
                uint256 principal = v.yieldSource().principalOf(address(this));
                uint256 basis = Math.mulDiv(principal, slice, activeShares);
                v.yieldSource().requestUnwindProtected(slice, basis);
                shares -= slice;
                target = v.yieldSource().pendingUnwindOf(address(this)) - pending;
                v.mainDebt().expectDelever(target, basis);
            }
        }
        emit Rebalanced(ltv, v.hollarDebtToken().balanceOf(address(this)) / 1e10 * 10_000 / value8);
    }

    struct Cut {
        bool hollar; // HOLLAR in: split, fee and Main interest settled in HOLLAR before the sale
        bool charged;
        uint256 reward;
        uint256 service;
        uint256 fee;
        uint256 sold;
    }

    function compound(address tokenIn, uint256 amountIn, uint256 minimum, bytes calldata route) external returns (uint256 reward, uint256 serviceRemainder) {
        if (amountIn == 0) revert ZeroAmount();
        ICompoundVault v = ICompoundVault(address(this));
        IJuicerFeeController controller = v.feeController();
        IMainDebt buffer = v.mainDebt();
        if (address(controller) == address(0) || address(buffer) == address(0)) revert ZeroAddress();
        IERC20 collateral = v.collateral();
        uint256 collateralBefore = collateral.balanceOf(address(this));
        uint256 inputBefore = IERC20(tokenIn).balanceOf(address(this));
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        if (IERC20(tokenIn).balanceOf(address(this)) != inputBefore + amountIn) revert PrincipalShortfall();
        Cut memory cut;
        cut.sold = amountIn;
        if (tokenIn == address(v.hollar())) {
            _serviceFromHollar(v, controller, buffer, cut);
            minimum = Math.mulDiv(minimum, cut.sold, amountIn, Math.Rounding.Up);
        }
        uint256 out = cut.sold == 0 ? 0 : _sell(v, controller, tokenIn, cut.sold, minimum, route, collateralBefore);
        if (tokenIn != address(collateral) && IERC20(tokenIn).balanceOf(address(this)) != inputBefore) {
            revert PrincipalShortfall();
        }
        collateral.forceApprove(address(controller), out);
        uint256 fee;
        if (cut.hollar) {
            // each part keeps its HOLLAR value at the fill
            if (out != 0) {
                fee = Math.mulDiv(out, cut.fee, cut.sold);
                reward = Math.mulDiv(out, cut.reward, cut.sold);
            }
            if (cut.charged && out != 0) controller.collectHarvestFee(out, fee, msg.sender);
        } else if (v.yieldAccounting().harvestUnits() != 0) {
            (reward,, fee) = v.yieldAccounting().splitHarvest(out);
            controller.collectHarvestFee(out, fee, msg.sender);
        } else {
            fee = controller.collectFee(out, msg.sender);
        }
        collateral.forceApprove(address(controller), 0);
        out -= fee;
        if (!cut.hollar) (out, reward) = _serviceFromCollateral(v, buffer, out, reward);
        serviceRemainder = out - reward;
        if (out != 0) {
            IAavePool pool = v.pool();
            collateral.forceApprove(address(pool), out);
            pool.supply(address(collateral), out, address(this), 0);
            collateral.forceApprove(address(pool), 0);
        }
        if (collateral.balanceOf(address(this)) != collateralBefore) revert PrincipalShortfall();
        emit Harvested(out);
    }

    function _sell(ICompoundVault v, IJuicerFeeController controller, address tokenIn, uint256 amountIn,
        uint256 minimum, bytes calldata route, uint256 collateralBefore) private returns (uint256 out)
    {
        address collateral = address(v.collateral());
        uint256 fairOut = controller.quoteCollateral(address(this), tokenIn, amountIn);
        uint256 floor = fairOut * (10_000 - v.compoundSlippageBps()) / 10_000;
        if (minimum < floor) minimum = floor;
        ExecutionController control = v.executionController();
        if (address(control) != address(0)) minimum = Math.max(minimum,
            control.consume(tokenIn, collateral, amountIn, fairOut));
        if (tokenIn != collateral) {
            ISwapper swapper = v.swapper();
            IERC20(tokenIn).forceApprove(address(swapper), amountIn);
            swapper.sell(tokenIn, collateral, amountIn, minimum, route);
            IERC20(tokenIn).forceApprove(address(swapper), 0);
        }
        out = IERC20(collateral).balanceOf(address(this)) - collateralBefore;
        if (address(control) != address(0)) control.record(tokenIn, collateral, out);
        if (out == 0 || out < minimum) revert PrincipalShortfall();
    }

    /// @dev execution costs beyond the servicing slice come from this harvest's reward fund,
    /// never from previously funded user collateral
    function _serviceFromCollateral(ICompoundVault v, IMainDebt buffer, uint256 fresh, uint256 reward)
        private returns (uint256 out, uint256)
    {
        IERC20 collateral = v.collateral();
        uint256 cashBefore = buffer.activeFunds();
        collateral.forceApprove(address(buffer), fresh);
        out = buffer.harvest(fresh);
        collateral.forceApprove(address(buffer), 0);
        uint256 spent = fresh - out;
        uint256 service = fresh - reward;
        if (spent > service) _retain(v, buffer, cashBefore, buffer.quoteHollar(spent - service));
        return (out, Math.min(reward, out));
    }

    /// @dev the fee and the reward/service split are taken in HOLLAR value, then Main interest is paid
    /// from service and then reward with no collateral round trip; the sale keeps the lane minimum and
    /// interest that leaves waits for the next harvest
    function _serviceFromHollar(ICompoundVault v, IJuicerFeeController controller, IMainDebt buffer, Cut memory cut)
        private
    {
        uint256 amountIn = cut.sold;
        cut.hollar = true;
        cut.charged = v.yieldAccounting().harvestUnits() != 0;
        if (cut.charged) {
            (cut.reward, cut.service, cut.fee) = v.yieldAccounting().splitHarvest(amountIn);
        } else {
            // as collectFee: only the harvester's cut pays the fee
            cut.charged = msg.sender == IHarvestSource(address(v.yieldSource())).harvester();
            if (cut.charged) cut.fee = Math.mulDiv(amountIn, controller.protocolFeeBps(address(this)), BPS);
            cut.service = amountIn - cut.fee;
        }
        IERC20 hollar = v.hollar();
        uint256 spend = Math.min(_interestDue(buffer), cut.reward + cut.service);
        ExecutionController control = v.executionController();
        if (address(control) != address(0)) {
            (, uint128 least,) = control.limits(control.lane(address(this), address(hollar), address(v.collateral())));
            spend = Math.min(spend, amountIn > least ? amountIn - least : 0);
        }
        uint256 cashBefore = buffer.activeFunds();
        hollar.forceApprove(address(buffer), spend);
        buffer.repay(0, 0, spend);
        hollar.forceApprove(address(buffer), 0);
        if (spend > cut.service) {
            _retain(v, buffer, cashBefore, spend - cut.service);
            cut.reward -= spend - cut.service;
        }
        cut.sold = amountIn - spend;
    }

    /// @dev a reward-funded servicing surplus left as active cash goes back to the fund's unit owners
    function _retain(ICompoundVault v, IMainDebt buffer, uint256 cashBefore, uint256 rewardSpent) private {
        uint256 cashAfter = buffer.activeFunds();
        if (cashAfter > cashBefore) v.yieldAccounting().retainServicingSurplus(Math.min(cashAfter - cashBefore, rewardSpent));
    }

    /// @dev Main interest the active cohort's spendable cash does not cover, as its harvest computes it
    function _interestDue(IMainDebt buffer) private view returns (uint256) {
        (uint256 debt, uint256 principal, uint256 cash) = buffer.activePosition();
        (, uint256 held) = IReserveLedger(address(buffer)).sourceFees(0);
        cash -= Math.min(cash, held);
        uint256 interest = debt > principal ? debt - principal : 0;
        return interest > cash ? interest - cash : 0;
    }
}
