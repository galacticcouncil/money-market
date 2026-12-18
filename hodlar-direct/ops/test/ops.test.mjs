import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeFunctionData, parseAbi, zeroAddress } from 'viem'
import {
  abi,
  actions,
  choose,
  commitment,
  controls,
  delegation,
  eligible,
  json,
  mandateSchema,
  opsHash,
  recipes,
  plan,
} from '../policy.mjs'
import { assess, batches, observe, permits, seconds } from '../observe.mjs'
import { describe, prepare } from '../board.mjs'
import { preview } from '../preview.mjs'
import { propose, run } from '../bot.mjs'
import { activation, launch } from '../launch.mjs'
import { examples } from '../examples.mjs'
import { admin, receipt, stables, treasury } from '../hydration.mjs'

const addr = (i) => '0x' + i.toString(16).padStart(40, '0')
const vault = addr(1),
  manager = addr(2),
  operator = addr(3)
const { mandate, risk } = examples({ vault, manager, operator, block: 1 })
const W = 10n ** 18n
const snapshot = {
  block: 5,
  sequence: 7n,
  time: Math.floor(Date.now() / 1000),
  mandate: commitment(mandate),
  isManager: true,
  operatorIsManager: false,
  paused: 0,
  scope: { manager: zeroAddress, strategyIds: [], opMask: 0n },
  assets: 10000n * W,
  capacity: 2000n * W,
  nav: 9000n * W,
  surplus: 0n,
  pegs: [],
  metrics: {
    debt: 1000n * W,
    ['idle:' + stables[0]]: 200000000n,
    bilClaimable: 3n * W,
    health: 2n * W,
    backingBps: 10000n,
  },
}
const batch = { caller: manager, strategyId: 0n, actions: ['Swap'], tx: '0x1234' }
const clone = (x) => JSON.parse(json(x))
const rule = mandate.rules[0]

test('finalized dashboard observers reject broadcast configuration before loading credentials', async () => {
  for (const type of ['manager', 'pauser'])
    await assert.rejects(run(type, { BROADCAST: 'yes' }, { finalized: true }), /cannot broadcast/)
})

test('SCALE timestamps normalize without changing second-based RPCs', () => {
  assert.equal(seconds(1797464550000n), 1797464550)
  assert.equal(seconds(1797464550n), 1797464550)
})

test('offline preview uses a separate domain and a reviewable manual plan', () => {
  const { manager: state } = preview()
  assert.equal(state.domain.chainId, 31337)
  assert.equal(state.proposal.authorized, false)
  const [op] = state.proposal.rule.ops
  assert.equal(describe(op).value, '100 USDC.wh')
  assert.match(describe(op).note, /100000000 atomic units/)
  assert.equal(describe({ ...op, asset: addr(123) }).value, '100000000 atomic units')
  const input = { kind: 'approve', document: state.document, id: state.proposal.id }
  assert.equal(prepare(input, state).decoded.functionName, 'executePlan')
  assert.throws(() => prepare({ ...input, document: { ...state.document, chainId: 222222 } }, state))
})

test('a configured operator can only sign a batch covered by its risk inventory', () => {
  assert.ok(permits(risk, operator, 0, ['BilClaim']))
  assert.ok(!permits(risk, operator, 0, ['BilClaim', 'Swap']))
  assert.ok(!permits(risk, operator, 1, ['BilClaim']))
  assert.ok(!permits(risk, addr(4), 0, ['BilClaim']))
})

test('revocation still works during incident, pause or checkpoint rebuild', () => {
  const state = clone({
    domain: risk,
    manager,
    operator,
    snapshot: { ...snapshot, paused: 4 },
    error: 'stale',
  })
  const input = { kind: 'revoke', document: mandate }
  assert.throws(() => prepare({ ...input, kind: 'adopt' }, state))
  assert.equal(prepare(input, state).decoded.functionName, 'removeOperator')
  assert.equal(prepare(input, { ...state, snapshot: null }).decoded.args[0].toLowerCase(), operator)
  assert.throws(() => prepare({ ...input, document: { ...mandate, operator: addr(10) } }, state))
})

