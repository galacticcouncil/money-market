import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { decodeFunctionData } from 'viem'
import { run } from '../bot.mjs'
import { examples } from '../examples.mjs'
import { abi, commitment, delegation, json, recipes } from '../policy.mjs'

const address = (n) => '0x' + String(n).repeat(40)
const [vault, manager, operator] = [1, 2, 3].map(address)
const W = 10n ** 18n

function fixture(t, type = 'pauser') {
  const dir = mkdtempSync(join(tmpdir(), 'hodlar-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
  const { risk, mandate } = examples({ vault, manager, operator, block: 1 })
  risk.maxDebt = '0'
  risk.prices = []
  const env = { STATE_DIR: dir, RISK_FILE: join(dir, 'risk.json'), MANDATE_FILE: join(dir, 'mandate.json') }
  const file = join(dir, type + '.json')
  const stored = () => JSON.parse(readFileSync(file, 'utf8'))
  const save = (state) => writeFileSync(file, json(state))
  const chain = {
    height: 6,
    final: 5,
    time: 1000,
    fork: Infinity,
    paused: 0,
    debt: 0n,
    ranges: [],
    heads: [],
    logs: new Map(),
    sent: [],
    calls: [],
  }
  const hash = (n) => (n >= chain.fork ? 'new-' : 'old-') + n
  const client = {
    getChainId: async () => risk.chainId,
    getBlock: async ({ blockTag, blockNumber }) => {
      if (blockTag) chain.heads.push(blockTag)
      const n = blockTag === 'finalized' ? chain.final : Number(blockNumber ?? chain.height)
      const parentHash = n === chain.disconnected ? 'orphan' : hash(n - 1)
      return { number: BigInt(n), hash: hash(n), parentHash, timestamp: BigInt(chain.time) }
    },
    getLogs: async ({ fromBlock, toBlock }) => {
      chain.ranges.push([Number(fromBlock), Number(toBlock)])
      return chain.logs.get(Number(fromBlock)) ?? []
    },
    call: async (tx) => chain.calls.push(tx),
    readContract: async ({ functionName, args }) => {
      if (functionName === 'hasRole') return args[1] === manager
      if (functionName === 'mandate') return commitment(mandate)
      if (functionName === 'operatorScope')
        return {
          manager,
          strategyIds: [0n],
          opMask: delegation(mandate).mask,
          recipes: recipes(mandate).digest,
        }
      const values = {
        venues: { hollar: address(4), bil: address(5), bilReceipt: address(6), synthetic: address(7) },
        stables: [],
        strategies: [0n],
        obligations: 0n,
        queuedObligations: 0n,
        fixedAPRBps: 0n,
        hodlarPrice: W,
        paused: chain.paused,
        sequence: 10n,
        depositCap: 500n * W,
        getFacilitatorBucket: [100n * W, chain.debt],
        getStrategy: { kind: 0, account: vault },
        balanceOf: 0n,
        maxWithdraw: 10n * W,
        convertToAssets: 0n,
        getRedemptionRequest: [vault, W, 0n, 0n, true],
      }
      assert.ok(functionName in values, functionName)
      return values[functionName]
    },
  }
  const send = async (data) => {
    const tx = decodeFunctionData({ abi, data })
    chain.sent.push(tx)
    if (tx.functionName === 'pause') {
      chain.paused |= tx.args[0]
    }
    return '0x1234'
  }
  const poll = (finalized = false) => {
    writeFileSync(env.RISK_FILE, json(risk))
    writeFileSync(env.MANDATE_FILE, json(mandate))
    return run(type, env, {
      now: () => chain.time,
      client,
      once: true,
      finalized,
      send: finalized ? null : send,
    })
  }
  return { chain, poll, stored, save, risk, mandate }
}

test('a tip reorg restores finalized state and reads only the replacement blocks', async (t) => {
  const { chain, poll, stored, save } = fixture(t)
  await poll()
  const state = stored()
  assert.equal(state.checkpoint.cursor, 5)
  assert.deepEqual(chain.heads, ['finalized', 'latest'])
  const point = state.checkpoint
  point.queue = ['12']
  point.executions = { swap: 800 }
  point.activity = [{ block: 5 }]
  state.proposal = { id: 'orphan' }
  state.executions = { orphan: 1000 }
  state.queue = ['99']
  state.history = []
  state.activity = []
  save(state)
  chain.fork = 6
  chain.ranges = []
  const result = await poll()
  assert.deepEqual(chain.ranges, [[6, 6]])
  assert.deepEqual(result.checkpoint, point)
  for (const key of ['queue', 'executions', 'activity'])
    assert.deepEqual(result[key], point[key])
  assert.deepEqual(result.history.slice(0, -1), point.history)
  assert.equal(result.snapshot.hash, 'new-6')
  assert.equal(result.proposal, null)
  assert.deepEqual(chain.sent, [])
})

test('a reorg during a scan drops the orphaned decision and resumes above the checkpoint', async (t) => {
  const { chain, poll, stored } = fixture(t, 'manager')
  assert.ok((await poll()).proposal)
  chain.disconnected = 8
  chain.height = 9
  await assert.rejects(poll(), /Reorg during scan/)
  const state = stored()
  assert.equal(state.snapshot, null)
  assert.equal(state.proposal, null)
  for (const [key, value] of Object.entries(state.checkpoint)) assert.deepEqual(state[key], value)
  chain.disconnected = null
  chain.fork = 6
  chain.ranges = []
  assert.equal((await poll()).snapshot.hash, 'new-9')
  assert.deepEqual(chain.ranges, [[6, 6], [7, 7], [8, 8], [9, 9]])
})

test('fresh and legacy state bootstrap once and promote finalized history without rereading logs', async (t) => {
  const { chain, poll, stored, save } = fixture(t)
  chain.final = 2003
  chain.height = 2005
  await poll()
  const ranges = [
    [1, 1000],
    [1001, 2000],
    [2001, 2002],
    [2003, 2003],
    [2004, 2004],
    [2005, 2005],
  ]
  assert.deepEqual(chain.ranges, ranges)
  const old = stored()
  delete old.checkpoint
  delete old.tail
  save(old)
  chain.ranges = []
  assert.equal((await poll()).checkpoint.cursor, 2003)
  assert.deepEqual(chain.ranges, ranges)
  chain.ranges = []
  chain.final++
  chain.height++
  const result = await poll()
  assert.equal(result.checkpoint.cursor, 2004)
  assert.deepEqual(
    result.checkpoint.history.map((h) => h.block),
    [2003, 2004]
  )
  assert.deepEqual(chain.ranges, [[2006, 2006]])
})

test('finalized mode reads one head per pass and checkpoints every completed block', async (t) => {
  const { chain, poll } = fixture(t)
  await poll(true)
  chain.final += 2
  const state = await poll(true)
  assert.deepEqual(chain.heads, ['finalized', 'finalized'])
  assert.equal(state.cursor, chain.final)
  assert.equal(state.checkpoint.cursor, state.cursor)
  assert.equal(state.checkpoint.hash, state.hash)
  assert.deepEqual(state.checkpoint.history, state.history)
  assert.deepEqual(state.tail, [])
})
