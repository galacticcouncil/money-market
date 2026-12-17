import { formatUnits, parseAbi } from 'viem'
import { hollar, stables } from '../hydration.mjs'
import { events, observe, seconds } from '../observe.mjs'
import { choose, same } from '../policy.mjs'
import { readLoop } from './batch.mjs'

// The first sync accounted for yield earned before the test vault opened.
// Use its closing NAV as the baseline, excluding that one-off revaluation.
const start = 28157
const checkpoint = '0x44185af9dfa86a4b6d57d8c78c043024de2374d84f625ac5490e21d6d6084188'
const year = 365 * 86400
const readAbi = parseAbi([
  'function getAssetPrice(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
])
const markets = [
  { symbol: 'USDC', asset: stables[0], receipt: '0x8894940baa4c7c26d8d84247d93c6d2e40a5af4f' },
  { symbol: 'USDT', asset: stables[1], receipt: '0xc92051fa011a1ce83f50a9b1ea8ebbddfa8ca272' },
]

// Modified Dietz. Weight external flows by the time they were in the pool.
// Internal swaps, LP trades, fees, and changes in marked prices stay in P&L.
export function performance(open, close, flows) {
  const elapsed = close.time - open.time
  if (elapsed < 3600 || open.nav <= 0n) return null
  let capitalSeconds = open.nav * BigInt(elapsed)
  let gain = BigInt(close.nav) - open.nav
  for (const { time, amount } of flows) {
    if (time < open.time || time > close.time) throw Error('Flow outside valuation window')
    gain -= amount
    capitalSeconds += amount * BigInt(close.time - time)
  }
  if (capitalSeconds <= 0n) return null
  const period = Number(gain * BigInt(elapsed)) / Number(capitalSeconds)
  const pool = Math.expm1(Math.log1p(period) * year / elapsed)
  const holder = Math.expm1(Number(close.apr) / 10000)
  if (!Number.isFinite(pool) || !Number.isFinite(holder)) return null
  return { start: open.block, since: open.time, elapsed, gain, period, pool, holder, margin: pool - holder }
}

export async function flowValue(event, price) {
  const { eventName, args } = event
  if (eventName === 'Deposited') return price(args.token, args.amount)
  if (eventName === 'Claimed') return -(args.paidFromIdle + args.minted)
  if (eventName === 'ProfitWithdrawn') return -await price(args.token, args.amount)
  // Shares move to escrow at request time. Cash leaves only at claim.
  return 0n
}

function returnsReader(client, risk) {
  let open, last
  const flows = []
  async function price(token, amount, blockNumber) {
    if (same(token, hollar)) return amount
    const feed = risk.prices.find(f => same(f.token, token))
    if (!feed) throw Error('Missing historical price')
    const [mark, decimals] = await Promise.all([
      client.readContract({ address: feed.oracle, abi: readAbi, functionName: 'getAssetPrice',
        args: [feed.key], blockNumber }),
      client.readContract({ address: token, abi: readAbi, functionName: 'decimals', blockNumber }),
    ])
    if (!mark || decimals > 36) throw Error('Invalid historical price')
    return amount * mark * 10n ** 10n / 10n ** BigInt(decimals)
  }
  return async s => {
    if (!open || s.block < last) {
      const hash = await client.request({ method: 'chain_getBlockHash', params: [start] })
      if (hash !== checkpoint || s.block < start) throw Error('Unknown opening block')
      const block = await client.getBlock({ blockNumber: BigInt(start) })
      open = await observe(client, risk, block, [])
      last = start
      flows.length = 0
    }
    while (last < s.block) {
      const end = Math.min(last + 1000, s.block)
      const logs = await events(client, risk.vault, last + 1, end)
      const pending = []
      for (const log of logs) {
        const amount = await flowValue(log, (token, n) => price(token, n, log.blockNumber))
        if (amount === 0n) continue
        const block = await client.getBlock({ blockNumber: log.blockNumber })
        if (block.hash !== log.blockHash) throw Error('Flow block changed')
        pending.push({ time: seconds(block.timestamp), amount })
      }
      flows.push(...pending)
      last = end
    }
    return performance(open, s, flows)
  }
}

// Only this static strategy description is sent for advisory review.
const policy = {
  id: 'supply-htokens',
  rationale: 'Supply idle Wormhole stables to their matching HOLLAR pools, then supply the LP shares for hTokens. No borrowing. Check pool pricing and claim coverage before approval.',
}

