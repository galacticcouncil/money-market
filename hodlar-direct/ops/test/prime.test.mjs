import test from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, zeroAddress, zeroHash } from 'viem'
import { alice, directReview, prime, primePermission, primePlan, verifyFill } from '../lark/prime.mjs'
import { insights } from '../lark/insights.mjs'
import { abi, commitment, delegation, opsHash, riskSchema } from '../policy.mjs'
import { permits } from '../observe.mjs'
import { examples } from '../examples.mjs'
import { stables } from '../hydration.mjs'

const config = {
  vault: '0x' + '1'.repeat(40),
  operator: '0x' + '2'.repeat(40),
  sequence: 32,
}
const snapshot = {
  block: 28949,
  hash: 'test',
  sequence: '32',
  time: Math.floor(Date.now() / 1000),
  paused: 0,
  positions: [{ id: 1, account: zeroAddress, value: '0' }],
  queued: '100',
  metrics: {
    ['idle:' + stables[0]]: '2000000000',
    ['idle:' + prime]: '0',
    debt: '0',
    room: '10000',
    idleHollar: '0',
  },
}

test('one-use Alice mandate buys only spot PRIME, binds the post-adoption sequence and clears itself', () => {
  const draft = primePlan(config, snapshot)
  const [start, trade, end] = draft.calls.map((data) => decodeFunctionData({ abi, data }))
  assert.deepEqual(delegation(draft.document), { ids: [], mask: 0n })
  assert.equal(draft.document.manager, alice)
  assert.equal(start.functionName, 'setMandate')
  assert.equal(start.args[0], commitment(draft.document))
  assert.equal(trade.functionName, 'executePlan')
  const [strategy, ops, seq, deadline, digest] = trade.args
  assert.equal(strategy, 0n)
  assert.equal(digest, start.args[0])
  assert.equal(seq, 33n)
  assert.equal(deadline, BigInt(snapshot.time + 900))
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 6)
  assert.equal(ops[0].asset.toLowerCase(), stables[0])
  assert.equal(ops[0].other.toLowerCase(), prime)
  assert.equal(ops[0].amount, 1000000000n)
  assert.equal(ops[0].leverage, 0n)
  assert.equal(ops[0].feeBudget, 0n)
  assert.equal(end.functionName, 'setMandate')
  assert.equal(end.args[0], zeroHash)
})

test('an earlier purchase, different sequence, active loop, pause or insufficient coverage blocks the order', async () => {
  for (const change of [
    { sequence: '35' },
    { paused: 1 },
    { positions: [] },
    { positions: [{ id: 1, account: alice, value: '0' }] },
  ]) {
    assert.equal(primePlan(config, { ...snapshot, ...change }), null)
  }
  for (const change of [
    { debt: '1' },
    { room: '99' },
    { ['idle:' + stables[0]]: '999999999' },
    { ['idle:' + prime]: '1' },
    { ['idle:' + prime]: undefined },
  ]) {
    assert.equal(primePlan(config, { ...snapshot, metrics: { ...snapshot.metrics, ...change } }), null)
  }
  const inactive = directReview(null, { readContract: async () => false }, config)
  assert.equal((await inactive(snapshot, true)).order, null)
})

test('only the exact Alice operation hash passes the Lark observer exception', () => {
  const { risk } = examples({ ...config, block: 1, manager: '0x' + '3'.repeat(40) })
  assert.equal(permits(risk, alice, 0, ['Swap'], primePermission.opsHash), false)
  risk.permissions.push(primePermission)
  const checked = riskSchema.parse(risk)
  const { document } = primePlan(config, snapshot)
  assert.ok(permits(checked, alice, 0, ['Swap'], opsHash(document.rules[0])))
  document.rules[0].ops[0].amount = '1000000001'
  assert.equal(permits(checked, alice, 0, ['Swap'], opsHash(document.rules[0])), false)
  assert.equal(permits(checked, alice, 0, ['Swap']), false)
  assert.equal(permits(checked, alice, 1, ['LooperOpen'], primePermission.opsHash), false)
})

test('require exact vault event order, output, caller and oracle floor rounded up', () => {
  const draft = primePlan(config, snapshot)
  const log = (eventName, args) => {
    const fields = abi.find((e) => e.name === eventName).inputs.filter((i) => !i.indexed)
    return {
      topics: encodeEventTopics({ abi, eventName, args }),
      data: encodeAbiParameters(
        fields,
        fields.map((f) => args[f.name])
      ),
    }
  }
  const events = (amountOut, caller = alice) => [
    log('MandateSet', { manager: alice, hash: draft.policy }),
    log('OpExecuted', {
      id: 0n,
      action: 6,
      assetIn: stables[0],
      amountIn: 1000000000n,
      assetOut: prime,
      amountOut,
    }),
    log('BatchExecuted', { strategyId: 0n, caller, opsHash: primePermission.opsHash }),
    log('MandateSet', { manager: alice, hash: zeroHash }),
  ]
  const verify = (logs) => verifyFill(logs, draft, 99986186n, 107617357n, 50)
  assert.equal(verify(events(927140551n)).floor, '924.444327')
  assert.equal(verify(events(924444326n)), null)
  assert.equal(verify(events(927140551n, config.operator)), null)
  assert.equal(verify(events(927140551n).slice(0, 3)), null)
  assert.equal(verifyFill(events(927140551n), draft, 1n, 1n, 51), null)
})

test('a later risk flag or stale pauser suppresses a previously simulated direct call', async () => {
  const manager = { snapshot, flags: [] }
  const analysis = insights({}, {}, {}, async () => ({
    active: true,
    pending: true,
    order: { call: '0x1234' },
  }))
  await analysis.update(manager, manager)
  assert.equal((await analysis.read(manager, manager)).direct.order.call, '0x1234')
  assert.equal((await analysis.read(manager, { ...manager, flags: ['risk'] })).direct.order, null)
  const old = { ...manager, snapshot: { ...snapshot, time: snapshot.time - 120 } }
  assert.equal((await analysis.read(manager, old)).direct.order, null)
})
