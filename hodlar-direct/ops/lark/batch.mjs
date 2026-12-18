// Board-composed batches for the Lark manager. Builds and rehearses. No signer.
import { encodeFunctionData, formatUnits, parseAbi, parseEventLogs, parseUnits, zeroAddress } from 'viem'
import { z } from 'zod'
import { hollar, oracle } from '../hydration.mjs'
import { abi, actions, encodeOp, role, same } from '../policy.mjs'
import { account as signer, alice, prime } from './prime.mjs'

const precompile = (n) => '0x' + (2 ** 32 + n).toString(16).padStart(40, '0')
const HDX = 10n ** 12n
const GAS_PRICE = 3000000
// The runtime rejects a single EVM call above 2^24 gas, so long lists split into several calls.
const GAS_LIMIT = 2 ** 24
// Fees for the loop's solver callbacks. The vault holds no HDX, so the signer supplies it.
const FEE_BUDGET = 50n * HDX
// Amounts fixed in calldata come from a rehearsal. These margins absorb drift until inclusion.
const SWAP_MARGIN = 10n
const LP_MARGIN = 3n

export const tokens = {
  USDC: { address: precompile(21), decimals: 6, key: precompile(21) },
  USDT: { address: precompile(23), decimals: 6, key: precompile(23) },
  PRIME: { address: prime, decimals: 6, key: prime },
  HOLLAR: { address: hollar, decimals: 18, key: hollar },
}
export const pools = {
  USDC: {
    symbol: 'HUSDC',
    share: precompile(114),
    wrapped: '0x6250c75785e21190e9fe2bec56540fda4fbd8c6a',
    receipt: '0x8894940baa4c7c26d8d84247d93c6d2e40a5af4f',
  },
  USDT: {
    symbol: 'HUSDT',
    share: precompile(115),
    wrapped: '0xa538acee9d185683e14face48bc9ee2a0759f2a0',
    receipt: '0xc92051fa011a1ce83f50a9b1ea8ebbddfa8ca272',
  },
}
const stalls = ['None', 'AaveRefused', 'IntentRejected', 'IntentTooSmall', 'InsufficientHeadroom',
  'TailUnfunded', 'Returned', 'Cancelled', 'FeeBudgetLow']
const ladders = ['Idle', 'Ramping', 'Unwinding']

const amount = z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,18})?$/, 'Enter a positive amount')
const stable = z.enum(['USDC', 'USDT'])
export const stepsSchema = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('swap'), from: z.enum(['USDC', 'USDT', 'PRIME']), to: z.enum(['PRIME', 'HOLLAR']), amount }).strict(),
  z.object({ kind: z.literal('supply'), asset: stable, amount }).strict(),
  z.object({ kind: z.literal('withdraw'), asset: stable, to: z.enum(['USDC', 'USDT', 'HOLLAR']), amount }).strict(),
  z.object({
    kind: z.literal('loop'), from: z.enum(['USDC', 'USDT', 'PRIME']), amount,
    leverage: z.string().regex(/^[1-9](\.\d{1,2})?$/).optional(),
  }).strict(),
  z.object({ kind: z.literal('unwind'), percent: z.number().int().min(1).max(100) }).strict(),
])).min(1).max(8)

const looperAbi = parseAbi([
  'function nav() view returns (uint256)',
  'function leverage() view returns (uint256)',
  'function healthFactor() view returns (uint256)',
  'function ladder() view returns (uint8)',
  'function stalled() view returns (uint8)',
  'function pending() view returns ((uint64 nonce, uint8 kind, uint128 amountIn, uint128 minOut, uint128 reconcileOut, uint64 submittedAt, uint64 deadline, uint256 inSnap, uint256 outSnap))',
  'event LadderStopped(uint8 reason, uint256 remainder)',
])
const readAbi = parseAbi([
  'function getAssetPrice(address) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
])

