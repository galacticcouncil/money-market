import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseEventLogs } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  abi,
  actions,
  choose,
  commitment,
  controls,
  eligible,
  json,
  mandateSchema,
  plan,
  riskSchema,
  role,
  same,
} from './policy.mjs'
import { assess, batches, events, observe, pauseDecision, permits, seconds } from './observe.mjs'

const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const clock = () => Math.floor(Date.now() / 1000)
const diagnostic = (e) =>
  String(e.shortMessage || e.message)
    .split('\n')[0]
    .replace(/https?:\/\/\S+/g, '[rpc]')
    .slice(0, 180)

function checkpoint({ cursor, hash, queue, executions, history, activity }) {
  return { cursor, hash, queue, executions, history, activity }
}

function empty() {
  return {
    cursor: null,
    hash: null,
    executions: {},
    history: [],
    queue: [],
    activity: [],
    holds: {},
    blind: null,
  }
}

function save(file, value) {
  const temp = file + '.' + process.pid
  writeFileSync(temp, json(value), { mode: 0o600 })
  renameSync(temp, file)
}

export async function propose(
  mandate,
  snapshot,
  executions,
  prior,
  env,
  simulate,
  { now = clock, manual = false } = {}
) {
  const rules = eligible(mandate, snapshot, executions)
  const reusable =
    prior &&
    prior.sequence.toString() === snapshot.sequence.toString() &&
    prior.deadline > snapshot.time &&
    prior.policy === commitment(mandate)
  const rule = reusable && rules.find((r) => r.id === prior.rule.id)
  const selection = rule
    ? { rule, reason: prior.reason, source: prior.source }
    : await choose(rules, snapshot, env)
  if (!selection) return null
  const proposed = plan(
    mandate,
    selection.rule,
    rule ? { ...snapshot, time: prior.deadline - mandate.validitySeconds } : snapshot
  )
  if (proposed.deadline <= now()) throw Error('Proposal expired')
  if (manual) proposed.from = mandate.manager
  await simulate(proposed)
  return { ...selection, ...proposed, policy: commitment(mandate) }
}

async function signer(client, url, type, risk, mandate, env, now) {
  if (env.BROADCAST !== 'yes' || (type === 'manager' && env.DISABLE_AUTOMATION)) return null
  const account = privateKeyToAccount(env[type === 'pauser' ? 'PAUSER_KEY' : 'OPERATOR_KEY'])
  const has = (name) =>
    client.readContract({
      address: risk.vault,
      abi,
      functionName: 'hasRole',
      args: [name === 'ADMIN' ? '0x' + '00'.repeat(32) : role(name), account.address],
    })
  if (type === 'manager' && !same(account.address, mandate.operator)) throw Error('Wrong operator key')
  const checkRoles = async () => {
    const [pauser, ...privileged] = await Promise.all(
      ['PAUSER', 'ADMIN', 'UPGRADER', 'GUARDIAN', 'MANAGER'].map(has)
    )
    if (pauser !== (type === 'pauser')) throw Error('Invalid pauser assignment')
    if (privileged.some(Boolean)) throw Error('Privileged bot signer refused')
  }
  await checkRoles()
  const wallet = createWalletClient({
    transport: http(url),
    account,
    chain: {
      id: risk.chainId,
      name: 'Hydration',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [url] } },
    },
  })
  return async (data, observed) => {
    await checkRoles()
    const tx = { account, to: risk.vault, data }
    await client.call(tx)
    const [gas, gasPrice] = await Promise.all([client.estimateGas(tx), client.getGasPrice()])
    if (
      observed &&
      ((await client.getBlock()).hash !== observed.hash ||
        Math.abs(now() - observed.time) > risk.maxAgeSeconds)
    )
      return null
    const hash = await wallet.sendTransaction({
      ...tx,
      gas: (gas * 12n) / 10n,
      type: 'legacy',
      gasPrice,
    })
    console.log(json({ submitted: hash }))
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 90000 })
    const logs = parseEventLogs({ abi, logs: receipt.logs.filter((l) => same(l.address, risk.vault)) })
    const event = type === 'pauser' ? 'Paused' : 'BatchExecuted'
    if (receipt.status !== 'success' || !logs.some((l) => l.eventName === event))
      throw Error('Missing receipt event ' + hash)
    return hash
  }
}

async function pause(client, risk, mask, send) {
  if (!mask) return null
  const paused = await client.readContract({ address: risk.vault, abi, functionName: 'paused' })
  const needed = mask & ~paused
  if (!needed) return null
  const data = encodeFunctionData({ abi, functionName: 'pause', args: [needed] })
  return { mask: needed, data, hash: send ? await send(data) : null }
}

