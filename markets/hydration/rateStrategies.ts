import { IInterestRateStrategyParams } from "../../helpers";
import { parseUnits } from "ethers/lib/utils";

export const rateStrategyDOT: IInterestRateStrategyParams = {
  name: "rateStrategyDOT",
  optimalUsageRatio: parseUnits("0.75", 27).toString(),
  baseVariableBorrowRate: "0",
  variableRateSlope1: parseUnits("0.07", 27).toString(),
  variableRateSlope2: parseUnits("3", 27).toString(),
  stableRateSlope1: parseUnits("0.07", 27).toString(),
  stableRateSlope2: parseUnits("3", 27).toString(),
  baseStableRateOffset: parseUnits("0.02", 27).toString(),
  stableRateExcessOffset: parseUnits("0.05", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

export const rateStrategyDOT9: IInterestRateStrategyParams = {
  name: "rateStrategyDOT9",
  optimalUsageRatio: parseUnits("0.8", 27).toString(),
  baseVariableBorrowRate: parseUnits("0.02", 27).toString(),
  variableRateSlope1: parseUnits("0.07", 27).toString(),
  variableRateSlope2: parseUnits("0.91", 27).toString(),
  stableRateSlope1: parseUnits("0.07", 27).toString(),
  stableRateSlope2: parseUnits("3", 27).toString(),
  baseStableRateOffset: parseUnits("0.02", 27).toString(),
  stableRateExcessOffset: parseUnits("0.05", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

export const rateStrategyDOT10: IInterestRateStrategyParams = {
  name: "rateStrategyDOT10",
  optimalUsageRatio: parseUnits("0.85", 27).toString(),
  baseVariableBorrowRate: parseUnits("0.02", 27).toString(),
  variableRateSlope1: parseUnits("0.07", 27).toString(),
  variableRateSlope2: parseUnits("0.91", 27).toString(),
  stableRateSlope1: parseUnits("0.07", 27).toString(),
  stableRateSlope2: parseUnits("3", 27).toString(),
  baseStableRateOffset: parseUnits("0.02", 27).toString(),
  stableRateExcessOffset: parseUnits("0.05", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

export const rateStrategyDOT5: IInterestRateStrategyParams = {
  name: "rateStrategyDOT5",
  optimalUsageRatio: parseUnits("0.85", 27).toString(),
  baseVariableBorrowRate: parseUnits("0.01", 27).toString(),
  variableRateSlope1: parseUnits("0.035", 27).toString(),
  variableRateSlope2: parseUnits("0.45", 27).toString(),
  stableRateSlope1: parseUnits("0.07", 27).toString(),
  stableRateSlope2: parseUnits("3", 27).toString(),
  baseStableRateOffset: parseUnits("0.02", 27).toString(),
  stableRateExcessOffset: parseUnits("0.05", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

export const rateStrategyDOT275: IInterestRateStrategyParams = {
  name: "rateStrategyDOT275",
  optimalUsageRatio: parseUnits("0.85", 27).toString(),
  baseVariableBorrowRate: "0",
  variableRateSlope1: parseUnits("0.0275", 27).toString(),
  variableRateSlope2: parseUnits("0.4675", 27).toString(),
  stableRateSlope1: parseUnits("0.07", 27).toString(),
  stableRateSlope2: parseUnits("3", 27).toString(),
  baseStableRateOffset: parseUnits("0.02", 27).toString(),
  stableRateExcessOffset: parseUnits("0.05", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

// ETH: 0 % base, 2.2 % slope1, 47.3 % slope2, 85 % optimal usage (max 49.5 %, same ceiling as
// DOT and SOL). Replaces the original DOT strategy (0 / 7 / 300 @ 75 %) that ETH launched on.
export const rateStrategyETH: IInterestRateStrategyParams = {
  name: "rateStrategyETH",
  optimalUsageRatio: parseUnits("0.85", 27).toString(),
  baseVariableBorrowRate: "0",
  variableRateSlope1: parseUnits("0.022", 27).toString(),
  variableRateSlope2: parseUnits("0.473", 27).toString(),
  stableRateSlope1: parseUnits("0.07", 27).toString(),
  stableRateSlope2: parseUnits("3", 27).toString(),
  baseStableRateOffset: parseUnits("0.02", 27).toString(),
  stableRateExcessOffset: parseUnits("0.05", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

// SOL: 0 % base, 4.5 % slope1, 45 % slope2, 85 % optimal usage (max 49.5 %, same ceiling as DOT
// and ETH), sized to keep the borrow rate under the jitoSOL staking APY (4.82 % at the time) up to
// the kink. Replaces the original DOT strategy SOL launched on.
export const rateStrategySOL: IInterestRateStrategyParams = {
  name: "rateStrategySOL",
  optimalUsageRatio: parseUnits("0.85", 27).toString(),
  baseVariableBorrowRate: "0",
  variableRateSlope1: parseUnits("0.045", 27).toString(),
  variableRateSlope2: parseUnits("0.45", 27).toString(),
  stableRateSlope1: parseUnits("0.07", 27).toString(),
  stableRateSlope2: parseUnits("3", 27).toString(),
  baseStableRateOffset: parseUnits("0.02", 27).toString(),
  stableRateExcessOffset: parseUnits("0.05", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

export const rateStrategyPRIME: IInterestRateStrategyParams = {
  name: "rateStrategyPRIME",
  optimalUsageRatio: parseUnits("0.75", 27).toString(),
  baseVariableBorrowRate: "0",
  variableRateSlope1: parseUnits("0.02", 27).toString(),
  variableRateSlope2: parseUnits("0.2", 27).toString(),
  stableRateSlope1: parseUnits("0.07", 27).toString(),
  stableRateSlope2: parseUnits("3", 27).toString(),
  baseStableRateOffset: parseUnits("0.02", 27).toString(),
  stableRateExcessOffset: parseUnits("0.05", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

export const rateStrategyStables: IInterestRateStrategyParams = {
  name: "rateStrategyStables",
  optimalUsageRatio: parseUnits("0.7", 27).toString(),
  baseVariableBorrowRate: parseUnits("0.02", 27).toString(),
  variableRateSlope1: parseUnits("0.04", 27).toString(),
  variableRateSlope2: parseUnits("0.58", 27).toString(),
  stableRateSlope1: parseUnits("0.005", 27).toString(),
  stableRateSlope2: parseUnits("0.6", 27).toString(),
  baseStableRateOffset: parseUnits("0.01", 27).toString(),
  stableRateExcessOffset: parseUnits("0.08", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

export const rateStrategyStables80: IInterestRateStrategyParams = {
  name: "rateStrategyStables80",
  optimalUsageRatio: parseUnits("0.8", 27).toString(),
  baseVariableBorrowRate: parseUnits("0.02", 27).toString(),
  variableRateSlope1: parseUnits("0.04", 27).toString(),
  variableRateSlope2: parseUnits("0.58", 27).toString(),
  stableRateSlope1: parseUnits("0.005", 27).toString(),
  stableRateSlope2: parseUnits("0.6", 27).toString(),
  baseStableRateOffset: parseUnits("0.01", 27).toString(),
  stableRateExcessOffset: parseUnits("0.08", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};

// USDC / USDT (native and Wormhole): 1 % base, 8 % at the 85 % kink, 25 % at full utilisation
// (slope1 = 8 - 1, slope2 = 25 - 8). Replaces rateStrategyStables80 (2 / 6 / 64 @ 80 %), whose
// rate jumped by 2.9 points per point of utilisation past the kink. EURC stays on Stables80.
export const rateStrategyStables85: IInterestRateStrategyParams = {
  name: "rateStrategyStables85",
  optimalUsageRatio: parseUnits("0.85", 27).toString(),
  baseVariableBorrowRate: parseUnits("0.01", 27).toString(),
  variableRateSlope1: parseUnits("0.07", 27).toString(),
  variableRateSlope2: parseUnits("0.17", 27).toString(),
  stableRateSlope1: parseUnits("0.005", 27).toString(),
  stableRateSlope2: parseUnits("0.6", 27).toString(),
  baseStableRateOffset: parseUnits("0.01", 27).toString(),
  stableRateExcessOffset: parseUnits("0.08", 27).toString(),
  optimalStableToTotalDebtRatio: parseUnits("0.2", 27).toString(),
};
