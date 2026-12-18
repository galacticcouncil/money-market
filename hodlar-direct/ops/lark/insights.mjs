import { formatUnits, parseAbi } from 'viem'
import { stables } from '../hydration.mjs'
import { choose, same } from '../policy.mjs'
import { readLoop } from './batch.mjs'

const readAbi = parseAbi(['function balanceOf(address) view returns (uint256)'])
const markets = [
  { symbol: 'USDC', asset: stables[0], receipt: '0x8894940baa4c7c26d8d84247d93c6d2e40a5af4f' },
  { symbol: 'USDT', asset: stables[1], receipt: '0xc92051fa011a1ce83f50a9b1ea8ebbddfa8ca272' },
]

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
export function insights(client, risk, env, review, rates) {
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
        const [direct, loop, holdings] = await Promise.all([
          review ? review(s, clear).catch(() => null) : null,
          loopAccount ? readLoop(client, loopAccount, BigInt(s.block)).catch(() => null) : null,
          account && Promise.all(markets.map(async ({ symbol, receipt }) => ({
            symbol: 'H' + symbol,
            units: formatUnits(await client.readContract({ address: receipt, abi: readAbi,
              functionName: 'balanceOf', args: [account], blockNumber: BigInt(s.block) }), 18),
          }))).catch(() => null),
        ])
        const stats = rates && holdings ? await rates(s, holdings).catch((e) => (console.error('Yield estimate unavailable', e.shortMessage ?? e.message), null)) : null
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
