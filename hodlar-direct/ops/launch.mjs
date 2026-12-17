// Builds unsigned Hydration Root calls. Never loads a key or broadcasts.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  parseAbi,
  zeroAddress,
  zeroHash,
} from 'viem'
import { z } from 'zod'
import { abi, address, json, role, same, uint } from './policy.mjs'
import {
  admin,
  bilVault,
  connect,
  emission,
  feeds,
  governance,
  hollar,
  receipt,
  stables,
  strategies,
  treasury,
  venues,
} from './hydration.mjs'

const external = parseAbi([
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function convertToAssets(uint256) view returns (uint256)',
  'function addFacilitator(address,string,uint128)',
  'function getFacilitatorBucket(address) view returns (uint256,uint256)',
  'function setClaimer(address,address)',
  'function getClaimer(address) view returns (address)',
  'function vault() view returns (address)',
  'function allowance(address,address) view returns (uint256)',
  'function owner() view returns (address)',
])
const positive = uint.refine((n) => BigInt(n) > 0n)
const launchSchema = z
  .object({
    vault: address,
    token: address,
    guardian: address,
    upgrader: address,
    manager: address,
    pauser: address,
    shares: positive,
    value: positive,
    capacity: positive,
    depositCap: positive,
    minAmount: positive,
    assetId: z.number().int().positive(),
    existentialDeposit: positive,
    fixedAPRBps: z.number().int().min(0).max(10000),
    slippageBps: z.number().int().min(0).max(9999),
    looperSlippageBps: z.number().int().min(0).max(500),
    maxLeverage: positive,
    minHf: positive,
    stepHf: positive,
    feeReserve: positive,
    minIntentDebt: positive,
    minIntentAToken: positive,
  })
  .strict()
  .refine(
    (c) =>
      new Set(
        [admin, treasury, c.guardian, c.upgrader, c.manager, c.pauser, c.token, c.vault].map((s) =>
          s.toLowerCase()
        )
      ).size === 8,
    'Role or contract address collision'
  )
  .refine(
    (c) =>
      BigInt(c.stepHf) >= 1010000000000000000n &&
      BigInt(c.minHf) >= BigInt(c.stepHf) + 50000000000000000n &&
      BigInt(c.maxLeverage) > 10n ** 18n,
    'Invalid PRIME limits'
  )

export function launch(input) {
  const c = launchSchema.parse(input)
  const call = (to, functionName, args, gas = 500000, from = admin) => ({
    from,
    to,
    gas,
    functionName,
    data: encodeFunctionData({ abi: to === c.vault ? abi : external, functionName, args }),
  })
  const vault = (name, args, gas) => call(c.vault, name, args, gas)
  const [idle, prime, lp] = strategies(c)
  return [
    call(receipt, 'approve', [c.vault, BigInt(c.shares)], 300000, treasury),
    vault('seedBil', [treasury, BigInt(c.shares), BigInt(c.value)], 4000000),
    { register: { id: c.assetId, token: c.token, deposit: c.existentialDeposit } },
    call(hollar, 'addFacilitator', [c.vault, 'HODLAR', BigInt(c.capacity)]),
    vault('grantRole', [role('PAUSER'), c.pauser]),
    vault('setDepositCap', [BigInt(c.depositCap)]),
    vault('setFixedAPR', [BigInt(c.fixedAPRBps)]),
    vault('setMinAmount', [BigInt(c.minAmount)]),
    vault('setWithdrawalDelay', [172800n]),
    ...stables.map((token) => vault('setStable', [token, true])),
    ...feeds.map(([token, id, priceAsset, oracle]) =>
      vault('setPricing', [token, { id, priceAsset, oracle }])
    ),
    vault('setStrategyConfig', [0n, idle], 3000000),
    vault('addStrategy', [2, 0n, prime], 3000000),
    vault('addStrategy', [1, 0n, lp], 4000000),
  ]
}

export function activation(c, accounts) {
  launchSchema.parse(c)
  return [
    ...claimers(c, accounts),
    ...[
      ['unpause', [7]],
      ['grantRole', [role('MANAGER'), c.manager]],
    ].map(([functionName, args]) => ({
      from: admin,
      to: c.vault,
      gas: 500000,
      functionName,
      data: encodeFunctionData({ abi, functionName, args }),
    })),
  ]
}

export function claimers(c, accounts) {
  return accounts
    .filter((a) => !same(a, zeroAddress))
    .map((a) => ({
      from: admin,
      to: emission,
      gas: 500000,
      functionName: 'setClaimer',
      data: encodeFunctionData({ abi: external, functionName: 'setClaimer', args: [a, c.vault] }),
    }))
}

