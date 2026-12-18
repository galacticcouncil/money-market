import { parseAbi, parseEventLogs, zeroAddress } from 'viem'
import { abi, actions, role, same } from './policy.mjs'

const external = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function getAssetPrice(address) view returns (uint256)',
  'function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)',
  'function getRedemptionRequest(uint256) view returns (address,uint256,uint256,uint256,bool)',
  'function maxWithdraw(address) view returns (uint256)',
  'function convertToAssets(uint256) view returns (uint256)',
  'function nav() view returns (uint256)',
  'function effectiveHealthFactor() view returns (uint256)',
  'function getFacilitatorBucket(address) view returns (uint256,uint256)',
])

// Some Frontier RPCs and Chopsticks report milliseconds. Solidity deadlines use seconds.
export const seconds = (t) => Number(t > 1000000000000n ? t / 1000n : t)
const WAD = 10n ** 18n
const USD = 10n ** 8n
const MAX = 2n ** 256n - 1n
const min = (a, b) => (a < b ? a : b)
const sum = (list) => list.reduce((a, b) => a + b, 0n)

export async function events(client, vault, from, to) {
  const logs = await client.getLogs({ address: vault, fromBlock: BigInt(from), toBlock: BigInt(to) })
  return parseEventLogs({ abi, logs, strict: true })
}

export function batches(logs) {
  const result = []
  let ops = []
  for (const { eventName, args, transactionHash: tx } of logs) {
    if (eventName === 'OpExecuted') ops.push(args)
    if (eventName !== 'BatchExecuted') continue
    if (!ops.length || ops.some((op) => op.id !== args.strategyId)) throw Error('Incomplete vault activity')
    result.push({ ...args, tx, actions: ops.map((o) => actions[o.action]) })
    ops = []
  }
  if (ops.length) throw Error('Missing batch receipt')
  return result
}

// Each bot calls this against its own RPC and inventory. All reads are pinned to one block.
export async function observe(client, risk, block, requestIds, mandate) {
  const { vault } = risk
  const read = (address, functionName, ...args) =>
    client.readContract({
      address,
      abi: same(address, vault) ? abi : external,
      functionName,
      args,
      blockNumber: block.number,
    })
  const get = (...args) => read(vault, ...args)
  const balance = (token, holder = vault) => read(token, 'balanceOf', holder)
  const [v, stables, ids, obligations, queued, apr, price, paused, sequence, cap] = await Promise.all(
    [
      'venues',
      'stables',
      'strategies',
      'obligations',
      'queuedObligations',
      'fixedAPRBps',
      'hodlarPrice',
      'paused',
      'sequence',
      'depositCap',
    ].map((n) => get(n))
  )
  const [[capacity, debt], idleHollar, bilShares, raw, bilClaimable, strategies, queue] = await Promise.all([
    read(v.hollar, 'getFacilitatorBucket', vault),
    balance(v.hollar),
    balance(v.bilReceipt),
    balance(v.bil),
    read(v.bil, 'maxWithdraw', vault),
    Promise.all(ids.map((n) => get('getStrategy', n))),
    Promise.all(requestIds.map((n) => read(v.bil, 'getRedemptionRequest', BigInt(n)))),
  ])
  const pending = []
  const locked = sum(
    queue.map(([who, shares, settled, , active], i) => {
      if (!active) return 0n
      if (!same(who, vault) || settled > shares) throw Error('Invalid BIL request')
      pending.push(requestIds[i])
      return shares - settled
    })
  )
  const bil = (await read(v.bil, 'convertToAssets', bilShares + raw + locked)) + bilClaimable
  const room = capacity > debt ? capacity - debt : 0n
  const metrics = { idleHollar, bilShares, bilClaimable, debt, room, obligations }
  const feeds = new Map(risk.prices.map((p) => [p.token.toLowerCase(), p]))
  const quotes = new Map()
  function quote(token) {
    const key = token.toLowerCase()
    const feed = feeds.get(key)
    if (!feed) throw Error('Missing independent price for ' + key)
    if (!quotes.has(key))
      quotes.set(
        key,
        Promise.all([read(feed.oracle, 'getAssetPrice', feed.key), read(token, 'decimals')]).then(
          ([p, d]) => {
            if (p <= 0n || d > 36) throw Error('Unavailable price for ' + key)
            return { p, scale: 10n ** BigInt(d) }
          }
        )
      )
    return quotes.get(key)
  }
  async function value(token, amount) {
    if (same(token, v.hollar)) return amount
    const { p, scale } = await quote(token)
    return (amount * p * WAD) / (scale * USD)
  }
  const pegs = await Promise.all(stables.map(async (token) => ({ token, price: (await quote(token)).p })))
  // Only free balances here. Market aTokens already in getUserAccountData must not be added again.
  const excluded = [v.bilReceipt, v.bil, v.hollar, v.synthetic].map((a) => a.toLowerCase())
  const idleTokens = [...new Set([...feeds.keys(), ...stables.map((a) => a.toLowerCase())])].filter(
    (t) => !excluded.includes(t)
  )
  const idle =
    idleHollar +
    sum(
      await Promise.all(
        idleTokens.map(async (token) => {
          const amount = await balance(token)
          metrics['idle:' + token] = amount
          return amount ? value(token, amount) : 0n
        })
      )
    )
  const positions = await Promise.all(
    strategies.map(async ({ account, kind, config, virtualAmount }, i) => {
      const id = Number(ids[i])
      if (kind === 0) return { id, account, kind: 'Vault', value: idle + bil, health: MAX }
      if (kind === 2) {
        if (same(account, zeroAddress)) return { id, account, kind: 'Looper', value: 0n, health: MAX }
        const [nav, health] = await Promise.all([
          read(account, 'nav'),
          read(account, 'effectiveHealthFactor'),
        ])
        return { id, account, kind: 'Looper', value: await value(config.looper.collateral, nav), health }
      }
      const [collateral, borrowed, , , , health] = await read(config.pool, 'getUserAccountData', account)
      const free = new Set(config.liquid.map((a) => a.toLowerCase()))
      const loose = sum(
        await Promise.all(
          [...free].map(async (token) => {
            if (same(token, v.synthetic)) throw Error('Synthetic in liquid inventory')
            const amount = await balance(token, account)
            return amount ? value(token, amount) : 0n
          })
        )
      )
      return {
        id,
        account,
        kind: 'Account',
        value: (collateral - borrowed) * (WAD / USD) - virtualAmount + loose,
        health,
      }
    })
  )
  for (const p of positions) metrics['value:' + p.id] = p.value
  metrics.health = positions.reduce((h, p) => min(h, p.health), MAX)
  const assets = sum(positions.map((p) => p.value))
  const nav = assets - debt
  metrics.backingBps = obligations ? (nav * 10000n) / obligations : MAX
  const snapshot = {
    block: Number(block.number),
    hash: block.hash,
    time: seconds(block.timestamp),
    paused,
    sequence,
    cap,
    price,
    apr,
    queued,
    capacity,
    assets,
    nav,
    surplus: nav - obligations,
    bil,
    locked,
    pending,
    idle,
    metrics,
    pegs,
    positions,
  }
  if (mandate) {
    const [hash, scope, isManager, operatorIsManager] = await Promise.all([
      get('mandate', mandate.manager),
      get('operatorScope', mandate.operator),
      get('hasRole', role('MANAGER'), mandate.manager),
      get('hasRole', role('MANAGER'), mandate.operator),
    ])
    Object.assign(snapshot, { mandate: hash, scope, isManager, operatorIsManager })
  }
  return snapshot
}

