import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decodeFunctionData } from 'viem'
import { abi, commitment, controls, delegation, json, mandateSchema, plan, recipes, same } from './policy.mjs'
import { connect, multisig } from './hydration.mjs'

const files = {
  '/': ['index.html', 'text/html'],
  '/board.js': ['board.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
}
const clock = () => Math.floor(Date.now() / 1000)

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
      state.flags?.length ||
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
  return { kind, policy, transaction, decoded: decodeFunctionData({ abi, data }) }
}

export function board(env, api) {
  function read(name) {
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
      if (req.method === 'GET' && Object.hasOwn(files, req.url)) {
        const [file, type] = files[req.url]
        res.setHeader('Content-Type', type + '; charset=utf-8')
        return res.end(readFileSync(new URL('./web/' + file, import.meta.url)))
      }
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'GET' && req.url === '/api/state') {
        const manager = read('manager')
        const pauser = read('pauser')
        if (
          manager &&
          pauser &&
          (!same(manager.domain.vault, pauser.domain.vault) ||
            manager.domain.chainId !== pauser.domain.chainId)
        )
          throw Error('Different observer domains')
        return res.end(json({ manager, pauser, time: clock() }))
      }
      // Stateless encoder only. No signing, mutable configuration or RPC submission endpoint.
      if (
        req.method === 'POST' &&
        req.url === '/api/prepare' &&
        req.headers['content-type'] === 'application/json'
      ) {
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 65536) throw Error('Request too large')
          chunks.push(chunk)
        }
        const result = prepare(JSON.parse(Buffer.concat(chunks)), read('manager'))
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
  const api = process.env.WS_URL ? await connect(process.env.WS_URL) : undefined
  const port = Number(process.env.PORT || 8787)
  board(process.env, api).listen(port, '127.0.0.1', () => console.log('Board at http://127.0.0.1:' + port))
}
