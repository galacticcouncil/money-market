import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { board } from '../board.mjs'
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
  write('manager', { ...manager, history: [1], executions: {}, controls: {} })
  assert.equal((await get('/healthz')).status, 503)
  write('pauser', { snapshot: { time: 0 } })
  assert.equal((await get('/healthz')).status, 503)
  write('pauser', pauser)
  assert.equal((await get('/healthz')).status, 200)
  const state = await (await get('/api/state')).json()
  assert.deepEqual(state.deployment, deployment)
  assert.equal(state.manager.history, undefined)
  assert.equal(state.manager.controls, undefined)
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
