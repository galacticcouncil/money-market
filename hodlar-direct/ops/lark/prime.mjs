// One board request on the shared Lark 0 deployment. This module has no signer.
import { encodeFunctionData, formatUnits, parseAbi, parseEventLogs, zeroAddress, zeroHash } from 'viem'
import { feeds, oracle, stables } from '../hydration.mjs'
import { abi, actions, commitment, controls, mandateSchema, opsHash, plan, role, same } from '../policy.mjs'

export const alice = '0xd43593c715Fdd31c61141ABd04a99FD6822c8558'
export const account = '0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d'
export const prime = feeds.find(([, id]) => id === 43)[0]
const usdc = stables[0]
const amount = 1_000_000_000n
const idle = 'idle:' + usdc
const rule = {
  id: 'buy-prime-spot',
  rationale: 'Buy PRIME once and hold it in the vault. Keep the remaining stablecoins idle.',
  strategyId: 0,
  when: [
    { metric: idle, comparison: 'gte', value: amount.toString() },
    { metric: 'debt', comparison: 'lte', value: '0' },
    { metric: 'idle:' + prime, comparison: 'lte', value: '0' },
  ],
  ops: [{ action: 'Swap', asset: usdc, other: prime, amount: amount.toString() }],
  automatic: false,
  cooldownSeconds: 86400,
}

export const primePermission = { caller: alice, strategyId: 0, actions: ['Swap'], opsHash: opsHash(rule) }
const pricing = parseAbi(['function getAssetPrice(address) view returns (uint256)'])

// Pin this request to a single sequence. A later exit from PRIME must never
// recreate the order. The three calls succeed or fail together.
export function primePlan({ vault, operator, sequence }, s) {
  const m = s.metrics
  const loop = s.positions.find((p) => p.id === 1)
  if (
    s.paused ||
    BigInt(s.sequence) !== BigInt(sequence) ||
    BigInt(m.debt) !== 0n ||
    BigInt(m[idle] ?? 0) < amount ||
    BigInt(m['idle:' + prime] ?? 1) !== 0n ||
    BigInt(m.room) + BigInt(m.idleHollar) < BigInt(s.queued) ||
    !loop ||
    !same(loop.account, zeroAddress) ||
    BigInt(loop.value) !== 0n
  )
    return null
  const document = mandateSchema.parse({
    chainId: 222222,
    vault,
    manager: alice,
    operator,
    title: 'Hold unleveraged PRIME',
    validitySeconds: 900,
    rules: [rule],
  })
  // Alice has no active mandate. The first call commits just this swap.
  const trade = plan(document, rule, { time: s.time, sequence: BigInt(s.sequence) + 1n })
  const clear = encodeFunctionData({ abi, functionName: 'setMandate', args: [zeroHash] })
  return {
    document,
    policy: commitment(document),
    deadline: trade.deadline,
    expected: trade.sequence,
    calls: [controls(document).adopt, trade.data, clear],
  }
}

export function verifyFill(logs, draft, inputPrice, outputPrice, bps) {
  const events = parseEventLogs({ abi, strict: true, logs })
  if (events.map((e) => e.eventName).join() !== 'MandateSet,OpExecuted,BatchExecuted,MandateSet') return null
  const [start, op, batch, end] = events.map((e) => e.args)
  if (
    !same(start.manager, alice) ||
    !same(end.manager, alice) ||
    start.hash !== draft.policy ||
    end.hash !== zeroHash ||
    op.id !== 0n ||
    actions[op.action] !== 'Swap' ||
    !same(op.assetIn, usdc) ||
    !same(op.assetOut, prime) ||
    op.amountIn !== amount ||
    !same(batch.caller, alice) ||
    batch.strategyId !== 0n ||
    batch.opsHash !== primePermission.opsHash
  )
    return null
  if (inputPrice <= 0n || outputPrice <= 0n || bps < 0 || bps > 50) return null
  // Both assets have six decimals. Mirror Trade.run's upward rounding.
  const denominator = 10000n * outputPrice
  const floor = (amount * inputPrice * BigInt(10000 - bps) + denominator - 1n) / denominator
  if (op.amountOut < floor) return null
  return {
    input: formatUnits(amount, 6),
    output: formatUnits(op.amountOut, 6),
    floor: formatUnits(floor, 6),
    bps,
    cost: formatUnits(amount * inputPrice - op.amountOut * outputPrice, 14),
  }
}

