// Fixed public testnet with ephemeral snapshots and no transaction signers.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiPromise, WsProvider } from '@polkadot/api'
import { createPublicClient, http, keccak256 } from 'viem'
import { board } from '../board.mjs'
import { run } from '../bot.mjs'
import { examples } from '../examples.mjs'
import { batches } from './batch.mjs'
import { insights } from './insights.mjs'
import { yields } from './yields.mjs'
import { directReview, primePermission } from './prime.mjs'

const deployment = {
  network: 'Lark 0',
  finalized: true,
  appOrigin: 'https://deploy-preview-4237--edge-hydra-app.netlify.app',
  genesis: '0x781592e5a5fb24aa0662137f3675d78f6d214580c751f1ec02d0816ed0288269',
  revision: process.env.REVISION || 'local',
}
const params = {
  vault: '0x40cca3da6cead6dada9e9ffc4c06e9039791876a',
  manager: '0x6DC8a45935BE7217C215df970386409f6Fd915A9',
  operator: '0x804483b4cF9FF800D9817cD62c3acC6dFBE2e920',
  block: 27631,
}
const blockHash = '0x0c8ad26ac1767dd7f421c42d1a3da9c71ced6ff6c4e4b83d6a336615a5fb2653'
const proxyHash = '0x1830a9f72b1e550489db3d507f3d0d64a72d202d754840c34fceaa4e6dacbdca'
const rpc = 'https://node0.lark.hydration.cloud'
const client = createPublicClient({ transport: http(rpc, { timeout: 10000, retryCount: 1 }) })
const api = await ApiPromise.create({
  provider: new WsProvider('wss://node0.lark.hydration.cloud'),
  noInitWarn: true,
  throwOnConnect: true,
})

async function verify() {
  const [httpGenesis, wsGenesis, block, code] = await Promise.all([
    client.request({ method: 'chain_getBlockHash', params: [0] }),
    api.rpc.chain.getBlockHash(0),
    api.rpc.chain.getBlockHash(params.block),
    client.getCode({ address: params.vault }),
  ])
  if (
    httpGenesis !== deployment.genesis ||
    wsGenesis.toHex() !== deployment.genesis ||
    block.toHex() !== blockHash ||
    !code ||
    keccak256(code) !== proxyHash
  )
    throw Error('Unexpected Lark chain or vault')
}

await verify()
// Stop serving if the fork is replaced or verification stalls.
let verifiedAt = Date.now()
setInterval(() => {
  if (Date.now() - verifiedAt > 90000) process.exit(1)
}, 10000)
setInterval(async () => {
  try {
    await verify()
    verifiedAt = Date.now()
  } catch {
    console.error('Cannot verify Lark 0 deployment')
    process.exit(1)
  }
}, 30000)

const dir = mkdtempSync(join(tmpdir(), 'hodlar-'))
const { risk, mandate } = examples(params)
// Observer exception for one exact test batch. No operator authority is added.
risk.permissions.push(primePermission)
const file = (name, data) => {
  const path = join(dir, name + '.json')
  writeFileSync(path, JSON.stringify(data), { flag: 'wx' })
  return path
}
// Only the manager reads the inference secret. Never pass the process environment to a bot.
const options = {
  RPC_URL: rpc,
  STATE_DIR: dir,
  // Allow for Lark finality, but never extend the board's 90-second freshness window.
  RISK_FILE: file('risk', { ...risk, maxAgeSeconds: 90 }),
  MANDATE_FILE: file('mandate', mandate),
}
const manager = { ...options }
if (process.env.INFERENCE_MODEL) {
  const token = readFileSync('/run/secrets/hodlar_openrouter', 'utf8').trim()
  if (!token || /\s/.test(token)) throw Error('Invalid HODLAR inference secret')
  deployment.model = process.env.INFERENCE_MODEL
  Object.assign(manager, {
    INFERENCE_URL: 'https://openrouter.ai/api/v1/chat/completions',
    INFERENCE_MODEL: deployment.model,
    INFERENCE_TOKEN: token,
    INFERENCE_TIMEOUT_MS: '30000',
    INFERENCE_REASONING_EFFORT: 'none',
  })
}
const review = directReview(api, client, { ...params, sequence: 32 })
const analysis = insights(client, risk, manager, review, yields(client, { vault: params.vault, start: params.block }))
const snapshot = name => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'))
// Never trigger a model call from a public HTTP request or block the risk observers.
setInterval(async () => {
  try {
    await analysis.update(snapshot('manager'), snapshot('pauser'))
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Board analytics unavailable')
  }
}, 750)
const server = board({ STATE_DIR: dir }, api, undefined, deployment, analysis, batches(api, client, params))
server.requestTimeout = 15000
server.headersTimeout = 10000
server.listen(Number(process.env.PORT || 8080), process.env.HOST || '0.0.0.0')
const mode = { finalized: deployment.finalized }
await Promise.all([run('manager', manager, mode), run('pauser', options, mode)])