export async function readLoop(client, position, blockNumber) {
  if (!position || same(position, zeroAddress)) return null
  const get = (functionName) => client.readContract({ address: position, abi: looperAbi, functionName, blockNumber })
  const [nav, leverage, health, ladder, stalled, pending, fees] = await Promise.all([
    ...['nav', 'leverage', 'healthFactor', 'ladder', 'stalled', 'pending'].map(get),
    client.readContract({ address: precompile(0), abi: readAbi, functionName: 'balanceOf', args: [position], blockNumber }),
  ])
  return {
    account: position, nav, leverage, health, fees,
    state: stalled ? 'Stopped · ' + stalls[stalled] : pending.kind ? ladders[ladder] + ' · awaiting fill' : ladders[ladder],
    busy: pending.kind !== 0 || (ladder !== 0 && stalled === 0),
  }
}

const less = (n, bps) => (n * (10000n - bps)) / 10000n
function parse(value, decimals) {
  if ((value.split('.')[1]?.length ?? 0) > decimals) throw Error('Use at most ' + decimals + ' decimals')
  const n = parseUnits(value, decimals)
  if (n === 0n) throw Error('Enter a positive amount')
  return n
}

/// Expand typed steps into vault batches. `outputs` holds rehearsed fills by flat operation index.
/// The first pass has none and assumes 0.5% below oracle, the vault's own floor.
export function compile(input, { prices, loop, maxLeverage, outputs = [] }) {
  const steps = stepsSchema.parse(input)
  if (steps.filter((s) => s.kind === 'loop' || s.kind === 'unwind').length > 1)
    throw Error('A batch can contain one PRIME loop action. The loop stays busy until the solver fills it.')
  const groups = []
  const plans = []
  let count = 0
  let funding = null
  const add = (strategyId, gas, ...ops) => {
    let group = groups.at(-1)
    if (group?.strategyId !== strategyId || group.gas + gas > GAS_LIMIT) groups.push((group = { strategyId, gas: 1000000, ops: [] }))
    group.gas += gas
    const first = count
    group.ops.push(...ops.map((o) => ({ ...o, ...(o.amount !== undefined ? { amount: o.amount.toString() } : {}) })))
    count += ops.length
    return first
  }
  const fill = (index, margin, value, from, to) =>
    less(outputs[index] ?? less((value * prices[from.key] * 10n ** BigInt(to.decimals)) /
      (prices[to.key] * 10n ** BigInt(from.decimals)), 50n), margin)
  for (const step of steps) {
    if (step.kind === 'swap' || step.kind === 'loop') {
      const from = tokens[step.from]
      const to = tokens[step.to ?? 'PRIME']
      let value = parse(step.amount, from.decimals)
      if (step.kind === 'swap' && from === to) throw Error('Choose a different output')
      const item = { step, input: value, op: null }
      if (from !== to) {
        item.op = add(0, 2000000, { action: 'Swap', asset: from.address, other: to.address, amount: value })
        if (step.kind === 'loop') value = fill(item.op, SWAP_MARGIN, value, from, to)
      }
      if (step.kind === 'loop') {
        if (loop?.busy) throw Error('The PRIME loop is still filling. Try again when it is idle.')
        item.looped = value
        item.loop = true
        if (loop) {
          if (step.leverage) throw Error('An open loop keeps its original leverage')
          add(1, 8000000, { action: 'LooperDeposit', amount: value })
          if (loop.fees < FEE_BUDGET / 2n) funding = { to: loop.account, amount: FEE_BUDGET }
        } else {
          const leverage = parseUnits(step.leverage ?? '2', 18)
          if (leverage <= 10n ** 18n || leverage > maxLeverage)
            throw Error('Leverage must be above 1x and at most ' + formatUnits(maxLeverage, 18) + 'x')
          add(1, 8000000, { action: 'LooperOpen', amount: value, leverage: leverage.toString(), feeBudget: FEE_BUDGET.toString() })
          funding = { to: null, amount: FEE_BUDGET }
        }
      }
      plans.push(item)
    } else if (step.kind === 'unwind') {
      if (!loop || loop.nav === 0n) throw Error('There is no open PRIME loop')
      if (loop.busy) throw Error('The PRIME loop is still filling. Try again when it is idle.')
      const value = (loop.nav * BigInt(step.percent)) / 100n
      if (step.percent < 100 && value === 0n) throw Error('That share of the loop is too small')
      add(1, 8000000, step.percent === 100 ? { action: 'LooperClose' } : { action: 'LooperWithdraw', amount: value })
      if (loop.fees < FEE_BUDGET / 2n) funding = { to: loop.account, amount: FEE_BUDGET }
      plans.push({ step, input: value, op: null, loop: true })
    } else {
      const token = tokens[step.asset]
      const pool = pools[step.asset]
      const share = { key: pool.share, decimals: 18 }
      const supply = step.kind === 'supply'
      const exit = tokens[step.to]
      if (!supply && step.to !== 'HOLLAR' && step.to !== step.asset) throw Error('Choose ' + step.asset + ' or HOLLAR')
      const value = parse(step.amount, supply ? token.decimals : 18)
      // Both lists trade at their third or second operation. Later amounts use that fill.
      const at = count + (supply ? 2 : 1)
      const next = fill(at, LP_MARGIN, value, supply ? token : share, supply ? share : exit)
      add(2, 3000000, ...(supply
        ? [
            { action: 'Fund', asset: token.address, amount: value },
            { action: 'Supply', asset: token.address, amount: value },
            { action: 'AddLiquidity', asset: pool.wrapped, other: pool.share, amount: value },
            { action: 'Supply', asset: pool.share, amount: next },
          ]
        : [
            { action: 'Withdraw', asset: pool.share, amount: value },
            // The HOLLAR leg leaves the pool directly. The stable leg is a market receipt to redeem first.
            { action: 'RemoveLiquidity', asset: pool.share, other: exit === token ? pool.wrapped : exit.address, amount: value },
            ...(exit === token ? [{ action: 'Withdraw', asset: token.address, amount: next }] : []),
            { action: 'Defund', asset: exit.address, amount: next },
          ]))
      plans.push({ step, input: value, op: at, output: next })
    }
  }
  return { groups, plans, funding, count }
}

