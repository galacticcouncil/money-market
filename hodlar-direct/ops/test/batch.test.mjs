import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData } from 'viem'
import { compile, pools, tokens } from '../lark/batch.mjs'
import { abi, encodeOp } from '../policy.mjs'
import { toAtomic, toDecimal } from '../web/batch.js'

const prices = Object.fromEntries([
  ...Object.entries(tokens).map(([k, t]) => [t.key, k === 'PRIME' ? 107000000n : 100000000n]),
  ...Object.values(pools).map((p) => [p.share, 100000000n]),
])
const open = { account: '0x' + '9'.repeat(40), nav: 1_000_000_000n, fees: 0n, busy: false }
const ctx = { prices, loop: null, maxLeverage: 3n * 10n ** 18n }

test('steps expand to ordered vault batches and share a batch within a strategy', () => {
  const { groups, count, funding } = compile([
    { kind: 'swap', from: 'USDC', to: 'PRIME', amount: '100' },
    { kind: 'supply', asset: 'USDC', amount: '100' },
    { kind: 'supply', asset: 'USDT', amount: '50.5' },
  ], ctx)
  assert.deepEqual(groups.map((g) => [g.strategyId, g.ops.map((o) => o.action)]), [
    [0, ['Swap']],
    [2, ['Fund', 'Supply', 'AddLiquidity', 'Supply', 'Fund', 'Supply', 'AddLiquidity', 'Supply']],
  ])
  assert.equal(count, 9)
  assert.equal(funding, null)
  assert.equal(groups[1].ops[4].amount, '50500000')
  for (const g of groups)
    encodeFunctionData({ abi, functionName: 'execute', args: [BigInt(g.strategyId), g.ops.map(encodeOp)] })
})

test('fills that feed a later operation stay below the rehearsed output', () => {
  const outputs = []
  outputs[2] = 99n * 10n ** 18n
  const { groups } = compile([{ kind: 'supply', asset: 'USDC', amount: '100' }], { ...ctx, outputs })
  assert.equal(BigInt(groups[0].ops[3].amount), (outputs[2] * 9997n) / 10000n)
  const exit = compile([{ kind: 'withdraw', asset: 'USDT', to: 'USDT', amount: '10' }], { ...ctx, outputs: [0n, 10_000_000n] })
  assert.deepEqual(exit.groups[0].ops.map((o) => [o.action, o.amount]), [
    ['Withdraw', '10000000000000000000'], ['RemoveLiquidity', '10000000000000000000'],
    ['Withdraw', '9997000'], ['Defund', '9997000'],
  ])
  const hollar = compile([{ kind: 'withdraw', asset: 'USDC', to: 'HOLLAR', amount: '10' }],
    { ...ctx, outputs: [0n, 10n ** 19n] }).groups[0].ops
  assert.deepEqual(hollar.map((o) => o.action), ['Withdraw', 'RemoveLiquidity', 'Defund'])
  assert.equal(hollar[1].other, tokens.HOLLAR.address)
  assert.deepEqual([hollar[2].asset, hollar[2].amount], [tokens.HOLLAR.address, '9997000000000000000'])
})

test('a loop swaps first, funds its fees and reuses an open position', () => {
  const step = { kind: 'loop', from: 'USDT', amount: '107', leverage: '2.5' }
  const first = compile([step], { ...ctx, outputs: [100_000_000n] })
  assert.deepEqual(first.groups.map((g) => g.ops.map((o) => o.action)), [['Swap'], ['LooperOpen']])
  assert.equal(first.groups[1].ops[0].amount, '99900000')
  assert.equal(first.groups[1].ops[0].leverage, '2500000000000000000')
  assert.deepEqual(first.funding, { to: null, amount: 50n * 10n ** 12n })
  const next = compile([{ kind: 'loop', from: 'PRIME', amount: '5' }], { ...ctx, loop: open })
  assert.deepEqual(next.groups[0].ops, [{ action: 'LooperDeposit', amount: '5000000' }])
  assert.equal(next.funding.to, open.account)
  assert.throws(() => compile([{ ...step, leverage: '3.1' }], ctx), /Leverage/)
})