// A non-executable board idea. No grants, transaction fields or calldata.
export function allocation(snapshot) {
  const { metrics, queued, paused } = snapshot
  const position = snapshot.positions.find(p => p.id === 2 && p.kind === 'Account')
  if (!position || paused || BigInt(metrics.debt) || BigInt(metrics.room) + BigInt(metrics.idleHollar) < BigInt(queued))
    return null
  const rows = markets.map(({ symbol, asset }) => {
    const balance = BigInt(metrics['idle:' + asset] ?? 0)
    return { symbol, amount: formatUnits(balance, 6), target: 'H' + symbol, balance }
  }).filter(r => r.balance >= 1000000n)
  if (!rows.length) return null
  return {
    ...policy,
    strategyId: 2,
    balances: rows.map(({ symbol, amount, target }) => ({ symbol, amount, target })),
  }
}

export function adviser(env, select = choose) {
  let until = 0, review
  return async s => {
    const idea = allocation(s)
    if (!idea) return null
    // Amounts and eligibility are evaluated locally at each finalized block.
    // A provider outage cannot disrupt either observer or authorize a transaction.
    if (s.time >= until) {
      try {
        const result = await select([policy], { metrics: {
          objective: 'Put idle USDC and USDT to work without leverage, subject to local checks for risk and withdrawal coverage.',
        } }, env)
        review = result && { source: result.source, at: s.time }
        until = s.time + 1800
      } catch {
        review = { source: 'Local allocation rule · model unavailable', at: s.time }
        until = s.time + 300
      }
    }
    return review ? { ...idea, ...review } : null
  }
}

// Only the hosted observer runs these read-only calculations. Keep RPC and
// inference work outside the pauser, signing path and public request handler.
export function insights(client, risk, env, review) {
  const returns = returnsReader(client, risk)
  const suggest = adviser(env)
  // The deadline changes each block. Keep only the observer's own unexpired
  // simulations so the signer receives the exact bytes reviewed on the board.
  const quotes = new Map()
  let current, running = false
  return {
    async update(manager, pauser) {
      const s = manager?.snapshot
      if (running || !s || !pauser?.snapshot || s.hash === current?.hash || manager.error) return
      running = true
      try {
        const clear = pauser?.snapshot && !pauser.error && !pauser.flags.length && !manager.flags.length
          && !manager.proposal && !pauser.snapshot.paused
          && [s, pauser.snapshot].every(x => Math.abs(Date.now() / 1000 - x.time) <= 90)
        const account = s.positions.find(p => p.id === 2)?.account
        const loopAccount = s.positions.find(p => p.id === 1)?.account
        const [stats, direct, loop, holdings] = await Promise.all([
          returns(s).catch(() => null),
          review ? review(s, clear).catch(() => null) : null,
          loopAccount ? readLoop(client, loopAccount, BigInt(s.block)).catch(() => null) : null,
          account && Promise.all(markets.map(async ({ symbol, receipt }) => ({
            symbol: 'H' + symbol,
            units: formatUnits(await client.readContract({ address: receipt, abi: readAbi,
              functionName: 'balanceOf', args: [account], blockNumber: BigInt(s.block) }), 18),
          }))).catch(() => null),
        ])
        const advice = clear && (!review || (direct && !direct.pending)) ? await suggest(s) : null
        const order = direct?.order
        for (const [hash, old] of quotes)
          if (!order || old.deadline <= Date.now() / 1000 || old.policy !== order.policy ||
              old.expectedSequence !== order.expectedSequence)
            quotes.delete(hash)
        if (order && order.deadline > Date.now() / 1000) quotes.set(order.hash, order)
        current = { hash: s.hash, block: s.block, stats, direct, advice, loop, holdings }
      } finally {
        running = false
      }
    },
    async read(manager, pauser) {
      const s = manager?.snapshot
      // Wait briefly for a new finalized snapshot's independently computed marks.
      for (let i = 0; s && current?.hash !== s.hash && i < 10; i++)
        await new Promise(resolve => setTimeout(resolve, 150))
      if (!current || s?.hash !== current.hash || manager.error || Math.abs(Date.now() / 1000 - s.time) > 90)
        return null
      const safe = pauser?.snapshot && !pauser.error && !pauser.flags.length && !manager.flags.length
        && !manager.proposal && !s.paused
        && !pauser.snapshot.paused && Math.abs(Date.now() / 1000 - pauser.snapshot.time) <= 90
      const direct = current.direct && !safe ? { ...current.direct, order: null } : current.direct
      return { ...current, direct, advice: safe ? current.advice : null }
    },
    async primeCall(hash, manager, pauser) {
      if (!quotes.has(hash)) return null
      const live = (await this.read(manager, pauser))?.direct
      const order = quotes.get(hash)
      if (!live?.active || !live.pending || !live.order || !order || order.deadline <= Date.now() / 1000) return null
      const { call, deadline, vault, signer, input, output } = order
      return { call, deadline, vault, signer, input, output }
    },
  }
}