export function batches(api, client, { vault }) {
  let active = false
  async function context(blockNumber) {
    const get = (functionName, ...args) => client.readContract({ address: vault, abi, functionName, args, blockNumber })
    const keys = [...Object.values(tokens).map((t) => t.key), ...Object.values(pools).map((p) => p.share)]
    const [manager, paused, strategy, marks] = await Promise.all([
      get('hasRole', role('MANAGER'), alice),
      get('paused'),
      get('getStrategy', 1n),
      Promise.all(keys.map((key) => client.readContract({ address: oracle, abi: readAbi,
        functionName: 'getAssetPrice', args: [key], blockNumber }))),
    ])
    if (!manager) throw Error('Alice no longer holds the manager role')
    if (paused & 4) throw Error('Management batches are paused')
    if (marks.some((p) => p === 0n)) throw Error('Missing oracle price')
    return {
      prices: Object.fromEntries(keys.map((k, i) => [k, marks[i]])),
      loop: await readLoop(client, strategy.account, blockNumber),
      maxLeverage: strategy.config.looper.leverage,
    }
  }
  async function rehearse(at, { groups, funding, count }) {
    const id = async (address) => (await at.call.evmAccountsApi.accountId(address)).toHex()
    const calls = []
    if (funding) calls.push(api.tx.currencies.transfer(await id(funding.to ?? vault), 0, funding.amount))
    for (const g of groups) {
      const data = encodeFunctionData({ abi, functionName: 'execute', args: [BigInt(g.strategyId), g.ops.map(encodeOp)] })
      calls.push(api.tx.dispatcher.dispatchEvmCall(
        api.tx.evm.call(alice, vault, data, 0, g.gas, GAS_PRICE, null, null, [], [])))
    }
    const tx = api.tx.utility.batchAll(calls)
    const result = await at.call.dryRunApi.dryRunCall({ system: { Signed: signer } }, tx, 4)
    if (!result.isOk) throw Error('The runtime could not simulate this batch')
    const { executionResult, emittedEvents } = result.asOk
    const logs = emittedEvents
      .filter((e) => e.section === 'evm' && e.method === 'Log')
      .map((e) => e.data.toJSON())
      .map((e) => e[0] ?? e.log ?? e)
    const ops = parseEventLogs({ abi, eventName: 'OpExecuted', logs: logs.filter((l) => same(l.address, vault)) })
    if (!executionResult.isOk) throw Error('Simulation reverted')
    if (emittedEvents.some((e) => /Failed|Interrupted|Overweight|Unavailable/.test(e.method)) || ops.length !== count)
      throw Error('The simulation did not complete every operation')
    const stopped = parseEventLogs({ abi: looperAbi, eventName: 'LadderStopped', logs })
    if (stopped.length) throw Error('The PRIME loop would stop immediately: ' + stalls[stopped[0].args.reason])
    return { tx, ops: ops.map((e) => e.args), borrows: emittedEvents.some((e) => e.section === 'intent' && e.method === 'IntentSubmitted') }
  }
  // A revert drops its logs. Rehearse growing prefixes to name the first failing action.
  async function locate(at, steps, ctx, error) {
    for (let n = 1; n <= steps.length; n++) {
      try {
        if (n < steps.length) await rehearse(at, compile(steps.slice(0, n), ctx))
        else throw error
      } catch (e) {
        throw Error('Action ' + n + ' failed. ' + (e.message === 'Simulation reverted'
          ? 'Check its amount against the available balance. Each trade must also fill within 0.5% of the oracle price.'
          : e.message))
      }
    }
  }
  async function build(input) {
    const steps = stepsSchema.parse(input)
    const hash = await api.rpc.chain.getBlockHash()
    const at = await api.at(hash)
    const block = (await at.query.system.number()).toNumber()
    const ctx = await context(BigInt(block))
    const draft = await rehearse(at, compile(steps, ctx)).catch((error) => locate(at, steps, ctx, error))
    const final = compile(steps, { ...ctx, outputs: draft.ops.map((o) => o.amountOut) })
    // Rehearse the exact exported bytes, including the amounts tightened by the first pass.
    const { tx, ops, borrows } = await rehearse(at, final)
    const { weight } = await tx.paymentInfo(signer)
    const limit = api.consts.system.blockWeights.perClass.normal.maxExtrinsic.unwrap()
    if (weight.refTime.toBigInt() > limit.refTime.toBigInt() || weight.proofSize.toBigInt() > limit.proofSize.toBigInt())
      throw Error('This batch is too large for one transaction. Split it.')
    const mark = (n, t) => Number(formatUnits(n * ctx.prices[t.key], t.decimals + 8))
    return {
      block,
      signer,
      vault,
      call: tx.method.toHex(),
      hash: tx.method.hash.toHex(),
      funding: final.funding ? formatUnits(final.funding.amount, 12) : null,
      operations: final.groups.map((g) => ({ strategyId: g.strategyId, actions: g.ops.map((o) => o.action) })),
      steps: final.plans.map(({ step, input: value, op, output, looped, loop }) => {
        const pool = pools[step.asset]
        const share = pool && { key: pool.share, decimals: 18 }
        const [from, to] = step.kind === 'supply' ? [tokens[step.asset], share]
          : step.kind === 'withdraw' ? [share, tokens[step.to]]
          : [tokens[step.from ?? 'PRIME'], tokens[step.to ?? 'PRIME']]
        const got = op === null ? null : ops[op].amountOut
        return {
          kind: step.kind,
          received: got === null ? null : formatUnits(got, to.decimals),
          credited: output === undefined ? null : formatUnits(output, to.decimals),
          looped: looped === undefined ? null : formatUnits(looped, 6),
          requested: step.kind === 'unwind' ? formatUnits(value, 6) : null,
          cost: got === null ? null : mark(value, from) - mark(got, to),
          pending: loop ? borrows : false,
        }
      }),
    }
  }
  // Public endpoint, so never let callers pile dry runs onto the shared node.
  return async (input) => {
    if (active) throw Error('Another simulation is running. Try again in a moment.')
    active = true
    try {
      return await build(input)
    } catch (error) {
      throw error instanceof z.ZodError ? Error(error.issues[0].message) : error
    } finally {
      active = false
    }
  }
}
