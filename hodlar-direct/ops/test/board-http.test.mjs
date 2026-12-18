import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { board } from '../board.mjs'
import { insights } from '../lark/insights.mjs'
import { json } from '../policy.mjs'
import { preview } from '../preview.mjs'

test('hosted board checks both observers and scopes unsigned exports to its deployment', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-test-'))
  const deployment = { network: 'Test chain', genesis: '0x' + '1'.repeat(64), revision: 'abc', model: 'test' }
  const server = board({ STATE_DIR: dir }, undefined, undefined, deployment)
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const get = (path, opts) => fetch('http://127.0.0.1:' + server.address().port + path, opts)
  const { manager, pauser } = preview()
  const write = (type, data) => writeFileSync(join(dir, type + '.json'), json(data))
  assert.equal((await (await get('/version.txt?revision=abc')).text()).trim(), 'abc')
  assert.equal((await get('/assets/GeistRegular.woff2')).headers.get('content-type'), 'font/woff2')
  assert.equal((await get('/assets/hydration.svg')).headers.get('content-type'), 'image/svg+xml')
  assert.equal((await get('/run/secrets/hodlar_openrouter')).status, 404)
  assert.equal((await get('/assets/other.woff2')).status, 404)
  write('manager', { ...manager, history: [1], executions: {}, controls: {}, checkpoint: {}, tail: [{}] })
  assert.equal((await get('/healthz')).status, 503)
  write('pauser', { snapshot: { time: 0 } })
  assert.equal((await get('/healthz')).status, 503)
  write('pauser', pauser)
  assert.equal((await get('/healthz')).status, 200)
  const state = await (await get('/api/state')).json()
  assert.deepEqual(state.deployment, deployment)
  assert.equal(state.manager.history, undefined)
  assert.equal(state.manager.controls, undefined)
  assert.equal(state.manager.checkpoint, undefined)
  assert.equal(state.manager.tail, undefined)
  const prepare = (kind) =>
    get('/api/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: json({ kind, document: manager.document }),
    })
  const exportData = await (await prepare('revoke')).json()
  assert.deepEqual(exportData.deployment, deployment)
  assert.equal(exportData.transaction.to, manager.domain.vault)
  assert.equal((await prepare('broadcast')).status, 400)
  assert.equal((await get('/api/submit', { method: 'POST' })).status, 404)
  assert.equal((await get('/manager.json')).status, 404)
})

test('Hydration gets the exact reviewed call across blocks, only while both observers still allow it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'board-call-'))
  const deployment = { genesis: '0x' + '1'.repeat(64), appOrigin: 'https://preview.example' }
  const { manager, pauser } = preview()
  manager.proposal = null
  const now = Math.floor(Date.now() / 1000)
  const write = () => {
    for (const [name, data] of Object.entries({ manager, pauser }))
      writeFileSync(join(dir, name + '.json'), json(data))
  }
  const first = {
    deadline: now + 800, policy: 'policy', expectedSequence: '33', signer: 'alice',
    vault: manager.domain.vault, call: '0x1234', hash: '0x' + '2'.repeat(64), input: '1000', output: '927',
  }
  let order = first
  const analysis = insights({}, {}, {}, async () => ({ active: true, pending: true, order }))
  const server = board({ STATE_DIR: dir }, undefined, undefined, deployment, analysis)
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const get = (path, method = 'GET') => fetch('http://127.0.0.1:' + server.address().port + path, { method })
  const path = '/api/prime/' + first.hash
  const observe = async (block) => {
    manager.snapshot.hash = 'block-' + block
    for (const state of [manager, pauser]) {
      state.snapshot.time = now
      state.snapshot.paused = 0
      state.flags = []
    }
    write()
    await analysis.update(manager, pauser)
  }
  await observe(1)
  order = { ...first, hash: '0x' + '3'.repeat(64), call: '0x5555', deadline: now + 806 }
  await observe(2)
  const response = await get(path)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('access-control-allow-origin'), deployment.appOrigin)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), {
    genesis: deployment.genesis, call: first.call, signer: first.signer,
    deadline: first.deadline, input: first.input, output: first.output, vault: first.vault,
  })
  assert.equal((await get('/api/state')).headers.has('access-control-allow-origin'), false)
  assert.equal((await get(path, 'POST')).status, 404)
  assert.equal((await get(path + '1')).status, 404)
  assert.equal((await get('/api/prime/0x' + '4'.repeat(64))).status, 404)
  pauser.flags = ['risk']
  write()
  assert.equal((await get(path)).status, 404)
  pauser.flags = []
  manager.snapshot.time = now - 100
  write()
  assert.equal((await get(path)).status, 404)
  order = { ...order, expectedSequence: '35' }
  await observe(3)
  assert.equal((await get(path)).status, 404)
  order = { ...first, deadline: now - 1 }
  await observe(4)
  assert.equal((await get(path)).status, 404)
})
