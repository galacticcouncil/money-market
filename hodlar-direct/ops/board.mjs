import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decodeFunctionData, formatUnits } from 'viem'
import { abi, commitment, controls, delegation, json, mandateSchema, plan, recipes, same } from './policy.mjs'
import { connect, feeds, hollar, multisig, receipt } from './hydration.mjs'

const files = {
  '/': ['index.html', 'text/html'],
  '/board.js': ['board.js', 'text/javascript'],
  '/batch.js': ['batch.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/assets/hydration.svg': ['assets/hydration.svg', 'image/svg+xml'],
  '/assets/Geist-OFL.txt': ['assets/Geist-OFL.txt', 'text/plain'],
}
for (const family of ['Gazpacho', 'Geist', 'GeistMono'])
  for (const weight of ['Regular', 'Medium']) {
    const file = 'assets/' + family + weight + '.woff2'
    files['/' + file] = [file, 'font/woff2']
  }
const clock = () => Math.floor(Date.now() / 1000)

// For display only. Retain the exact atomic input in the review and never guess unknown decimals.
const labels = {
  21: ['USDC.wh', 6],
  23: ['USDT.wh', 6],
  43: ['PRIME', 6],
  55: ['BIL', 18],
  222: ['HOLLAR', 18],
  1021: ['aUSDC.wh', 6],
  1023: ['aUSDT.wh', 6],
  114: ['HOLLAR / aUSDC.wh LP', 18],
  115: ['HOLLAR / aUSDT.wh LP', 18],
}
const tokens = new Map(feeds.map(([address, id]) => [address.toLowerCase(), labels[id]]))
export function describe(op) {
  const asset = op.action === 'BilRequestRedeem' ? receipt : op.action === 'BilDeposit' ? hollar : op.asset
  const input = tokens.get(asset?.toLowerCase())
  const output = tokens.get(op.other?.toLowerCase())
  const label = output ? op.action + ' → ' + output[0] : op.action
  if (op.action === 'LooperResume' || op.action === 'LooperCancel')
    return { label, value: 'Intent ' + op.amount }
  const value = !op.amount
    ? 'All eligible'
    : input
    ? formatUnits(BigInt(op.amount), input[1]) + ' ' + input[0]
    : op.amount + ' atomic units'
  const note = [op.amount && input && op.amount + ' atomic units', asset, op.other]
    .filter(Boolean)
    .join(' · ')
  return { label, value, note }
}

export function prepare(input, state, time = clock()) {
  const { kind } = input
  const p = mandateSchema.parse(input.document)
  if (
    state.domain.chainId !== p.chainId ||
    !same(p.vault, state.domain.vault) ||
    !same(p.manager, state.manager) ||
    !same(p.operator, state.operator)
  )
    throw Error('Wrong board or vault')
  const policy = commitment(p)
  if (kind === 'review') return { document: p, policy, scope: { ...delegation(p), ...recipes(p) } }
  const s = state.snapshot
  if (kind !== 'revoke' && (state.error || !s?.isManager || s.paused & 4 || Math.abs(time - s.time) > 90))
    throw Error('Refresh the manager snapshot or check the batch pause')
  const fresh = policy === state.policy && policy === s?.mandate
  let data
  if (kind === 'approve') {
    const proposal = state.proposal
    if (
      !fresh ||
      !proposal ||
      proposal.id !== input.id ||
      time >= proposal.deadline ||
      String(proposal.sequence) !== String(s.sequence)
    )
      throw Error('Stale proposal')
    const rule = p.rules.find((r) => r.id === proposal.rule.id)
    const expected = plan(p, rule, {
      ...s,
      time: proposal.deadline - p.validitySeconds,
      scope: { ...s.scope, opMask: BigInt(s.scope.opMask) },
    })
    if (expected.data !== proposal.data || expected.id !== proposal.id) throw Error('Payload mismatch')
    data = expected.data
  } else {
    if (kind === 'delegate' && !fresh) throw Error('Adopt and load this policy first')
    if (!['adopt', 'delegate', 'revoke'].includes(kind)) throw Error('Unsupported request')
    data = controls(p, s?.sequence)[kind]
  }
  if (!data) throw Error('No action selected')
  const transaction = {
    chainId: p.chainId,
    from: p.manager,
    to: p.vault,
    value: '0',
    data,
    gas: kind === 'approve' || kind === 'delegate' ? 15000000 : 1000000,
  }
  const result = { kind, policy, transaction, decoded: decodeFunctionData({ abi, data }) }
  if (kind === 'approve') result.flags = state.flags ?? []
  return result
}

export function board(env, api, preview, deployment, analysis, compose) {
  const time = () => preview?.manager.snapshot.time ?? clock()
  function read(name) {
    if (preview) return preview[name]
    const directory = env[name.toUpperCase() + '_DIR'] || env.STATE_DIR || 'state'
    try {
      return JSON.parse(readFileSync(resolve(directory, name + '.json'), 'utf8'))
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      return null
    }
  }
  return createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    )
    try {
      const path = req.url.split('?')[0]
      if (req.method === 'GET' && deployment && path === '/version.txt') {
        res.setHeader('Content-Type', 'text/plain')
        return res.end(deployment.revision + '\n')
      }
      if (req.method === 'GET' && deployment && path === '/healthz') {
        const ready = ['manager', 'pauser'].every((name) => {
          const state = read(name)
          return state?.snapshot && !state.error && Math.abs(time() - state.snapshot.time) <= 90
        })
        res.writeHead(ready ? 200 : 503, { 'Content-Type': 'text/plain' })
        return res.end(ready ? 'ok\n' : 'waiting for fresh snapshots\n')
      }
      if (req.method === 'GET' && Object.hasOwn(files, path)) {
        const [file, type] = files[path]
        res.setHeader('Content-Type', type.startsWith('text/') ? type + '; charset=utf-8' : type)
        if (file.startsWith('assets/')) res.setHeader('Cache-Control', 'public, max-age=86400')
        return res.end(readFileSync(new URL('./web/' + file, import.meta.url)))
      }
      res.setHeader('Content-Type', 'application/json')
      const quote = path.match(/^\/api\/prime\/(0x[0-9a-f]{64})$/)
      if (req.method === 'GET' && (path === '/api/state' || (quote && deployment?.appOrigin && analysis && !preview))) {
        const manager = read('manager')
        const pauser = read('pauser')
        if (
          manager &&
          pauser &&
          (!same(manager.domain.vault, pauser.domain.vault) ||
            manager.domain.chainId !== pauser.domain.chainId)
        )
          throw Error('Different observer domains')
        if (quote) {
          res.setHeader('Access-Control-Allow-Origin', deployment.appOrigin)
          const order = await analysis.primeCall(quote[1], manager, pauser)
          if (!order) return res.writeHead(404).end()
          return res.end(json({ ...order, genesis: deployment.genesis }))
        }
        const operations = manager?.proposal?.rule.ops.map(describe)
        if (deployment) {
          for (const state of [manager, pauser]) {
            if (!state) continue
            for (const key of ['history', 'queue', 'executions', 'controls', 'checkpoint', 'tail']) delete state[key]
          }
        }
        const insights = analysis ? await analysis.read(manager, pauser) : preview?.insights
        return res.end(json({ manager, pauser, operations, time: time(), preview: !!preview, deployment, insights, composer: !!compose }))
      }
      // Stateless encoder only. No signing, mutable configuration or RPC submission endpoint.
      if (
        req.method === 'POST' &&
        (req.url === '/api/prepare' || (compose && req.url === '/api/batch')) &&
        req.headers['content-type'] === 'application/json'
      ) {
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 65536) throw Error('Request too large')
          chunks.push(chunk)
        }
        const input = JSON.parse(Buffer.concat(chunks))
        if (req.url === '/api/batch') return res.end(json({ deployment, ...(await compose(input.steps)) }))
        const result = prepare(input, read('manager'), time())
        if (preview && result.transaction) return res.end(json({ preview: true, decoded: result.decoded, flags: result.flags }))
        if (deployment && result.transaction) result.deployment = deployment
        if (api && result.transaction) result.multisig = multisig(api, result.transaction)
        return res.end(json(result))
      }
      res.writeHead(404).end()
    } catch (e) {
      res.writeHead(400).end(json({ error: e.message.slice(0, 400) }))
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const preview = process.argv.includes('--preview') ? (await import('./preview.mjs')).preview() : undefined
  const api = !preview && process.env.WS_URL ? await connect(process.env.WS_URL) : undefined
  const port = Number(process.env.PORT || 8787)
  board(process.env, api, preview).listen(port, '127.0.0.1', () =>
    console.log('Board at http://127.0.0.1:' + port)
  )
}
