// Standalone synthetic portfolio for exercising the board without a chain, checkpoint or key.
import { zeroAddress, zeroHash } from 'viem'
import { examples } from './examples.mjs'
import { stables } from './hydration.mjs'
import { commitment, eligible, plan } from './policy.mjs'

export function preview() {
  const account = (n) => '0x' + n.repeat(40)
  const vault = account('1'),
    manager = account('2'),
    operator = account('3')
  const domain = { chainId: 31337, vault }
  const { mandate } = examples({ vault, manager, operator, block: 1 })
  mandate.chainId = domain.chainId
  const policy = commitment(mandate)
  const W = 10n ** 18n
  const metrics = {
    debt: 2500n * W,
    room: 7500n * W,
    idleHollar: 0n,
    obligations: 310000n * W,
    bilClaimable: 0n,
    ['idle:' + stables[0]]: 8000000000n,
  }
  const positions = [
    { id: 1, account: account('4'), kind: 'Looper', value: 40000n * W, health: (142n * W) / 100n },
    { id: 2, account: account('5'), kind: 'Account', value: 30000n * W, health: 2n ** 256n - 1n },
  ]
  const bil = 240000n * W,
    idle = 8000n * W
  const assets = bil + idle + positions.reduce((n, p) => n + p.value, 0n)
  const nav = assets - metrics.debt
  metrics.backingBps = (nav * 10000n) / metrics.obligations
  const snapshot = {
    block: 500,
    time: Math.floor(Date.now() / 1000),
    sequence: 1n,
    paused: 0,
    price: (102n * W) / 100n,
    apr: 500n,
    queued: 1200n * W,
    capacity: metrics.debt + metrics.room,
    assets,
    nav,
    surplus: nav - metrics.obligations,
    bil,
    idle,
    positions,
    locked: 0n,
    metrics,
    isManager: true,
    mandate: policy,
    operatorIsManager: false,
    scope: { manager: zeroAddress, opMask: 0n, strategyIds: [], recipes: zeroHash },
  }
  const [rule] = eligible(mandate, snapshot, {})
  const proposal = { ...plan(mandate, rule, snapshot), reason: rule.rationale, source: 'Example policy' }
  return {
    manager: { domain, manager, operator, document: mandate, policy, snapshot, proposal },
    pauser: { domain, snapshot },
  }
}
