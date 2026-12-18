import { readFileSync } from 'node:fs'
import { encodeAbiParameters, encodeFunctionData, isAddress, keccak256, toHex, zeroAddress } from 'viem'
import { z } from 'zod'

export const abi = JSON.parse(
  readFileSync(new URL('../out/HODLARVault.sol/HODLARVault.json', import.meta.url))
).abi
export const json = (value) => JSON.stringify(value, (_, n) => (typeof n === 'bigint' ? n.toString() : n), 2)
export const role = (name) => keccak256(toHex(name))
export const same = (a, b) => a.toLowerCase() === b.toLowerCase()
export const actions = [
  'Fund',
  'Defund',
  'Supply',
  'Withdraw',
  'Borrow',
  'Repay',
  'Swap',
  'AddLiquidity',
  'RemoveLiquidity',
  'LooperOpen',
  'LooperDeposit',
  'LooperWithdraw',
  'LooperClose',
  'LooperFee',
  'LooperResume',
  'LooperCancel',
  'ClaimRewards',
  'SweepRewards',
  'BilDeposit',
  'BilRequestRedeem',
  'BilClaim',
]
export const address = z
  .string()
  .refine((a) => isAddress(a) && !same(a, zeroAddress), 'Expected a nonzero address')
export const uint = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .refine((n) => BigInt(n) < 2n ** 256n)
const id = z.number().int().nonnegative().safe()
const positive = z.number().int().positive().safe()
const bps = id.max(10000)
const domain = { chainId: positive, vault: address }
const action = z.enum(actions)
const op = z
  .object({
    action,
    asset: address.optional(),
    other: address.optional(),
    amount: uint.optional(),
    leverage: uint.optional(),
    feeBudget: uint.optional(),
  })
  .strict()
  .superRefine((o, ctx) => {
    const index = actions.indexOf(o.action)
    const check = (key, required) => {
      if (required !== (o[key] !== undefined))
        ctx.addIssue({ code: 'custom', message: o.action + ' invalid ' + key })
    }
    check('asset', index <= 8 || o.action === 'SweepRewards')
    check('other', index >= 6 && index <= 8)
    check('amount', !['BilClaim', 'ClaimRewards', 'SweepRewards', 'LooperClose'].includes(o.action))
    check('leverage', o.action === 'LooperOpen')
    check('feeBudget', o.action === 'LooperOpen')
  })
const condition = z
  .object({
    metric: z
      .string()
      .regex(
        /^(debt|room|obligations|bilClaimable|bilShares|idleHollar|backingBps|health|idle:0x[0-9a-f]{40}|value:[0-9]+)$/
      ),
    comparison: z.enum(['gte', 'lte']),
    value: uint,
  })
  .strict()

export const mandateSchema = z
  .object({
    ...domain,
    title: z.string().min(1),
    manager: address,
    operator: address,
    validitySeconds: positive.max(604800),
    rules: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9-]+$/),
            rationale: z.string().min(1),
            strategyId: id,
            when: z.array(condition).nonempty(),
            ops: z.array(op).nonempty(),
            automatic: z.boolean(),
            cooldownSeconds: positive,
          })
          .strict()
      )
      .nonempty(),
  })
  .strict()
  .refine((p) => !same(p.manager, p.operator), 'Operator must be separate')
  .refine((p) => new Set(p.rules.map((r) => r.id)).size === p.rules.length, 'Duplicate rule')
  .refine(
    (p) => new Set(p.rules.map((r) => r.strategyId + '/' + opsHash(r))).size === p.rules.length,
    'Duplicate batch'
  )

export const riskSchema = z
  .object({
    ...domain,
    startBlock: positive,
    maxAgeSeconds: positive,
    windowBlocks: positive,
    minBackingBps: positive,
    maxDebt: uint,
    minHealth: uint,
    maxPegBps: bps,
    blindAttempts: positive.default(3),
    blindSeconds: positive.default(30),
    maxBlockLossBps: bps,
    maxWindowLossBps: bps,
    maxOpsPerWindow: positive,
    // This inventory belongs to this observer, independent of the vault's trading oracle settings.
    prices: z.array(z.object({ token: address, oracle: address, key: address }).strict()),
    permissions: z.array(
      z.object({
        caller: address,
        strategyId: id,
        actions: z.array(action).nonempty(),
        opsHash: z.string().regex(/^0x[0-9a-f]{64}$/).optional(),
      }).strict()
    ),
  })
  .strict()
  .refine(
    (r) => new Set(r.prices.map((p) => p.token.toLowerCase())).size === r.prices.length,
    'Duplicate token'
  )

export function encodeOp(op) {
  return {
    action: actions.indexOf(op.action),
    asset: op.asset ?? zeroAddress,
    other: op.other ?? zeroAddress,
    amount: BigInt(op.amount ?? 0),
    leverage: BigInt(op.leverage ?? 0),
    feeBudget: BigInt(op.feeBudget ?? 0),
  }
}

export function opsHash(rule) {
  const type = abi.find((f) => f.name === 'execute').inputs[1]
  return keccak256(encodeAbiParameters([type], [rule.ops.map(encodeOp)]))
}

// Schema parsing puts keys in a fixed order. Whitespace has no effect on the commitment.
export const commitment = (mandate) => keccak256(toHex(JSON.stringify(mandateSchema.parse(mandate))))