test('unwinding is proportional and closes at 100 percent', () => {
  const run = (percent, loop = open) => compile([{ kind: 'unwind', percent }], { ...ctx, loop }).groups[0].ops
  assert.deepEqual(run(25), [{ action: 'LooperWithdraw', amount: '250000000' }])
  assert.deepEqual(run(100), [{ action: 'LooperClose' }])
  assert.throws(() => run(25, null), /no open PRIME loop/)
  assert.throws(() => run(25, { ...open, busy: true }), /still filling/)
})

test('invalid and conflicting requests are refused', () => {
  const unwind = { kind: 'unwind', percent: 50 }
  assert.throws(() => compile([unwind, unwind], { ...ctx, loop: open }), /one PRIME loop/)
  for (const step of [
    { kind: 'swap', from: 'USDC', to: 'PRIME', amount: '0' },
    { kind: 'swap', from: 'USDC', to: 'PRIME', amount: '1.0000001' },
    { kind: 'swap', from: 'PRIME', to: 'PRIME', amount: '1' },
    { kind: 'supply', asset: 'PRIME', amount: '1' },
    { kind: 'supply', asset: 'USDC', amount: '1', target: '0x' + '1'.repeat(40) },
    { kind: 'withdraw', asset: 'USDC', to: 'USDT', amount: '1' },
    { kind: 'unwind', percent: 0 },
  ])
    assert.throws(() => compile([step], { ...ctx, loop: open }))
  assert.throws(() => compile([], ctx))
})

test('amount entry keeps exact atomic values', () => {
  assert.equal(toAtomic('11,307.5', 6), 11307500000n)
  assert.equal(toAtomic('1.0000001', 6), null)
  assert.equal(toAtomic('-1', 6), null)
  assert.equal(toDecimal(11307500000n, 6), '11307.5')
  assert.equal(toDecimal(100000000n, 6), '100')
  assert.equal(toDecimal(1n, 18), '0.000000000000000001')
})

test('long lists split below the EVM gas limit for one call', () => {
  const steps = Array(8).fill({ kind: 'supply', asset: 'USDC', amount: '1' })
  const { groups, count } = compile(steps, ctx)
  assert.deepEqual(groups.map((g) => g.ops.length), [20, 12])
  assert.ok(groups.every((g) => g.gas <= 2 ** 24))
  assert.equal(count, 32)
})

test('half and max refer to the whole balance and stop at what the batch leaves', async () => {
  const html = { textContent: '', value: '', hidden: false, close() {}, scrollIntoView() {}, replaceChildren() {}, querySelector: () => ({ replaceChildren() {} }), focus() {}, showModal() {} }
  const els = {}
  const $ = (id) => (els[id] ??= { ...html, dataset: {}, style: {} })
  const buttons = [{ dataset: { share: '50' } }, { dataset: { share: '100' } }]
  globalThis.document = { querySelectorAll: (q) => (q === '[data-share]' ? buttons : []) }
  const node = () => ({ ...html, append() {}, setAttribute() {} })
  const c = (await import('../web/batch.js')).composer({ $, text: (id, v) => ($(id).textContent = v), fmt: (n) => String(n), node })
  c.update({ snapshot: { sequence: '1', metrics: { 'idle:0x0000000000000000000000000000000100000017': '66431000000' } } })
  c.open('USDT')
  const half = () => (buttons[0].onclick(), $('amount').value)
  assert.equal(half(), '33215.5')
  $('composerForm').onsubmit({ preventDefault() {} })
  c.open('USDT')
  assert.equal(half(), '33215.5')
  assert.match($('available').textContent, /33215.5 of 66431 unused/)
  buttons[1].onclick()
  assert.equal($('amount').value, '33215.5')
  $('composerForm').onsubmit({ preventDefault() {} })
  c.open('USDT')
  assert.equal(half(), '0')
  delete globalThis.document
})
