import test from 'node:test'
import assert from 'node:assert/strict'
import { adviser, allocation, flowValue, insights, performance } from '../lark/insights.mjs'
import { stables } from '../hydration.mjs'
import { choose } from '../policy.mjs'

const W = 10n ** 18n
const year = 365 * 86400
const open = { block: 1, nav: 1000n * W, time: 1000 }
const close = { nav: 2110n * W, time: open.time + year, apr: 1200n }
const snapshot = {
  time: 2000, queued: 100n * W, paused: 0, apr: '1200', sequence: 10n, isManager: false,
  positions: [{ id: 2, kind: 'Account' }],
  metrics: {
    room: 10000n * W, idleHollar: 0n, debt: 0n,
    ['idle:' + stables[0]]: 1055000000n, ['idle:' + stables[1]]: 3344000000n,
  },
}

test('removes cash flows and weights contributed capital by time before annualizing', () => {
  const deposit = { time: open.time + year / 2, amount: 1000n * W }
  const r = performance(open, close, [deposit])
  assert.equal(r.gain, 110n * W)
  assert.ok(Math.abs(r.pool - 110 / 1500) < 1e-12)
  assert.equal(r.holder, Math.expm1(0.12))
  assert.equal(r.margin, r.pool - r.holder)
  const flat = performance(open, { ...close, nav: 1900n * W }, [
    deposit, { time: close.time, amount: -100n * W },
  ])
  assert.equal(flat.pool, 0)
  assert.equal(flat.gain, 0n)
  assert.ok(flat.margin < 0)
})

test('short history is unavailable, signed losses and sub-year gains are compounded', () => {
  assert.equal(performance(open, { ...close, time: open.time + 3599 }, []), null)
  assert.equal(performance({ ...open, nav: 0n }, close, []), null)
  const half = { ...close, time: open.time + year / 2, nav: 1100n * W }
  assert.ok(Math.abs(performance(open, half, []).pool - 0.21) < 1e-12)
  assert.ok(Math.abs(performance(open, { ...half, nav: 900n * W }, []).pool + 0.19) < 1e-12)
  assert.throws(() => performance(open, close, [{ time: close.time + 1, amount: W }]))
})

test('marks deposits at inclusion, removes both sources of claim payouts and ignores internal events', async () => {
  const event = (eventName, args) => flowValue({ eventName, args }, (_, n) => n * 2n)
  assert.equal(await event('Deposited', { amount: 12n, value: 30n }), 24n)
  assert.equal(await event('Claimed', { paidFromIdle: 5n, minted: 10n }), -15n)
  assert.equal(await event('ProfitWithdrawn', { amount: 3n }), -6n)
  for (const name of ['WithdrawalRequested', 'Minted', 'BatchExecuted', 'DebtBurned', 'HollarDeposited'])
    assert.equal(await event(name, {}), 0n)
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

test('independent history outages do not authorize proposals or mask risk flags', async () => {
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