test('commitment covers policy and domain, schema rejects arbitrary call parameters', () => {
  assert.equal(commitment(mandate), commitment({ ...mandate, title: mandate.title }))
  assert.notEqual(commitment(mandate), commitment({ ...mandate, vault: addr(5) }))
  assert.throws(() => mandateSchema.parse({ ...mandate, operator: manager }))
  const bad = clone(mandate)
  bad.rules[0].ops[0].to = operator
  assert.throws(() => mandateSchema.parse(bad))
  assert.throws(() => mandateSchema.parse({ ...mandate, rules: [rule, rule] }))
})

test('ordered eligibility is bound to the manager commitment, actual executions and pauses', () => {
  assert.equal(eligible(mandate, snapshot, {}).length, 2)
  assert.deepEqual(eligible(mandate, snapshot, { '0/invalid': 10, ['0/' + opsHash(rule)]: snapshot.time }), [
    mandate.rules[1],
  ])
  for (const fields of [{ paused: 4 }, { isManager: false }, { mandate: '0x' }]) {
    assert.deepEqual(eligible(mandate, { ...snapshot, ...fields }, {}), [])
  }
})

test('no automatic path without exact grant, mixed scopes require the same recipe digest', () => {
  assert.equal(controls(mandate).delegate, undefined)
  const p = clone(mandate)
  p.rules[0].automatic = true
  const hash = commitment(p)
  assert.equal(plan(p, p.rules[0], { ...snapshot, mandate: hash }).authorized, false)
  const mask = 1n << BigInt(actions.indexOf('BilClaim'))
  const s = {
    ...snapshot,
    mandate: hash,
    scope: { manager, strategyIds: [0n], opMask: mask, recipes: recipes(p).digest },
  }
  assert.equal(plan(p, p.rules[0], s).authorized, true)
  assert.equal(plan(p, p.rules[0], { ...s, operatorIsManager: true }).authorized, false)
  assert.equal(plan(p, p.rules[1], s).authorized, false)
  assert.equal(plan(p, p.rules[0], { ...s, scope: { ...s.scope, opMask: mask + 1n } }).authorized, false)
  assert.deepEqual(decodeFunctionData({ abi, data: controls(p, 7n).delegate }).args.slice(1, 3), [[0n], mask])
  p.rules[1].automatic = true
  p.rules[1].strategyId = 2
  const both = delegation(p)
  assert.deepEqual(both.ids, [0, 2])
  const multi = {
    ...s,
    mandate: commitment(p),
    scope: { manager, strategyIds: [0n, 2n], opMask: both.mask, recipes: recipes(p).digest },
  }
  assert.equal(plan(p, p.rules[1], multi).authorized, true)
  p.rules[1].ops[0].amount = '5000000000'
  assert.equal(plan(p, p.rules[1], multi).authorized, false)
})

test('inference cannot introduce a transaction, adjust amounts or choose an ineligible rule', async () => {
  const mock = (payload) => async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
  })
  const env = { INFERENCE_URL: 'http://localhost', INFERENCE_MODEL: 'test' }
  const answer = { id: rule.id, reason: 'Settled shares' }
  assert.equal((await choose([rule], snapshot, env, mock(answer))).rule, rule)
  assert.equal(await choose([rule], snapshot, env, mock({ ...answer, id: null })), null)
  await assert.rejects(choose([rule], snapshot, env, mock({ ...answer, id: 'unknown' })))
  await assert.rejects(choose([rule], snapshot, env, mock({ ...answer, amount: 500 })))
  await assert.rejects(choose([rule], snapshot, env, async () => ({ ok: false, status: 503 })))
  await assert.rejects(
    choose([rule], snapshot, env, async () => ({
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'length', message: { content: JSON.stringify(answer) } }],
      }),
    })),
    /Incomplete/
  )
  await choose([rule], snapshot, { ...env, INFERENCE_REASONING_EFFORT: 'none' }, async (url, options) => {
    assert.equal(JSON.parse(options.body).reasoning_effort, 'none')
    return mock(answer)()
  })
  await assert.rejects(choose([rule], snapshot, { ...env, INFERENCE_TIMEOUT_MS: '-1' }, mock(answer)))
  assert.equal(
    (await choose([rule], snapshot, { ...env, INFERENCE_TIMEOUT_MS: '120000' }, mock(answer))).rule,
    rule
  )
  assert.equal((await choose([rule], snapshot, {})).source, 'policy order')
})