export async function inspect(client, input, stage) {
  const c = launchSchema.parse(input)
  if ((await client.getChainId()) !== 222222) throw Error('Wrong EVM chain')
  const blockNumber = await client.getBlockNumber()
  const read = (to, functionName, ...args) =>
    client.readContract({
      address: to,
      abi: to === c.vault ? abi : external,
      functionName,
      args,
      blockNumber,
    })
  const get = (...args) => read(c.vault, ...args)
  const check = (v, name) => {
    if (!v) throw Error('Readiness check failed for ' + name)
  }
  check(same(await get('hodlar'), c.token), 'token')
  const v = await get('venues')
  check(same(await read(c.token, 'vault'), c.vault), 'token issuer')
  for (const [name, address] of Object.entries(venues)) check(same(v[name], address), name)
  check(same(await read(emission, 'owner'), admin), 'emission manager')
  for (const [name, who] of [
    ['ADMIN', admin],
    ['GUARDIAN', c.guardian],
    ['UPGRADER', c.upgrader],
  ]) {
    check(await get('hasRole', name === 'ADMIN' ? zeroHash : role(name), who), name)
  }
  const quote = await read(bilVault, 'convertToAssets', BigInt(c.shares))
  const [capacity, debt] = await read(hollar, 'getFacilitatorBucket', c.vault)
  const balance = await read(receipt, 'balanceOf', treasury)
  const result = { blockNumber, treasuryBalance: balance, quote, proposedValue: c.value, capacity, debt }
  const active = stage === 'live' || stage === 'claimers'
  check((await get('paused')) === (active ? 0 : 7), 'pauses')
  check((await get('hasRole', role('MANAGER'), c.manager)) === active, 'manager')
  if (stage === 'seed') {
    check(!(await get('seeded')) && (await get('obligations')) === 0n && capacity === 0n, 'empty vault')
    check(balance >= BigInt(c.shares), 'treasury balance')
    return result
  }
  check((await get('seeded')) && capacity === BigInt(c.capacity), 'seed and bucket')
  check(await get('hasRole', role('PAUSER'), c.pauser), 'pauser')
  if (!active) {
    check((await read(receipt, 'allowance', treasury, c.vault)) === 0n, 'unspent treasury approval')
    check((await read(receipt, 'balanceOf', c.vault)) + 1n >= BigInt(c.shares), 'BIL receipt')
    check((await read(c.token, 'balanceOf', treasury)) === BigInt(c.value), 'treasury issuance')
  }
  for (const name of ['depositCap', 'fixedAPRBps', 'minAmount', 'withdrawalDelay']) {
    check((await get(name)) === BigInt(name === 'withdrawalDelay' ? 172800 : c[name]), name)
  }
  check(
    (await get('stables'))
      .map((t) => t.toLowerCase())
      .sort()
      .join() === [...stables].sort().join(),
    'stables'
  )
  for (const [token, id, key, oracle] of feeds) {
    const p = await get('pricing', token)
    check(p.id === id && same(p.priceAsset, key) && same(p.oracle, oracle), token)
  }
  const expected = strategies(c)
  check((await get('strategies')).length === expected.length, 'strategy count')
  const type = abi.find((f) => f.name === 'setStrategyConfig').inputs[1]
  result.accounts = []
  result.missingClaimers = []
  for (const [i, config] of expected.entries()) {
    const s = await get('getStrategy', BigInt(i))
    check(
      s.kind === [0, 2, 1][i] &&
        encodeAbiParameters([type], [config]) === encodeAbiParameters([type], [s.config]),
      'strategy ' + i
    )
    if (i) result.accounts.push(s.account)
    if (
      i &&
      !same(s.account, zeroAddress) &&
      !same(await read(v.rewards, 'getClaimer', s.account), c.vault)
    ) {
      result.missingClaimers.push(s.account)
    }
  }
  if (stage === 'live') check(!result.missingClaimers.length, 'reward permissions, run claimers')
  return result
}

async function main() {
  const stage = process.argv[2]
  if (!['seed', 'activate', 'live', 'claimers'].includes(stage))
    throw Error('Choose seed, activate, live or claimers')
  const c = JSON.parse(readFileSync(process.env.LAUNCH_FILE))
  if (!process.env.RPC_URL || !process.env.WS_URL) throw Error('Set RPC_URL and WS_URL')
  const client = createPublicClient({ transport: http(process.env.RPC_URL) })
  const status = await inspect(client, c, stage)
  const api = await connect(process.env.WS_URL)
  try {
    const registered = await api.query.assetRegistry.assets(c.assetId)
    if (registered.isSome === (stage === 'seed')) throw Error('Unexpected registry status')
    if (stage !== 'seed') {
      const location = (await api.query.assetRegistry.assetLocations(c.assetId)).toJSON()
      if (!JSON.stringify(location).toLowerCase().includes(c.token.toLowerCase()))
        throw Error('Wrong registered token')
    }
    if (stage === 'live') return console.log(json(status))
    const calls =
      stage === 'seed'
        ? launch(c)
        : stage === 'activate'
        ? activation(c, status.accounts)
        : claimers(c, status.missingClaimers)
    if (!calls.length) throw Error('All current accounts are authorized')
    const call = governance(api, calls).method
    console.log(
      json({
        stage,
        status,
        calls,
        specVersion: api.runtimeVersion.specVersion.toNumber(),
        preimage: call.toHex(),
        hash: call.hash.toHex(),
        length: call.encodedLength,
      })
    )
  } finally {
    await api.disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.shortMessage || e.message)
    process.exitCode = 1
  })