export async function run(type, env = process.env, options = {}) {
  const { finalized = false, once = process.argv.includes('--once'), now = clock } = options
  if (!['manager', 'pauser'].includes(type)) throw Error('Select manager or pauser')
  if (finalized && (env.BROADCAST === 'yes' || options.send))
    throw Error('Finalized dashboard observers cannot broadcast')
  const risk = riskSchema.parse(read(env.RISK_FILE))
  const manager = type === 'manager'
  const mandate = manager && mandateSchema.parse(read(env.MANDATE_FILE))
  if (manager && (!same(mandate.vault, risk.vault) || mandate.chainId !== risk.chainId))
    throw Error('Policy domain mismatch')
  if (!env.RPC_URL && !options.client) throw Error('Set RPC_URL')
  const client =
    options.client ??
    createPublicClient({
      transport: http(env.RPC_URL, { batch: { batchSize: 30 }, timeout: 10000 }),
      cacheTime: 0,
    })
  const getHead = (blockTag) => client.getBlock({ blockTag })
  const dir = resolve(env.STATE_DIR || 'state')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = resolve(dir, type + '.json')
  const domain = { chainId: risk.chainId, vault: risk.vault, startBlock: risk.startBlock }
  let state
  try {
    state = read(file)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    state = { domain, ...empty() }
  }
  if (json(state.domain) !== json(domain)) throw Error('Wrong checkpoint domain')
  if ((await client.getChainId()) !== risk.chainId) throw Error('Wrong chain')
  const send = options.send ?? (await signer(client, env.RPC_URL, type, risk, mandate, env, now))
  let deferred
  const publish = (patch) => {
    state = { ...state, ...patch, updated: now(), broadcast: !!send }
    save(file, state)
  }
  const canonical = async (point) =>
    !!point && (await client.getBlock({ blockNumber: BigInt(point.cursor) })).hash === point.hash
  const rewind = async () => {
    deferred = null
    const tail = [...(state.tail ?? [])]
    while (tail.length && !(await canonical(tail.at(-1)))) tail.pop()
    const point = tail.at(-1) ?? ((await canonical(state.checkpoint)) ? state.checkpoint : null)
    publish({
      ...empty(),
      ...point,
      holds: state.holds ?? {},
      blind: state.blind ?? null,
      checkpoint: point ? state.checkpoint : null,
      bootstrap: null,
      tail,
      proposal: null,
      snapshot: null,
      flags: [],
      incident: null,
      executed: null,
      pause: null,
    })
  }
  do {
    try {
      if ((await client.getChainId()) !== risk.chainId) throw Error('Wrong chain')
      const finalHead = await getHead('finalized')
      const head = finalized ? finalHead : await getHead('latest')
      const height = Number(head.number)
      const finalHeight = Number(finalHead.number)
      if (Math.abs(now() - seconds(head.timestamp)) > risk.maxAgeSeconds) throw Error('Stale RPC')
      if (height < Math.max(risk.startBlock, finalHeight, state.cursor ?? 0, state.bootstrap ?? 0))
        throw Error('RPC behind checkpoint')
      if (state.cursor && !state.checkpoint && !state.tail?.length) await rewind()
      if (state.cursor) {
        const last =
          state.cursor === height ? head : await client.getBlock({ blockNumber: BigInt(state.cursor) })
        if (last.hash !== state.hash) {
          await rewind()
        } else {
          const promoted = state.tail?.findLast((p) => p.cursor <= finalHeight)
          if (promoted)
            publish({ checkpoint: promoted, tail: state.tail.filter((p) => p.cursor > finalHeight) })
        }
      }
      const first = state.cursor ? state.cursor + 1 : state.bootstrap ?? Math.max(risk.startBlock, finalHeight)
      if (!state.cursor && !state.bootstrap) {
        const queue = new Set()
        const executions = {}
        for (let from = risk.startBlock; from < first; from += 1000) {
          const logs = await events(client, risk.vault, from, Math.min(first - 1, from + 999))
          for (const { eventName, args, blockNumber } of logs) {
            if (eventName === 'BilQueued') queue.add(String(args.requestId))
            if (manager && eventName === 'BatchExecuted')
              executions[args.strategyId + '/' + args.opsHash] = blockNumber
          }
        }
        for (const k in executions)
          executions[k] = seconds((await client.getBlock({ blockNumber: executions[k] })).timestamp)
        state.queue = [...queue]
        state.executions = executions
        state.bootstrap = first
      }
      for (let n = first; n <= height; n++) {
        const block =
          n === finalHeight
            ? finalHead
            : n === height
              ? head
              : await client.getBlock({ blockNumber: BigInt(n) })
        if (state.cursor && state.hash !== block.parentHash) {
          await rewind()
          throw Error('Reorg during scan')
        }
        const logs = await events(client, risk.vault, n, n)
        const activity = batches(logs)
        const queue = [
          ...state.queue,
          ...logs.filter((l) => l.eventName === 'BilQueued').map((l) => String(l.args.requestId)),
        ]
        let snapshot
        try {
          snapshot = await observe(client, risk, block, queue, mandate)
        } catch (e) {
          const time = now()
          const blind = {
            ...state.blind,
            since: state.blind?.since ?? time,
            attempts: (state.blind?.attempts ?? 0) + 1,
            error: diagnostic(e),
          }
          publish({ blind, error: blind.error, proposal: null, pause: blind.pause ?? null })
          if (
            !manager &&
            !blind.handled &&
            blind.attempts >= risk.blindAttempts &&
            time - blind.since >= risk.blindSeconds
          ) {
            const held = Object.values(state.holds ?? {}).reduce((bits, mask) => bits | mask, 0)
            const tx = await pause(client, risk, 5 & ~held, send)
            publish({ pause: tx, blind: { ...blind, handled: true, ...(tx && { pause: tx }) } })
          }
          throw e
        }
        state.blind = null
        if ((await client.getBlock({ blockNumber: block.number })).hash !== block.hash)
          throw Error('Block changed during observation')
        const { flags, history } = assess(risk, snapshot, activity, state.history)
        const executions = { ...state.executions }
        for (const b of activity) executions[b.strategyId + '/' + b.opsHash] = snapshot.time
        const update = {
          snapshot,
          cursor: n,
          bootstrap: null,
          hash: block.hash,
          history,
          queue: snapshot.pending,
          flags,
          executions,
          holds: {},
          blind: null,
          error: null,
          activity: [...activity.map((b) => ({ ...b, block: n })), ...state.activity].slice(0, 30),
        }
        if (!manager) {
          const { mask, holds } = pauseDecision(flags, state.holds, logs)
          update.holds = holds
          const tx = await pause(client, risk, mask, send)
          if (flags.length) {
            update.incident = { block: n, flags, tx }
            console.error(json(update.incident))
          }
          update.pause = tx
        } else {
          update.operator = mandate.operator
          update.manager = mandate.manager
          update.policy = commitment(mandate)
          update.document = mandate
          update.grantedActions = actions.filter((_, n) => snapshot.scope.opMask & (1n << BigInt(n)))
          update.controls = controls(mandate, snapshot.sequence)
          update.proposal = null
          if (n === height && Math.abs(now() - snapshot.time) <= risk.maxAgeSeconds) {
            const proposal = await propose(
              mandate,
              snapshot,
              executions,
              deferred ?? state.proposal,
              env,
              ({ from, to, data }) => client.call({ account: from, to, data }),
              { now, manual: flags.length > 0 }
            )
            deferred = null
            // Inference can outlast a block. Keep only a candidate, hidden from the board.
            // The next head rechecks conditions, cooldown, sequence, grant and simulation.
            if (proposal && !finalized && (await getHead('latest')).hash !== block.hash) {
              deferred = proposal
            } else if (proposal?.authorized && send && !flags.length) {
              if (
                !permits(
                  risk,
                  mandate.operator,
                  proposal.rule.strategyId,
                  proposal.rule.ops.map((o) => o.action),
                  proposal.opsHash
                )
              ) {
                throw Error('Automatic batch outside manager risk permissions')
              }
              const hash = await send(proposal.data, snapshot)
              if (hash) update.executed = { id: proposal.id, hash }
              else deferred = proposal
            } else update.proposal = proposal
          }
        }
        if (n <= finalHeight) {
          update.checkpoint = checkpoint(update)
          update.tail = []
        } else {
          update.tail = [...(state.tail ?? []), checkpoint(update)]
        }
        publish(update)
        if (update.proposal || once)
          console.log(json({ type, block: n, flags, proposal: update.proposal?.id }))
      }
    } catch (e) {
      deferred = null
      const error = diagnostic(e)
      publish({ error, proposal: null })
      console.error(type, error)
      if (once) throw Error(error)
    }
    if (!once) await sleep(1500)
  } while (!once)
  return state
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  run(process.argv[2]).catch((e) => {
    console.error(e.shortMessage || e.message)
    process.exitCode = 1
  })