test('a late selection is simulated again and discarded when its conditions cease to hold', async () => {
  const seen = []
  const simulate = async (p) => seen.push(p.id)
  const prior = await propose(mandate, snapshot, {}, null, {}, simulate)
  const next = { ...snapshot, time: snapshot.time + 6, block: snapshot.block + 1 }
  const env = { INFERENCE_URL: 'unused' }
  const kept = await propose(mandate, next, {}, prior, env, simulate)
  assert.deepEqual(seen, [prior.id, prior.id])
  assert.equal(kept.deadline, prior.deadline)
  const empty = { ...next, metrics: { ...next.metrics, bilClaimable: 0n, debt: 0n } }
  assert.equal(await propose(mandate, empty, {}, prior, env, simulate), null)
  assert.equal(await propose(mandate, { ...next, paused: 4 }, {}, prior, env, simulate), null)
  assert.equal(seen.length, 2)
})

test('board reconstitutes simulated bytes, rejects stale, changed and expired transactions', async () => {
  const calls = []
  const proposal = await propose(mandate, snapshot, {}, null, {}, async (p) => calls.push(p))
  assert.equal(calls[0].from, manager)
  const state = clone({ domain: risk, manager, operator, policy: commitment(mandate), snapshot, proposal })
  const input = { kind: 'approve', document: mandate, id: proposal.id }
  const out = prepare(input, state)
  assert.equal(out.transaction.data, calls[0].data)
  assert.equal(out.decoded.functionName, 'executePlan')
  assert.equal(out.decoded.args[1][0].action, actions.indexOf('BilClaim'))
  assert.equal(out.decoded.args[2], 7n)
  const flags = [{ mask: 1, reason: 'Deposit asset outside peg band' }]
  const flagged = prepare(input, { ...state, flags })
  assert.deepEqual(flagged.flags, flags)
  assert.deepEqual(flagged.transaction, out.transaction)
  assert.throws(() => prepare(input, { ...state, snapshot: { ...state.snapshot, sequence: 8 } }))
  assert.throws(() => prepare(input, state, snapshot.time + 91))
  assert.throws(() => prepare(input, state, proposal.deadline))
  assert.throws(() => prepare({ ...input, id: 'tampered' }, state))
  state.proposal.data = '0x'
  assert.throws(() => prepare(input, state), /mismatch/)
  await assert.rejects(
    propose(mandate, snapshot, {}, null, {}, async () => {
      throw Error('revert')
    })
  )
})

test('batch parser requires the matching op sequence', () => {
  const op = { eventName: 'OpExecuted', args: { id: 0n, action: 6 } }
  const end = { eventName: 'BatchExecuted', args: batch, transactionHash: batch.tx }
  assert.deepEqual(batches([op, end]), [batch])
  assert.throws(() => batches([end]))
  assert.throws(() => batches([op]))
})

test('pause masks isolate peg, debt and management risks', () => {
  const check = (s, activity = []) => assess(risk, { ...snapshot, ...s }, activity).mask
  assert.equal(check({}, [batch]), 0)
  assert.equal(check({ pegs: [{ token: addr(1), price: 97000000n }] }), 1)
  assert.equal(check({ capacity: 3n }), 2)
  assert.equal(check({ metrics: { ...snapshot.metrics, health: W } }), 4)
  assert.equal(check({ metrics: { ...snapshot.metrics, backingBps: 8500n } }), 7)
  assert.equal(check({}, [{ ...batch, caller: operator }]), 4)
  assert.equal(check({}, [{ ...batch, actions: ['Borrow'] }]), 4)
  assert.equal(check({}, [batch, batch]), 4)
})

test('empty checkpoints use the opening assets for loss limits, including accrual in the seed block', () => {
  const empty = [28030, 28031].map((block) => ({ block, assets: '0', surplus: '0', count: 0 }))
  const assets = 311737537746197625435565n
  const seed = { ...snapshot, block: 28032, assets, surplus: assets - 311737540711737382062289n }
  const started = assess(risk, seed, [], empty)
  assert.equal(started.mask, 0)
  const next = { ...seed, block: 28033, surplus: assets - 311737543677277166745391n }
  assert.equal(assess(risk, next, [], clone(started.history)).mask, 0)
  // A real loss on the first funded block must still trip both thresholds.
  const loss = { ...seed, surplus: -assets * 30n / 10000n }
  assert.deepEqual(assess(risk, loss, [], empty).flags.map((f) => f.reason), [
    'Block loss above limit',
    'Window loss above limit',
  ])
  // Later deposits must not dilute the loss measured from the opening balance.
  const initialLoss = { ...seed, surplus: -assets * 8n / 10000n }
  const history = assess(risk, initialLoss, [], empty).history
  const diluted = { ...loss, block: 28033, assets: 10n * assets }
  assert.ok(assess(risk, diluted, [], history).flags.some((f) => f.reason === 'Window loss above limit'))
})