export function pauseDecision(flags, previous = {}, logs = []) {
  const cleared = logs.reduce((bits, log) => (log.eventName === 'Unpaused' ? bits | log.args.which : bits), 0)
  const holds = {}
  let mask = 0
  for (const flag of flags) {
    const held = ((previous[flag.reason] ?? 0) | cleared) & flag.mask
    if (held) holds[flag.reason] = held
    mask |= flag.mask & ~held
  }
  return { holds, mask }
}

export function permits(risk, caller, strategyId, requested, opsHash) {
  return risk.permissions.some(
    (p) =>
      same(p.caller, caller) &&
      BigInt(p.strategyId) === BigInt(strategyId) &&
      (!p.opsHash || p.opsHash === opsHash) &&
      requested.every((action) => p.actions.includes(action))
  )
}

// A deposit or exit changes NAV and liabilities together. Compare surplus so a paid exit is not a loss.
export function assess(risk, s, activity, history = []) {
  const flags = []
  const flag = (mask, reason) => flags.push({ mask, reason })
  for (const { token, price } of s.pegs) {
    const diff = price > USD ? price - USD : USD - price
    if (diff * 10000n > BigInt(risk.maxPegBps) * USD) flag(1, 'Deposit asset outside peg band ' + token)
  }
  if (s.metrics.debt > BigInt(risk.maxDebt) || s.metrics.debt > s.capacity)
    flag(2, 'Facilitator debt above policy')
  if (s.metrics.health < BigInt(risk.minHealth)) flag(4, 'Position health below floor')
  if (s.metrics.backingBps < BigInt(risk.minBackingBps) || s.nav < 0n) flag(7, 'Backing below floor')
  for (const batch of activity) {
    if (!permits(risk, batch.caller, batch.strategyId, batch.actions, batch.opsHash))
      flag(4, 'Unexpected caller or operation ' + batch.tx)
  }
  // An RPC provides only end-of-block storage. Pause conservatively on unobservable intermediate states.
  if (activity.length > 1) flag(4, 'Multiple batches in one block')
  const past = history.filter((h) => h.block >= s.block - risk.windowBlocks)
  const count = activity.reduce((n, batch) => n + batch.actions.length, 0)
  if (
    count + past.filter((p) => p.block > s.block - risk.windowBlocks).reduce((n, h) => n + h.count, 0) >
    risk.maxOpsPerWindow
  )
    flag(4, 'Operation count above window limit')
  // An empty vault has no percentage basis. Use the first funded block after
  // each empty interval, so even the seed block is checked for a real loss.
  let basis = s.assets
  let windowLoss = false
  for (let i = past.length - 1; i >= 0; i--) {
    const assets = BigInt(past[i].assets)
    const surplus = BigInt(past[i].surplus)
    if (assets !== 0n || surplus !== 0n) basis = assets
    const loss = (surplus - s.surplus) * 10000n
    if (i === past.length - 1 && loss > BigInt(risk.maxBlockLossBps) * basis)
      flag(4, 'Block loss above limit')
    if (loss > BigInt(risk.maxWindowLossBps) * basis) windowLoss = true
  }
  if (windowLoss) flag(4, 'Window loss above limit')
  const mask = flags.reduce((n, f) => n | f.mask, 0)
  return { flags, mask, history: [...past, { block: s.block, surplus: s.surplus, assets: s.assets, count }] }
}
