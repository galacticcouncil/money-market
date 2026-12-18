import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics } from 'viem'
import { prepare } from '../board.mjs'
import { run } from '../bot.mjs'
import { examples } from '../examples.mjs'
import { pauseDecision } from '../observe.mjs'
import { abi, commitment, delegation, json, recipes, riskSchema } from '../policy.mjs'

const address = (n) => '0x' + String(n).repeat(40)
const [vault, manager, operator] = [1, 2, 3].map(address)
const W = 10n ** 18n
const unpause = (which) => ({ eventName: 'Unpaused', args: { which } })
const unpausedLog = (which) => ({
  address: vault,
  topics: encodeEventTopics({ abi, eventName: 'Unpaused', args: { by: manager } }),
  data: encodeAbiParameters([{ type: 'uint8' }], [which]),
})

function fixture(t, type = 'pauser') {
  const dir = mkdtempSync(join(tmpdir(), 'hodlar-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
  const { risk, mandate } = examples({ vault, manager, operator, block: 1 })
  delete risk.blindAttempts
  delete risk.blindSeconds
  risk.maxDebt = '0'
  risk.prices = []
  mandate.rules[0].automatic = true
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
    claimable: 10n * W,
    fail: false,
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
      if (!blockTag && n === chain.changeAt) chain.fork = Math.min(chain.fork, n)
      const parentHash = n === chain.disconnected ? 'orphan' : hash(n - 1)
      return { number: BigInt(n), hash: hash(n), parentHash, timestamp: BigInt(chain.time) }
    },
    getLogs: async ({ fromBlock, toBlock }) => {
      chain.ranges.push([Number(fromBlock), Number(toBlock)])
      return chain.logs.get(Number(fromBlock)) ?? []
    },
    call: async (tx) => chain.calls.push(tx),
    readContract: async ({ functionName, args }) => {
      if (functionName === 'venues' && chain.fail) throw Error('unavailable https://rpc.example/private')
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
        maxWithdraw: chain.claimable,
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
      if (chain.fail) assert.ok(stored().blind.attempts)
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

test('a tip reorg restores finalized state, keeps holds and reads only the replacement blocks', async (t) => {
  const { chain, poll, stored, save } = fixture(t)
  await poll()
  const state = stored()
  assert.equal(state.checkpoint.cursor, 5)
  assert.deepEqual(chain.heads, ['finalized', 'latest'])
  const point = state.checkpoint
  point.queue = ['12']
  point.executions = { swap: 800 }
  point.activity = [{ block: 5 }]
  state.holds = { 'Facilitator debt above policy': 2 }
  state.proposal = { id: 'orphan' }
  state.executions = { orphan: 1000 }
  state.queue = ['99']
  state.history = []
  state.activity = []
  save(state)
  chain.debt = 1n
  chain.fork = 6
  chain.ranges = []
  const result = await poll()
  assert.deepEqual(chain.ranges, [[6, 6]])
  assert.deepEqual(result.checkpoint, point)
  for (const key of ['queue', 'executions', 'activity']) assert.deepEqual(result[key], point[key])
  assert.deepEqual(result.holds, state.holds)
  assert.deepEqual(result.history.slice(0, -1), point.history)
  assert.equal(result.snapshot.hash, 'new-6')
  assert.equal(result.proposal, null)
  assert.deepEqual(chain.sent, [])
})

test('a reorg during a scan drops the orphaned decision and resumes from the newest canonical block', async (t) => {
  const { chain, poll, stored } = fixture(t, 'manager')
  chain.debt = W
  assert.ok((await poll()).proposal)
  chain.disconnected = 8
  chain.height = 9
  await assert.rejects(poll(), /Reorg during scan/)
  const state = stored()
  assert.equal(state.snapshot, null)
  assert.equal(state.proposal, null)
  assert.equal(state.checkpoint.cursor, 5)
  assert.deepEqual(
    state.tail.map((p) => p.cursor),
    [6, 7]
  )
  for (const [key, value] of Object.entries(state.tail.at(-1))) assert.deepEqual(state[key], value)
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
  delete old.holds
  delete old.blind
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

test('holds apply per reason and bit until the flag clears', () => {
  const backing = { mask: 7, reason: 'Backing below floor' }
  const partial = pauseDecision([backing], {}, [unpause(4)])
  assert.deepEqual(partial, { mask: 3, holds: { [backing.reason]: 4 } })
  assert.deepEqual(pauseDecision([backing], partial.holds), partial)
  assert.equal(pauseDecision([backing], partial.holds, [unpause(1), unpause(2)]).mask, 0)
  for (const [reason, mask] of [
    ['Unexpected caller or operation ', 4],
    ['Deposit asset outside peg band ', 1],
  ]) {
    const a = { reason: reason + 'A', mask }
    const b = { reason: reason + 'B', mask }
    const held = pauseDecision([a], {}, [unpause(7)])
    assert.equal(held.mask, 0)
    assert.equal(pauseDecision([a, b], held.holds).mask, mask)
    const cleared = pauseDecision([], held.holds)
    assert.deepEqual(cleared.holds, {})
    assert.equal(pauseDecision([a], cleared.holds).mask, mask)
  }
})

test('the watcher honors an on-chain unpause across restarts and re-arms when the flag clears', async (t) => {
  const { chain, poll } = fixture(t)
  chain.height = chain.final
  chain.debt = W
  await poll()
  assert.equal(chain.paused, 2)
  chain.paused = 0
  chain.logs.set(++chain.height, [unpausedLog(2)])
  chain.final = chain.height
  const state = await poll()
  assert.deepEqual(state.holds, { 'Facilitator debt above policy': 2 })
  chain.height++
  await poll()
  assert.equal(chain.sent.length, 1)
  chain.debt = 0n
  chain.height++
  assert.deepEqual((await poll()).holds, {})
  chain.debt = W
  chain.height++
  await poll()
  assert.equal(chain.sent.length, 2)
  assert.equal(chain.paused & 2, 2)
})

test('an authorized rule under a flag is simulated and exported for the manager only', async (t) => {
  const { chain, poll, mandate } = fixture(t, 'manager')
  chain.debt = W
  const state = await poll()
  assert.equal(state.proposal.authorized, true)
  assert.equal(state.proposal.from, manager)
  assert.equal(chain.calls[0].account, manager)
  assert.equal(state.flags[0].mask, 2)
  assert.deepEqual(chain.sent, [])
  const exported = prepare({ kind: 'approve', document: mandate, id: state.proposal.id }, state, chain.time)
  assert.deepEqual(exported.flags, state.flags)
  assert.equal(exported.transaction.from, manager)
  assert.equal(exported.transaction.data, state.proposal.data)
  chain.paused = 4
  chain.height++
  assert.equal((await poll()).proposal, null)
  chain.paused = 0
  chain.debt = 0n
  chain.height++
  await poll()
  assert.equal(chain.sent.length, 1)
  assert.equal(chain.sent[0].functionName, 'executePlan')
})

test('a single failure or three attempts in under thirty seconds never pause', async (t) => {
  const { chain, poll, stored, risk } = fixture(t)
  assert.equal(riskSchema.parse(risk).blindAttempts, 3)
  assert.equal(riskSchema.parse(risk).blindSeconds, 30)
  await poll()
  chain.height++
  chain.fail = true
  for (const time of [1000, 1010, 1029]) {
    chain.time = time
    await assert.rejects(poll(), /unavailable/)
    assert.equal(stored().cursor, 6)
    assert.deepEqual(chain.sent, [])
  }
  assert.deepEqual(stored().blind, { since: 1000, attempts: 3, error: 'unavailable [rpc]' })
  chain.fail = false
  assert.equal((await poll()).blind, null)
})

test('a persisted streak pauses once after both thresholds and respects an unpause until recovery', async (t) => {
  const { chain, poll, stored } = fixture(t)
  await poll()
  chain.height++
  chain.fail = true
  for (const time of [1000, 1030]) {
    chain.time = time
    await assert.rejects(poll(), /unavailable/)
    assert.equal(chain.sent.length, 0)
  }
  await assert.rejects(poll(), /unavailable/)
  assert.equal(chain.sent.length, 1)
  assert.equal(chain.sent[0].functionName, 'pause')
  assert.deepEqual(chain.sent[0].args, [5])
  assert.equal(stored().blind.pause.hash, '0x1234')
  chain.paused = 0
  chain.time++
  await assert.rejects(poll(), /unavailable/)
  assert.equal(chain.sent.length, 1)
  chain.fail = false
  assert.equal((await poll()).blind, null)
  chain.fail = true
  chain.height++
  await assert.rejects(poll(), /unavailable/)
  assert.equal(stored().blind.attempts, 1)
  assert.equal(chain.sent.length, 1)
})

test('configured failure thresholds only pause the missing bits', async (t) => {
  const { chain, poll, risk } = fixture(t)
  risk.blindAttempts = 2
  risk.blindSeconds = 5
  chain.paused = 1
  chain.fail = true
  await assert.rejects(poll(), /unavailable/)
  chain.time += 5
  chain.height++
  chain.final++
  chain.ranges = []
  await assert.rejects(poll(), /unavailable/)
  assert.deepEqual(chain.ranges, [[5, 5]])
  assert.deepEqual(
    chain.sent.map((tx) => tx.args[0]),
    [4]
  )
})

async function heldAfterUnpause(t) {
  const context = fixture(t)
  const { chain, poll } = context
  chain.height = chain.final
  chain.debt = W
  await poll()
  chain.height++
  await poll()
  chain.paused = 0
  chain.logs.set(++chain.height, [unpausedLog(2)])
  await poll()
  chain.height++
  await poll()
  return context
}

test('a guardian unpause survives a tip reorg above it', async (t) => {
  const { chain, poll, stored } = await heldAfterUnpause(t)
  const holds = stored().holds
  assert.deepEqual(holds, { 'Facilitator debt above policy': 2 })
  chain.fork = 8
  chain.ranges = []
  const state = await poll()
  assert.deepEqual(chain.ranges, [[8, 8]])
  assert.deepEqual(state.holds, holds)
  assert.equal(chain.sent.length, 1)
  assert.equal(chain.paused, 0)
})

test('a guardian unpause survives a reorg that moves it to a later block', async (t) => {
  const { chain, poll, stored } = await heldAfterUnpause(t)
  const holds = stored().holds
  chain.fork = 7
  chain.logs.set(8, chain.logs.get(7))
  chain.logs.delete(7)
  chain.ranges = []
  const state = await poll()
  assert.deepEqual(chain.ranges, [
    [7, 7],
    [8, 8],
  ])
  assert.deepEqual(state.holds, holds)
  assert.equal(chain.sent.length, 1)
  assert.equal(chain.paused, 0)
})

test('a block that changes during observation is retried without replaying saved blocks', async (t) => {
  const { chain, poll, stored } = fixture(t)
  await poll()
  chain.height++
  chain.changeAt = 7
  await assert.rejects(poll(), /Block changed during observation/)
  const state = stored()
  assert.equal(state.cursor, 6)
  assert.equal(state.snapshot.hash, 'old-6')
  assert.deepEqual(
    state.tail.map((p) => p.cursor),
    [6]
  )
  chain.changeAt = null
  chain.ranges = []
  assert.equal((await poll()).snapshot.hash, 'new-7')
  assert.deepEqual(chain.ranges, [[7, 7]])
})

test('a valuation outage leaves bits held after an unpause alone', async (t) => {
  const { chain, poll, stored } = fixture(t)
  chain.height = chain.final
  await poll()
  chain.claimable = 9n * W
  chain.height++
  await poll()
  assert.deepEqual(
    chain.sent.map((tx) => tx.args[0]),
    [4]
  )
  chain.paused = 0
  chain.logs.set(++chain.height, [unpausedLog(4)])
  await poll()
  assert.deepEqual(stored().holds, { 'Window loss above limit': 4 })
  chain.fail = true
  chain.height++
  for (const time of [1000, 1030, 1030]) {
    chain.time = time
    await assert.rejects(poll(), /unavailable/)
  }
  assert.deepEqual(
    chain.sent.map((tx) => tx.args[0]),
    [4, 1]
  )
  assert.equal(chain.paused, 1)
  chain.paused = 0
  chain.time++
  await assert.rejects(poll(), /unavailable/)
  assert.equal(chain.sent.length, 2)
})

test('a streak that needed no pause still respects a later unpause', async (t) => {
  const { chain, poll, stored } = fixture(t)
  await poll()
  chain.paused = 7
  chain.fail = true
  chain.height++
  for (const time of [1000, 1030, 1030]) {
    chain.time = time
    await assert.rejects(poll(), /unavailable/)
  }
  assert.equal(stored().blind.handled, true)
  chain.paused = 0
  chain.time++
  await assert.rejects(poll(), /unavailable/)
  assert.deepEqual(chain.sent, [])
})

test('a checkpoint that left the canonical chain triggers a rebuild instead of a loop', async (t) => {
  const { chain, poll, stored, save } = fixture(t)
  await poll()
  const state = stored()
  state.checkpoint.hash = 'stale-5'
  state.tail = []
  state.hash = 'stale-6'
  save(state)
  chain.height++
  chain.final++
  chain.ranges = []
  const result = await poll()
  assert.equal(result.cursor, chain.height)
  assert.equal(result.checkpoint.cursor, chain.final)
  assert.deepEqual(chain.ranges, [
    [1, 5],
    [6, 6],
    [7, 7],
  ])
})
