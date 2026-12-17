import { zeroAddress } from 'viem'

export const treasury = '0x6d6f646c70792f74727372790000000000000000'
export const admin = '0xaa7e0000000000000000000000000000000aa7e0'
export const receipt = '0x8184e2f7c477d165772c21f7a2dbbb61a76e7fc4'
export const bilVault = '0x6a21891db0940491603f3cca0a9f4dba4c6e810c'
export const hollar = '0x531a654d1696ed52e7275a8cede955e82620f99a'
export const emission = '0x08e8533cd99f96bd234d8734196285960c613e09'
export const oracle = '0xad33c0f0c42c5a0eaa65b5895d2bdb20cb6e8760'
const bilOracle = '0xa8bbc362fba60f81cb64e0e57cfea972b4c8498a'
const pool = '0x1b02e051683b5cfac5929c25e84adb26ecf87b38'
const precompile = (n) => '0x' + (2 ** 32 + n).toString(16).padStart(40, '0')
export const venues = {
  hollar,
  bil: bilVault,
  bilPool: '0x69310fda58c819ad82df7d2cb61841c853337a53',
  bilUnderlying: precompile(550),
  bilReceipt: receipt,
  factory: '0xc9efdc68f8a107a27ab4ac614eb3c5ed25b95522',
  rewards: '0x7472a3d0891df2401d981a5954d07e364f05060f',
  synthetic: '0xb94025f14fdc01f8e3b0c34311bcbae0febd1a4a',
}
const prime = precompile(43)
const aPrime = '0x4c892a298a9c6b4ced988b3d6e9cf93333aadcF7'.toLowerCase()
const vHollar = '0x342923782ccaebf9c38dd9cb40436e82c42c73b5'
const pools = [
  [21, 1021, 114, '0x6250c75785e21190e9fe2bec56540fda4fbd8c6a', '0x8894940baa4c7c26d8d84247d93c6d2e40a5af4f'],
  [23, 1023, 115, '0xa538acee9d185683e14face48bc9ee2a0759f2a0', '0xc92051fa011a1ce83f50a9b1ea8ebbddfa8ca272'],
]
export const stables = pools.map(([id]) => precompile(id))
export const feeds = [
  [hollar, 222, hollar, oracle],
  [receipt, 55, precompile(550), bilOracle],
  [prime, 43, prime, oracle],
  ...pools.flatMap(([id, wrapped, share, aToken]) => [
    [precompile(id), id, precompile(id), oracle],
    [aToken, wrapped, precompile(id), oracle],
    [precompile(share), share, precompile(share), oracle],
  ]),
]

const empty = {
  pool: zeroAddress,
  eMode: 0,
  collateral: [],
  debt: [],
  liquid: [],
  swaps: [],
  lpPools: [],
  rewardTokens: [],
  rewardSources: [],
  looper: {
    collateral: zeroAddress,
    aCollateral: zeroAddress,
    debt: zeroAddress,
    variableDebt: zeroAddress,
    feeAsset: zeroAddress,
    debtAssetId: 0,
    aCollateralAssetId: 0,
    feeAssetId: 0,
    eMode: 0,
    slippageBps: 0,
    leverage: 0n,
    minHf: 0n,
    stepHf: 0n,
    feeReserve: 0n,
    minIntentDebt: 0n,
    minIntentAToken: 0n,
  },
}

export function strategies(config) {
  const maxSlippageBps = config.slippageBps
  const swap = (assetIn, assetOut, route = []) => ({ assetIn, assetOut, route, maxSlippageBps })
  const stable = pools.flatMap(([id, wrapped, share]) => [
    swap(precompile(id), hollar, [
      { venue: 4, pool: 0, assetOut: wrapped },
      { venue: 2, pool: share, assetOut: 222 },
    ]),
    swap(precompile(id), prime),
  ])
  return [
    {
      ...empty,
      swaps: [
        ...stable,
        swap(prime, hollar),
        swap(receipt, hollar, [{ venue: 2, pool: 10055, assetOut: 222 }]),
      ],
    },
    {
      ...empty,
      pool,
      looper: {
        collateral: prime,
        aCollateral: aPrime,
        debt: hollar,
        variableDebt: vHollar,
        feeAsset: precompile(0),
        debtAssetId: 222,
        aCollateralAssetId: 1043,
        feeAssetId: 0,
        eMode: 0,
        slippageBps: config.looperSlippageBps,
        leverage: BigInt(config.maxLeverage),
        minHf: BigInt(config.minHf),
        stepHf: BigInt(config.stepHf),
        feeReserve: BigInt(config.feeReserve),
        minIntentDebt: BigInt(config.minIntentDebt),
        minIntentAToken: BigInt(config.minIntentAToken),
      },
      rewardSources: [aPrime, vHollar],
      rewardTokens: [prime],
    },
    {
      ...empty,
      pool,
      collateral: [...stables, precompile(114), precompile(115)],
      liquid: [...stables, hollar, precompile(114), precompile(115)],
      lpPools: pools.flatMap(([, , id, wrapped]) =>
        [wrapped, hollar].map((leg) => ({ leg, share: precompile(id), maxSlippageBps }))
      ),
      rewardSources: pools.flatMap(([, , , a, share]) => [a, share]),
      rewardTokens: [prime],
    },
  ]
}

export async function connect(endpoint) {
  const { ApiPromise, WsProvider } = await import('@polkadot/api')
  const api = await ApiPromise.create({
    provider: new WsProvider(endpoint),
    noInitWarn: true,
    throwOnConnect: true,
  })
  if (api.genesisHash.toHex() !== '0xafdc188f45c71dacbaa0b62e16a91f726c7b8699a9748cdf715459de6b7f366d') {
    await api.disconnect()
    throw Error('Wrong Hydration genesis')
  }
  return api
}

export function evm(api, { from, to, data, gas }) {
  const call = api.tx.evm.call(from, to, data, 0, gas, 600000000, null, null, [], [])
  return api.tx.dispatcher.dispatchEvmCall(call)
}

// Inner call for the native multisig. The signing app supplies threshold, timepoint, signatories, weight.
export function multisig(api, transaction) {
  const call = evm(api, transaction).method
  return {
    call: call.toHex(),
    hash: call.hash.toHex(),
    specVersion: api.runtimeVersion.specVersion.toNumber(),
  }
}

export function governance(api, calls) {
  return api.tx.utility.batchAll(
    calls.map((c) => {
      if (c.register) {
        const { id, token, deposit } = c.register
        const location = { parents: 0, interior: { X1: [{ AccountKey20: { network: null, key: token } }] } }
        return api.tx.assetRegistry.register(
          id,
          'HODLAR',
          'Erc20',
          deposit,
          'HODLAR',
          18,
          location,
          null,
          true
        )
      }
      if (c.from !== treasury && c.from !== admin) throw Error('Invalid origin')
      const origin = { system: { Signed: c.from.padEnd(66, '0') } }
      return api.tx.utility.dispatchAsFallible(origin, evm(api, c))
    })
  )
}
