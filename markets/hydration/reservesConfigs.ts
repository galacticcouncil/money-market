import { rateStrategyVolatileOne } from "./../aave/rateStrategies";
import { eContractid, IReserveParams } from "../../helpers/types";
import {
  rateStrategyDOT,
  rateStrategyDOT275,
  rateStrategyETH,
  rateStrategySOL,
  rateStrategyPRIME,
  rateStrategyStables,
  rateStrategyStables80,
  rateStrategyStables85,
} from "./rateStrategies";

const supplyCap = "12000000";
const borrowCap = "6000000";
const debtCeiling = "0";
const reserveFactor = "2000";

export const strategyUSDC: IReserveParams = {
  strategy: rateStrategyStables85,
  baseLTVAsCollateral: "8000",
  liquidationThreshold: "9000",
  liquidationBonus: "10300",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "6",
  aTokenImpl: eContractid.AToken,
  reserveFactor: "1000",
  supplyCap,
  borrowCap,
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyUSDT = strategyUSDC;

// Wormhole NTT USDC (21) / USDT (23): native stables' params, own caps.
export const strategyUSDCwh: IReserveParams = {
  ...strategyUSDC,
  supplyCap: "2000000",
  borrowCap: "1000000",
};

export const strategyUSDTwh = strategyUSDCwh;

export const strategyWETH: IReserveParams = {
  strategy: rateStrategyVolatileOne,
  baseLTVAsCollateral: "7000",
  liquidationThreshold: "8000",
  liquidationBonus: "10500",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "850",
  borrowCap: "250",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyWBTC = {
  ...strategyWETH,
  baseLTVAsCollateral: "6000",
  liquidationThreshold: "7000",
  supplyCap: "1",
  borrowCap: "10",
  reserveDecimals: "8",
};

export const strategyDOT: IReserveParams = {
  strategy: rateStrategyDOT275,
  baseLTVAsCollateral: "8000",
  liquidationThreshold: "8500",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "10",
  aTokenImpl: eContractid.AToken,
  reserveFactor: "1000",
  supplyCap: "25,000,000".replace(/,/g, ""),
  borrowCap: "17,000,000".replace(/,/g, ""),
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyVDOT: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "6000",
  liquidationThreshold: "7000",
  liquidationBonus: "10800",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "10",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "2,222,222".replace(/,/g, ""),
  borrowCap: "111111",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyTBTC: IReserveParams = {
  strategy: rateStrategyVolatileOne,
  baseLTVAsCollateral: "8000",
  liquidationThreshold: "8500",
  liquidationBonus: "10500",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "50",
  borrowCap: "20",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyGDOT: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "6900",
  liquidationThreshold: "7500",
  liquidationBonus: "10750",
  liquidationProtocolFee: "1000",
  borrowingEnabled: false,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "30,000,000".replace(/,/g, ""),
  borrowCap: "0",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyETH: IReserveParams = {
  strategy: rateStrategyETH,
  baseLTVAsCollateral: "7500",
  liquidationThreshold: "8500",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "4,444".replace(/,/g, ""),
  borrowCap: "2,222".replace(/,/g, ""),
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyGETH: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "8000",
  liquidationThreshold: "8500",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: false,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "8,000".replace(/,/g, ""),
  borrowCap: "0",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategy3POOL: IReserveParams = {
  strategy: rateStrategyStables,
  baseLTVAsCollateral: "7500",
  liquidationThreshold: "8500",
  liquidationBonus: "10350",
  liquidationProtocolFee: "1000",
  borrowingEnabled: false,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "5,000,000".replace(/,/g, ""),
  borrowCap: "0",
  debtCeiling,
  borrowableIsolation: false,
};

const strategyHtoken: IReserveParams = {
  ...strategy3POOL,
  baseLTVAsCollateral: "7000",
  liquidationThreshold: "8000",
};

export const strategyHUSDT: IReserveParams = {
  ...strategyHtoken,
  supplyCap: "8,000,000".replace(/,/g, ""),
};

export const strategyHUSDC: IReserveParams = {
  ...strategyHtoken,
  supplyCap: "8,000,000".replace(/,/g, ""),
};

// Wormhole H-pools: HOLLAR / aUSDC.wh (114) and HOLLAR / aUSDT.wh (115). Same as the
// Polkadot H-pools at their live cap.
export const strategyHUSDCwh: IReserveParams = {
  ...strategyHtoken,
  supplyCap: "4,000,000".replace(/,/g, ""),
};

export const strategyHUSDTwh = strategyHUSDCwh;

export const strategyHUSDS: IReserveParams = {
  ...strategyHtoken,
  supplyCap: "4,000,000".replace(/,/g, ""),
};

export const strategyHUSDe: IReserveParams = {
  ...strategyHtoken,
  supplyCap: "4,000,000".replace(/,/g, ""),
};

export const strategyPAXG: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "7000",
  liquidationThreshold: "7500",
  liquidationBonus: "10500",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "250",
  borrowCap: "175",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyPRIME: IReserveParams = {
  strategy: rateStrategyPRIME,
  baseLTVAsCollateral: "8500",
  liquidationThreshold: "8800",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "6",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "15000000",
  borrowCap: "3000000",
  debtCeiling: "1200000000",
  borrowableIsolation: false,
};

export const strategySIGIL: IReserveParams = {
  strategy: rateStrategyStables,
  baseLTVAsCollateral: "8500",
  liquidationThreshold: "8800",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: false,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "1100000",
  borrowCap: "0",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyApyUSD: IReserveParams = {
  strategy: rateStrategyVolatileOne,
  baseLTVAsCollateral: "8500",
  liquidationThreshold: "8800",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "5000000",
  borrowCap: "3000000",
  debtCeiling: "222222200",
  borrowableIsolation: false,
};

// GIGASOL reserve configurations
export const strategySOL: IReserveParams = {
  strategy: rateStrategySOL,
  baseLTVAsCollateral: "7000",
  liquidationThreshold: "7500",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "9", // SOL has 9 decimals
  aTokenImpl: eContractid.AToken,
  reserveFactor, // 20%
  supplyCap: "50,000".replace(/,/g, ""),
  borrowCap: "25,000".replace(/,/g, ""),
  debtCeiling,
  borrowableIsolation: false,
};

// HYPE (Wormhole NTT, asset 1001355) — raw Omnipool asset, SOL-style params.
// Caps sized to $1M supply / $500k borrow at the HYPE/USD feed at listing ($79.69).
export const strategyHYPE: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "7000",
  liquidationThreshold: "7500",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor, // 20%
  supplyCap: "12,500".replace(/,/g, ""),
  borrowCap: "6,250".replace(/,/g, ""),
  debtCeiling,
  borrowableIsolation: false,
};

// ZEC (Wormhole NTT, asset 1001357, 8 decimals) — raw Omnipool asset, same params as HYPE.
// Caps sized to $1M supply / $500k borrow at the ZEC/USD feed at listing ($1,234.90).
export const strategyZEC: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "7000",
  liquidationThreshold: "7500",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "8",
  aTokenImpl: eContractid.AToken,
  reserveFactor, // 20%
  supplyCap: "809",
  borrowCap: "404",
  debtCeiling,
  borrowableIsolation: false,
};

// SPY (Wormhole NTT, asset 1001356, 18 decimals) — raw Omnipool asset, same params as HYPE/ZEC.
// Caps sized to $1M supply / $500k borrow at the SPY/USD feed at listing ($772.94).
export const strategySPY: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "7000",
  liquidationThreshold: "7500",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor, // 20%
  supplyCap: "1293",
  borrowCap: "646",
  debtCeiling,
  borrowableIsolation: false,
};

// NEAR (Wormhole NTT, asset 1001358, 24 decimals) — raw Omnipool asset, same params as HYPE/ZEC/SPY.
// Caps sized to $1M supply / $500k borrow at the NEAR/USD feed at listing ($4.0248).
export const strategyNEAR: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "7000",
  liquidationThreshold: "7500",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "24",
  aTokenImpl: eContractid.AToken,
  reserveFactor, // 20%
  supplyCap: "248459",
  borrowCap: "124229",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyGSOL: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "6000",
  liquidationThreshold: "7000",
  liquidationBonus: "10700",
  liquidationProtocolFee: "1000",
  borrowingEnabled: false, // Stablepool LP tokens cannot be borrowed
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18", // LP tokens use 18 decimals
  aTokenImpl: eContractid.AToken,
  reserveFactor,
  supplyCap: "100,000".replace(/,/g, ""),
  borrowCap: "0",
  debtCeiling,
  borrowableIsolation: false,
};

// wstETH (1000809) and jitoSOL (40): the LST legs of the GETH / GSOL stableswap pools, listed as
// vDOT is listed next to GDOT. wstETH params are GETH's shifted by the vDOT-vs-GDOT deltas
// (LTV -9, LT -5, bonus +0.5 pt); jitoSOL takes vDOT's own 60/70/8 %; caps are the GETH / GSOL supply caps scaled by the
// vDOT/GDOT cap ratio in USD terms (11.3 %), borrow cap 5 % of supply cap like vDOT.
export const strategyWSTETH: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "7100",
  liquidationThreshold: "8000",
  liquidationBonus: "10750",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "18",
  aTokenImpl: eContractid.AToken,
  reserveFactor, // 20%
  supplyCap: "740",
  borrowCap: "37",
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyJITOSOL: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "6000", // = vDOT (user: GSOL-relative deltas gave 51/65, too low)
  liquidationThreshold: "7000",
  liquidationBonus: "10800",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "9",
  aTokenImpl: eContractid.AToken,
  reserveFactor, // 20%
  supplyCap: "8800",
  borrowCap: "440",
  debtCeiling,
  borrowableIsolation: false,
};

// HEURC reserve configurations
export const strategyEURC: IReserveParams = {
  strategy: rateStrategyStables80,
  baseLTVAsCollateral: "7500",
  liquidationThreshold: "8000",
  liquidationBonus: "10300",
  liquidationProtocolFee: "1000",
  borrowingEnabled: true,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "6", // EURC has 6 decimals
  aTokenImpl: eContractid.AToken,
  reserveFactor: "1000",
  supplyCap: "4,000,000".replace(/,/g, ""),
  borrowCap: "3,500,000".replace(/,/g, ""),
  debtCeiling,
  borrowableIsolation: false,
};

export const strategyHEURC: IReserveParams = {
  ...strategyHtoken,
  supplyCap: "8,000,000".replace(/,/g, ""),
};

export const strategySTHDX: IReserveParams = {
  strategy: rateStrategyDOT,
  baseLTVAsCollateral: "4000",
  liquidationThreshold: "7000",
  liquidationBonus: "10800",
  liquidationProtocolFee: "1000",
  borrowingEnabled: false,
  stableBorrowRateEnabled: false,
  flashLoanEnabled: false,
  reserveDecimals: "12",
  aTokenImpl: eContractid.LockableAToken,
  reserveFactor: "2000",
  supplyCap: "500000000",
  borrowCap: "0",
  debtCeiling: "100000000", // $1,000,000 in cents
  borrowableIsolation: false,
};