test('window loss and churn survive restarts, paid withdrawals leave surplus unchanged', () => {
  const start = clone(assess(risk, snapshot, []).history)
  const next = { ...snapshot, block: 6, assets: 8000n * W, nav: 7000n * W }
  assert.equal(assess(risk, next, [], start).mask, 0)
  assert.equal(assess(risk, { ...next, surplus: -11n * W }, [], start).mask, 4)
  const history = [...start, { block: 6, assets: 8000n * W, surplus: -24n * W, count: 20 }]
  assert.equal(assess(risk, { ...next, block: 7, surplus: -26n * W }, [], history).mask, 4)
  assert.equal(assess(risk, { ...next, block: 7 }, [batch], history).mask, 4)
  assert.equal(assess(risk, { ...next, block: 107 }, [batch], history).mask, 0)
})

test('observer counts pending and rate-locked BIL once and excludes virtual collateral', async () => {
  const v = { hollar: addr(10), bil: addr(11), bilReceipt: addr(12), synthetic: addr(13) }
  const data = {
    venues: v,
    stables: [],
    strategies: [0n, 1n],
    obligations: 70n * W,
    queuedObligations: 0n,
    fixedAPRBps: 0n,
    hodlarPrice: W,
    paused: 0,
    sequence: 1n,
    depositCap: 1000n * W,
    getFacilitatorBucket: [100n * W, 5n * W],
    maxWithdraw: 7n * W,
    getRedemptionRequest: [vault, 10n * W, 6n * W, 7n * W, true],
    getUserAccountData: [10000000000n, 1000000000n, 0n, 0n, 0n, 3n * W],
  }
  const client = {
    readContract: async ({ address, functionName: f, args, blockNumber }) => {
      assert.equal(blockNumber, 42n)
      if (f === 'balanceOf') return address === v.bilReceipt ? 20n * W : 0n
      if (f === 'getStrategy')
        return args[0] === 0n
          ? { kind: 0, account: vault }
          : { kind: 1, account: addr(9), config: { pool: addr(8), liquid: [] }, virtualAmount: 50n * W }
      if (f === 'convertToAssets') return args[0] * 2n
      assert.ok(f in data, f)
      return data[f]
    },
  }
  const s = await observe(client, risk, { number: 42n, timestamp: 1000n }, ['12'])
  assert.equal(s.bil, 55n * W)
  assert.equal(s.assets, 95n * W)
  assert.equal(s.nav, 90n * W)
  assert.equal(s.surplus, 20n * W)
})

test('seed starts with exact treasury approval and coupled mint, manager is last in activation', () => {
  const c = {
    vault,
    manager,
    token: addr(4),
    guardian: addr(5),
    upgrader: addr(6),
    pauser: addr(7),
    ...JSON.parse(readFileSync(new URL('terms.json', import.meta.url))),
  }
  const calls = launch(c)
  assert.equal(calls[0].from, treasury)
  assert.equal(calls[0].to, receipt)
  const approval = decodeFunctionData({
    abi: parseAbi(['function approve(address spender, uint256 amount) returns (bool)']),
    data: calls[0].data,
  })
  assert.equal(approval.functionName, 'approve')
  assert.deepEqual(approval.args, [vault, BigInt(c.shares)])
  assert.equal(calls[1].from, admin)
  assert.equal(calls[1].to, vault)
  const seed = decodeFunctionData({ abi, data: calls[1].data })
  assert.equal(seed.functionName, 'seedBil')
  assert.equal(seed.args[0].toLowerCase(), treasury)
  assert.deepEqual(seed.args.slice(1), [BigInt(c.shares), BigInt(c.value)])
  assert.equal(
    calls.some((c) => c.functionName === 'unpause'),
    false
  )
  const start = activation(c, [zeroAddress, addr(11)])
  assert.deepEqual(
    start.map((t) => t.functionName),
    ['setClaimer', 'unpause', 'grantRole']
  )
  assert.throws(() => launch({ ...c, value: '0' }))
})
