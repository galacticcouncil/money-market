import assert from 'node:assert/strict'
import test from 'node:test'
import {
  decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, getAddress, keccak256, parseAbi,
} from 'viem'
import { stables } from '../hydration.mjs'
import { choose, cycle, startupDelay } from '../lark/depositor.mjs'

const user = '0xAEAbc88335B457B9FbEF7Baa81E90fca1bF33e72'
const vault = '0x40cca3da6cead6dada9e9ffc4c06e9039791876a'
const unit = 10n ** 18n
const micro = 10n ** 6n
const assets = stables.map((address, i) => ({ address, symbol: ['USDC', 'USDT'][i], balance: 5000n * micro }))
const state = {
  seeded: true, paused: 0, depositCap: 5000n * unit, minAmount: unit, obligations: 1500n * unit,
  activeSupply: 1100n * unit, activeObligations: 1200n * unit,
  stables, hodlar: '0x0a93f18cd95fd8e6aba6e31ae302017f3c80db26',
}
const low = min => min
const high = (_, max) => max - 1

test('draws one eligible token and a whole amount with both endpoints included', () => {
  const first = choose(state, assets, low)
  const last = choose(state, assets, high)
  assert.deepEqual([first.symbol, first.amount], ['USDC', 100n * micro])
  assert.deepEqual([last.symbol, last.amount], ['USDT', 1000n * micro])
  const quote = 100n * unit * 1100n / 1200n
  assert.equal(first.minimum, quote - quote / 10000n)
})

test('applies cap, queued obligations, rounding, balances, minimum and deposit pause independently', () => {
  const tight = { ...state, depositCap: state.obligations + 201n * unit - 1n, paused: 6 }
  const poor = { ...assets[0], balance: 100n * micro - 1n }
  assert.equal(choose(tight, [poor, assets[1]], high).units, 200)
  assert.equal(choose(tight, [poor, assets[1]], low).symbol, 'USDT')
  assert.equal(choose(tight, [{ ...poor, balance: 101n * micro - 1n }], high).units, 100)
  assert.equal(choose({ ...tight, minAmount: 100n * unit + 1n }, assets, low).units, 101)
  assert.ok(choose(tight, [poor]).skip)
  for (const change of [{ paused: 1 }, { paused: 7 }, { seeded: false },
    { minAmount: 201n * unit }, { depositCap: state.obligations + 100n * unit - 1n }])
    assert.ok(choose({ ...tight, ...change }, assets).skip)
})

const abi = parseAbi([
  'event Deposited(address indexed user,address indexed token,uint256 amount,uint256 value,uint256 hodlar)',
  'function deposit(address token,uint256 amount,uint256 minHodlarOut) returns (uint256)',
])
function mock() {
  const now = BigInt(Math.floor(Date.now() / 1000))
  const signed = []
  const account = { address: user, signTransaction: async tx => { signed.push(tx); return tx.data } }
  const client = {
    getBlock: async ({ blockNumber } = {}) => ({ number: blockNumber ?? 29000n, timestamp: now - (blockNumber ? 72n : 0n) }),
    getChainId: async () => 222222,
    request: async ({ params }) => params[0] === 0
      ? '0x781592e5a5fb24aa0662137f3675d78f6d214580c751f1ec02d0816ed0288269'
      : '0x230b4bb857c2636ef2d358ef0c58fa56a253ef55c26fe97ed9b157a510244121',
    codeHash: async address => address === vault
      ? '0x1830a9f72b1e550489db3d507f3d0d64a72d202d754840c34fceaa4e6dacbdca'
      : '0x5ce2dfd73d2037a007412136883d939a6252bd94c78d274713af7423f94e8b63',
    getStorageAt: async () => '0x00000000000000000000000071ef432a9bdb258732972e86427b42853e238f6a',
    readContract: async ({ functionName }) => ({
      ...state, decimals: 6, balanceOf: 1500n * micro, allowance: 0n,
    })[functionName],
    getLogs: async () => [],
    getBalance: async () => 10n ** 15n, getGasPrice: async () => 1500000n,
    estimateContractGas: async () => 150000n, getTransactionCount: async () => signed.length,
    simulateContract: async () => ({ result: true }),
    sendRawTransaction: async ({ serializedTransaction }) => keccak256(serializedTransaction),
    waitForTransactionReceipt: async ({ hash }) => ({
      transactionHash: hash, status: 'success', blockNumber: 29002n, logs: [{
        address: vault, topics: encodeEventTopics({ abi, eventName: 'Deposited', args: { user, token: stables[0] } }),
        data: encodeAbiParameters(abi[0].inputs.slice(2), [100n * micro, 100n * unit, 100n * unit * 11n / 12n]),
      }],
    }),
  }
  return { client, account, signed }
}

test('check mode is keyless, live mode approves the exact input and checks deposit event', async () => {
  const { client, account, signed } = mock()
  assert.equal((await cycle(client, undefined, low)).check, true)
  assert.equal(signed.length, 0)
  const receipt = await cycle(client, account, low)
  assert.equal(receipt.included, 29002)
  assert.deepEqual(signed.map(t => [t.to, t.nonce]), [[stables[0], 0], [vault, 1]])
  const approval = decodeFunctionData({ abi: erc20Abi, data: signed[0].data })
  assert.equal(approval.functionName, 'approve')
  assert.deepEqual(approval.args, [getAddress(vault), 100n * micro])
  const deposit = decodeFunctionData({ abi, data: signed[1].data })
  assert.equal(deposit.functionName, 'deposit')
  assert.deepEqual(deposit.args, [stables[0], 100n * micro, choose(state, assets, low).minimum])
})

test('wrong fork, stale blocks, unexpected implementation, pending nonce or high gas prevent signing', async () => {
  for (const change of [
    { getChainId: () => 1 }, { request: () => 'another fork' }, { getStorageAt: () => '0x' },
    { getBlock: () => ({ number: 29001n, timestamp: 1n }) }, { codeHash: () => 'other' },
    { getTransactionCount: ({ blockTag }) => blockTag === 'pending' ? 1 : 0 },
    { getGasPrice: () => 10_000_001n }, { getBalance: () => 0n }, { estimateContractGas: () => 2_000_001n },
    { simulateContract: () => ({ result: false }) },
  ]) {
    const { client, account, signed } = mock()
    await assert.rejects(cycle({ ...client, ...change }, account, low))
    assert.equal(signed.length, 0)
  }
  await assert.rejects(cycle(mock().client, { address: vault }), /Wrong signer/)
})

test('rejects missing events and a fork change between approval and deposit', async () => {
  const { client, account, signed } = mock()
  const receipt = client.waitForTransactionReceipt
  client.waitForTransactionReceipt = async args => {
    client.request = () => 'reset'
    return receipt(args)
  }
  await assert.rejects(cycle(client, account, low), /Wrong Lark fork/)
  assert.equal(signed.length, 1)
  const second = mock()
  second.client.waitForTransactionReceipt = () => ({ status: 'success', logs: [] })
  await assert.rejects(cycle(second.client, second.account, low), /Unexpected deposit event/)
})

test('restarts respect the last deposit by this account', async () => {
  const { client } = mock()
  assert.equal(await startupDelay(client), 0)
  client.getLogs = ({ address, args }) => {
    assert.equal(address, vault)
    assert.equal(args.user, user)
    return [{ blockNumber: 28988n }]
  }
  assert.equal(await startupDelay(client), 228000)
})
