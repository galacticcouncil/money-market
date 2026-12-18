// Rehearsal templates. Replace the parameters and maintain separate price inventories for each bot.
import { feeds, hollar, stables } from './hydration.mjs'
import { mandateSchema, riskSchema, json } from './policy.mjs'
import { pathToFileURL } from 'node:url'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

export function examples({ vault, manager, operator, block }) {
  const domain = { chainId: 222222, vault }
  const risk = riskSchema.parse({
    ...domain,
    startBlock: Number(block),
    maxAgeSeconds: 60,
    windowBlocks: 100,
    minBackingBps: 9950,
    maxDebt: '9000000000000000000000',
    minHealth: '1100000000000000000',
    maxPegBps: 100,
    maxBlockLossBps: 10,
    maxWindowLossBps: 25,
    maxOpsPerWindow: 20,
    prices: feeds
      .filter(([, id]) => ![55, 222, 1021, 1023].includes(id))
      .map(([token, , key, oracle]) => ({ token, key, oracle })),
    permissions: [
      { caller: manager, strategyId: 0, actions: ['Swap', 'BilDeposit', 'BilRequestRedeem', 'BilClaim'] },
      {
        caller: manager,
        strategyId: 1,
        actions: [
          'LooperOpen',
          'LooperDeposit',
          'LooperWithdraw',
          'LooperFee',
          'LooperResume',
          'LooperCancel',
          'LooperClose',
          'ClaimRewards',
        ],
      },
      {
        caller: manager,
        strategyId: 2,
        actions: [
          'Fund',
          'Supply',
          'AddLiquidity',
          'Withdraw',
          'RemoveLiquidity',
          'Defund',
          'ClaimRewards',
          'SweepRewards',
        ],
      },
      { caller: operator, strategyId: 0, actions: ['BilClaim'] },
    ],
  })
  const mandate = mandateSchema.parse({
    ...domain,
    title: 'Prioritize exit debt and collect matured BIL',
    manager,
    operator,
    validitySeconds: 3600,
    rules: [
      {
        id: 'collect-bil',
        rationale: 'Redeem settled shares to the vault. Burn outstanding facilitator debt first.',
        strategyId: 0,
        when: [{ metric: 'bilClaimable', comparison: 'gte', value: '1000000000000000000' }],
        ops: [{ action: 'BilClaim' }],
        automatic: false,
        cooldownSeconds: 600,
      },
      {
        id: 'retire-debt',
        rationale: 'Use a 100 USDC.wh tranche to reduce the facilitator balance.',
        strategyId: 0,
        when: [
          { metric: 'debt', comparison: 'gte', value: '100000000000000000000' },
          { metric: 'idle:' + stables[0], comparison: 'gte', value: '100000000' },
        ],
        ops: [{ action: 'Swap', asset: stables[0], other: hollar, amount: '100000000' }],
        automatic: false,
        cooldownSeconds: 3600,
      },
    ],
  })
  return { risk, mandate }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { risk, mandate } = examples(JSON.parse(readFileSync(process.argv[2])))
  const dir = process.env.STATE_DIR || 'state'
  mkdirSync(dir, { recursive: true })
  for (const [name, data] of Object.entries({ mandate, 'manager-risk': risk, 'pauser-risk': risk }))
    writeFileSync(dir + '/' + name + '.json', json(data), { flag: 'wx' })
}