export function delegation(mandate) {
  const ids = new Set()
  let mask = 0n
  for (const rule of mandate.rules.filter((r) => r.automatic)) {
    ids.add(rule.strategyId)
    for (const op of rule.ops) mask |= 1n << BigInt(actions.indexOf(op.action))
  }
  // Only for setAutomation. Each operation list is also bound to one strategy in the recipe digest.
  return { ids: [...ids], mask }
}

export function recipes(mandate) {
  const limits = mandate.rules
    .filter((r) => r.automatic)
    .map((rule) => ({
      id: BigInt(rule.strategyId),
      opsHash: opsHash(rule),
      cooldown: BigInt(rule.cooldownSeconds),
    }))
  const type = abi.find((f) => f.name === 'setAutomation').inputs[3]
  return { limits, digest: keccak256(encodeAbiParameters([type], [limits])) }
}

export function controls(mandate, sequence) {
  const { ids, mask } = delegation(mandate)
  const encode = (functionName, args) => encodeFunctionData({ abi, functionName, args })
  return {
    adopt: encode('setMandate', [commitment(mandate)]),
    ...(mask && sequence !== undefined
      ? {
          delegate: encode('setAutomation', [
            mandate.operator,
            ids.map(BigInt),
            mask,
            recipes(mandate).limits,
            commitment(mandate),
            BigInt(sequence),
          ]),
        }
      : {}),
    revoke: encode('removeOperator', [mandate.operator]),
  }
}

export function eligible(mandate, snapshot, executions) {
  if (snapshot.paused & 4 || snapshot.mandate !== commitment(mandate) || !snapshot.isManager) return []
  return mandate.rules.filter((rule) => {
    const last = executions[rule.strategyId + '/' + opsHash(rule)]
    if (last !== undefined && snapshot.time < last + rule.cooldownSeconds) return false
    return rule.when.every(({ metric, comparison, value }) => {
      const reading = snapshot.metrics[metric]
      if (reading === undefined) throw Error('Unpriced metric ' + metric)
      return comparison === 'gte' ? reading >= BigInt(value) : reading <= BigInt(value)
    })
  })
}

export function plan(mandate, rule, snapshot) {
  const scope = snapshot.scope
  const { ids, mask } = delegation(mandate)
  const authorized =
    rule.automatic &&
    !snapshot.operatorIsManager &&
    same(scope.manager, mandate.manager) &&
    recipes(mandate).digest === scope.recipes &&
    mask === scope.opMask &&
    scope.strategyIds.length === ids.length &&
    scope.strategyIds.every((n) => ids.includes(Number(n)))
  const deadline = snapshot.time + mandate.validitySeconds
  const args = [
    BigInt(rule.strategyId),
    rule.ops.map(encodeOp),
    BigInt(snapshot.sequence),
    BigInt(deadline),
    commitment(mandate),
  ]
  const data = encodeFunctionData({ abi, functionName: 'executePlan', args })
  return {
    rule,
    deadline,
    sequence: snapshot.sequence,
    opsHash: opsHash(rule),
    data,
    authorized,
    from: authorized ? mandate.operator : mandate.manager,
    to: mandate.vault,
    chainId: mandate.chainId,
    id: keccak256(
      encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'address' }, { type: 'bytes' }],
        [BigInt(mandate.chainId), mandate.vault, data]
      )
    ),
  }
}

// The model can abstain or rank pre-authorized recipes. It never writes transaction fields.
export async function choose(rules, snapshot, env, request = fetch) {
  if (!rules.length) return null
  if (!env.INFERENCE_URL) return { rule: rules[0], reason: rules[0].rationale, source: 'policy order' }
  if (!env.INFERENCE_MODEL) throw Error('INFERENCE_MODEL required')
  const timeout = positive.max(180000).parse(Number(env.INFERENCE_TIMEOUT_MS ?? 12000))
  const effort = z.enum(['none', 'low', 'medium', 'high']).optional().parse(env.INFERENCE_REASONING_EFFORT)
  const response = await request(env.INFERENCE_URL, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: {
      'Content-Type': 'application/json',
      ...(env.INFERENCE_TOKEN ? { Authorization: 'Bearer ' + env.INFERENCE_TOKEN } : {}),
    },
    body: json({
      model: env.INFERENCE_MODEL,
      temperature: 0,
      max_tokens: 300,
      reasoning_effort: effort,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'Rank eligible treasury actions using their stated objectives. Return only JSON {"id":"candidate-id","reason":"brief evidence"}. Use null for id to abstain.',
        },
        { role: 'user', content: json({ metrics: snapshot.metrics, candidates: rules }) },
      ],
    }),
  })
  if (!response.ok) throw Error('Inference unavailable ' + response.status)
  const choice = (await response.json()).choices[0]
  if (choice.finish_reason && choice.finish_reason !== 'stop') throw Error('Incomplete inference response')
  const reply = choice.message.content
  const { id, reason } = z
    .object({ id: z.string().nullable(), reason: z.string().min(1).max(1000) })
    .strict()
    .parse(JSON.parse(reply))
  if (id === null) return null
  const rule = rules.find((r) => r.id === id)
  if (!rule) throw Error('Model selected an ineligible action')
  return { rule, reason, source: env.INFERENCE_MODEL }
}