// Rehearse the exact unsigned native batch at the observed finalized height.
// The dashboard can export it only after the actual runtime reports success.
export async function quotePrime(api, client, config, s) {
  const draft = primePlan(config, s)
  if (!draft) return null
  const { vault } = config
  const blockNumber = BigInt(s.block)
  const get = (functionName, ...args) =>
    client.readContract({ address: vault, abi, functionName, args, blockNumber })
  const price = async (token, id) => {
    const p = await get('pricing', token)
    if (p.id !== id || !same(p.oracle, oracle) || !same(p.priceAsset, token))
      throw Error('Unexpected price feed')
    return client.readContract({
      address: oracle,
      abi: pricing,
      functionName: 'getAssetPrice',
      args: [token],
      blockNumber,
    })
  }
  const [prior, strategy, p, q, nativeHash] = await Promise.all([
    get('mandate', alice),
    get('getStrategy', 0n),
    price(usdc, 21),
    price(prime, 43),
    api.rpc.chain.getBlockHash(s.block),
  ])
  const pair = strategy.config.swaps.find((r) => same(r.assetIn, usdc) && same(r.assetOut, prime))
  if (prior !== zeroHash || !pair || pair.maxSlippageBps > 50) return null
  const at = await api.at(nativeHash)
  if ((await at.call.evmAccountsApi.accountId(alice)).toHex() !== account) return null
  const tx = api.tx.utility.batchAll(
    draft.calls.map((data, i) =>
      api.tx.dispatcher.dispatchEvmCall(
        api.tx.evm.call(alice, vault, data, 0, i === 1 ? 3000000 : 500000, 3000000, null, null, [], [])
      )
    )
  )
  const result = await at.call.dryRunApi.dryRunCall({ system: { Signed: account } }, tx, 4)
  if (!result.isOk || !result.asOk.executionResult.isOk) return null
  const events = result.asOk.emittedEvents
  if (
    events.some((e) => /Failed|Interrupted|Unavailable|Overweight/.test(e.method)) ||
    events.filter((e) => e.section === 'evm' && e.method === 'Executed').length !== 3
  )
    return null
  const logs = events
    .filter((e) => e.section === 'evm' && e.method === 'Log')
    .map((e) => e.data.toJSON())
    .map((e) => e[0] ?? e.log ?? e)
    .filter((l) => same(l.address, vault))
  const fill = verifyFill(logs, draft, p, q, pair.maxSlippageBps)
  if (!fill || BigInt(s.surplus) < amount * p * BigInt(fill.bps)) return null
  return {
    ...fill,
    signer: account,
    manager: alice,
    vault,
    block: s.block,
    deadline: draft.deadline,
    document: draft.document,
    policy: draft.policy,
    expectedSequence: draft.expected,
    call: tx.method.toHex(),
    hash: tx.method.hash.toHex(),
  }
}

export function directReview(api, client, config) {
  return async (s, clear) => {
    const active = await client.readContract({
      address: config.vault,
      abi,
      functionName: 'hasRole',
      args: [role('MANAGER'), alice],
      blockNumber: BigInt(s.block),
    })
    const pending = active && BigInt(s.sequence) === BigInt(config.sequence)
    const order = clear && pending ? await quotePrime(api, client, config, s) : null
    return {
      manager: alice,
      active,
      pending,
      order,
      held: formatUnits(BigInt(s.metrics['idle:' + prime]), 6),
    }
  }
}
