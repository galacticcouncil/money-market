import test from 'node:test'
import assert from 'node:assert/strict'
import { adviser, allocation, insights } from '../lark/insights.mjs'
import { annualise, combine } from '../lark/yields.mjs'
import { stables } from '../hydration.mjs'
import { choose } from '../policy.mjs'

const W = 10n ** 18n
const year = 365 * 86400
const snapshot = {
  time: 2000, queued: 100n * W, paused: 0, apr: '1200', sequence: 10n, isManager: false,
  positions: [{ id: 2, kind: 'Account' }],
  metrics: {
    room: 10000n * W, idleHollar: 0n, debt: 0n,
    ['idle:' + stables[0]]: 1055000000n, ['idle:' + stables[1]]: 3344000000n,
  },
}

test('current APY weights strategy rates by value and effective APY adds realised results', () => {
  const rows = [
    { name: 'BIL', value: 600, apy: 0.18 },
    { name: 'Loop', value: 100, apy: 0.15 },
    { name: 'Idle', value: 300, apy: 0 },
  ]
  const r = combine(rows, 1000n * W, -5)
  assert.ok(Math.abs(r.current - 0.123) < 1e-12)
  assert.ok(Math.abs(r.effective - 0.118) < 1e-12)
  assert.ok(Math.abs(combine(rows, 1000n * W, 2).effective - 0.125) < 1e-12)
  assert.equal(combine([{ name: 'Unknown', value: 10, apy: null }], 10n * W, 0).current, 0)
  assert.equal(combine(rows, 0n, 0), null)
})

test('trailing growth compounds to a year and refuses empty windows', () => {
  assert.ok(Math.abs(annualise(1.01, year / 2) - 0.0201) < 1e-12)
  assert.ok(annualise(0.99, year) < 0)
  assert.equal(annualise(1.01, 0), null)
  assert.equal(annualise(0, year), null)
})

test('advisory suggestions use exact idle inputs and contain no executable plan or authority', async () => {
  let count = 0
  const sent = []
  const recommend = adviser({}, (rules, input, env) => {
    count++
    sent.push([rules, input])
    return choose(rules, input, env)
  })
  const a = await recommend(snapshot)
  assert.deepEqual(a.balances, [
    { symbol: 'USDC', amount: '1055', target: 'HUSDC' },
    { symbol: 'USDT', amount: '3344', target: 'HUSDT' },
  ])
  for (const key of ['data', 'ops', 'authorized', 'rule', 'transaction']) assert.equal(a[key], undefined)
  assert.deepEqual(await recommend({ ...snapshot, time: snapshot.time + 6 }), a)
  assert.equal(count, 1)
  const next = await recommend({ ...snapshot, metrics: { ...snapshot.metrics, ['idle:' + stables[1]]: 0n } })
  assert.deepEqual(next.balances, a.balances.slice(0, 1))
  assert.equal(count, 1)
  await recommend({ ...snapshot, time: snapshot.time + 1800, queued: 55n * W, apr: 999 })
  assert.equal(count, 2)
  assert.deepEqual(sent[0], sent[1])
  assert.deepEqual(Object.keys(sent[0][0][0]), ['id', 'rationale'])
  assert.deepEqual(Object.keys(sent[0][1].metrics), ['objective'])
  assert.doesNotMatch(JSON.stringify(sent), /1055|3344|1200|999|0x/)
  for (const change of [{ debt: 1n }, { room: 1n },
    { ['idle:' + stables[0]]: 0n, ['idle:' + stables[1]]: 0n }])
    assert.equal(allocation({ ...snapshot, metrics: { ...snapshot.metrics, ...change } }), null)
  assert.equal(allocation({ ...snapshot, paused: 4 }), null)
  assert.equal(allocation({ ...snapshot, positions: [] }), null)
})

test('abstentions stay empty and model errors leave only a labeled local suggestion', async () => {
  assert.equal(await adviser({}, async () => null)(snapshot), null)
  const fallback = await adviser({}, async () => { throw Error('provider failed') })(snapshot)
  assert.match(fallback.source, /Local allocation rule/)
  assert.deepEqual(fallback.balances, allocation(snapshot).balances)
})

test('yield estimate outages do not authorize proposals or mask risk flags', async () => {
  const analysis = insights({ request: async () => { throw Error('history unavailable') } }, {}, {})
  const m = { flags: [], snapshot: { ...snapshot, hash: 'test', time: Math.floor(Date.now() / 1000) } }
  await analysis.update(m, m)
  const view = await analysis.read(m, m)
  assert.equal(view.stats, null)
  assert.equal(view.advice.id, 'supply-htokens')
  assert.equal((await analysis.read(m, { ...m, flags: ['risk'] })).advice, null)
  assert.equal((await analysis.read({ ...m, proposal: {} }, m)).advice, null)
  assert.equal((await analysis.read(m, { ...m, snapshot })).advice, null)
  assert.equal(await analysis.read({ ...m, error: 'stale' }, m), null)
})
