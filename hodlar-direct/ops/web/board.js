const $ = (id) => document.getElementById(id)
const text = (id, value) => {
  $(id).textContent = value
}
const fmt = (n, digits = 2) =>
  n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
const usd = (raw) => '$' + fmt(Number(raw) / 1e18)
const short = (address) => address.slice(0, 7) + '…' + address.slice(-5)
const pretty = (value) => JSON.stringify(value, null, 2)
const tag = (id, label, ok) => {
  text(id, label)
  $(id).className = 'tag ' + (ok ? 'ok' : 'warn')
}
function node(type, message, cls) {
  const el = document.createElement(type)
  if (message !== undefined) el.textContent = message
  if (cls) el.className = cls
  return el
}
function line(where, label, value, note, i) {
  const row = node('div', undefined, 'line')
  const name = node('span')
  if (i !== undefined) name.append(node('i', undefined, 'symbol s' + i))
  name.append(node('b', label))
  if (note) name.append(node('small', note))
  row.append(name, typeof value === 'string' ? node('span', value) : value)
  $(where).append(row)
}

let board,
  payload,
  edited = false
function warn(message) {
  $('warnings').append(node('p', message, 'notice'))
}

function loadDraft() {
  $('editor').value = pretty(board.document)
  edited = false
  drawRules()
  text('preview', '')
}
function drawRules() {
  const draft = JSON.parse($('editor').value)
  $('rules').replaceChildren()
  draft.rules.forEach((rule, i) => {
    const label = node('label')
    const cb = node('input')
    cb.type = 'checkbox'
    cb.checked = rule.automatic
    cb.onchange = () => {
      draft.rules[i].automatic = cb.checked
      $('editor').value = pretty(draft)
      text('preview', 'Draft changed. Validate before adoption.')
      edited = true
    }
    label.append(cb, ' Automatic')
    line('rules', rule.id + ' · ' + rule.ops.map((o) => o.action).join(' → '), label, rule.rationale)
  })
}

async function refresh() {
  const response = await fetch('/api/state')
  const { manager: m, pauser: p, operations, time, error, preview, deployment } = await response.json()
  $('warnings').replaceChildren()
  if (error) throw Error(error)
  if (deployment) {
    text('network', deployment.network)
    warn('Testnet only · Verify the Lark genesis in your signing app. This chain uses the mainnet chain ID.')
  }
  const s = m?.snapshot || p?.snapshot
  if (m?.error) warn('Manager · ' + m.error)
  if (p?.error) warn('Pauser · ' + p.error)
  if (!s) return warn('Waiting for bot snapshots. Check the observer processes and state directory.')
  const previous = board?.policy
  board = m
  const domain = (m || p).domain
  const stale = Math.abs(time - s.time) > 90
  if (stale)
    warn('Old snapshot · ' + new Date(s.time * 1000).toUTCString() + '. Signing exports are restricted.')
  if (preview)
    warn(
      'Preview with simulated balances. Inspect the proposal and edit the mandate. Transaction exports are disabled.'
    )
  if (!preview && m && !m.broadcast)
    warn('Manager is in proposal-only mode. Automatic transactions are disabled.')
  if (!preview && !p?.broadcast) warn('Pauser is not broadcasting. A human must submit any pause.')
  for (const f of p?.flags || []) warn('Pauser · ' + f.reason)
  for (const f of m?.flags || []) warn('Manager · ' + f.reason)
  if (s.paused)
    warn('Paused · ' + ['Deposits', 'Claims', 'Batches'].filter((_, i) => s.paused & (1 << i)).join(', '))
  const chain = deployment ? deployment.network + ' · ' : 'Hydration · '
  text('network', preview ? 'Offline preview' : chain + domain.chainId)
  text('block', (deployment?.finalized ? 'Finalized block ' : 'Block ') + s.block.toLocaleString('en-US'))
  text('footer', 'Vault ' + domain.vault + '   ·   View at ' + new Date(s.time * 1000).toUTCString())
  text('nav', usd(s.nav))
  text('assets', usd(s.assets) + ' gross assets')
  text('backing', BigInt(s.metrics.obligations) === 0n ? '—' : fmt(Number(s.metrics.backingBps) / 100) + '%')
  text('surplus', usd(s.surplus) + ' surplus')
  text('owed', usd(s.metrics.obligations))
  text('queued', usd(s.queued) + ' in queue')
  text('price', fmt(Number(s.price) / 1e18, 6))
  text('apr', fmt(Number(s.apr) / 100) + '% fixed APR')
  $('allocation').replaceChildren()
  line('allocation', 'BIL', usd(s.bil), fmt(Number(s.locked) / 1e18) + ' shares pending redemption', 0)
  line('allocation', 'Idle funds', usd(s.idle), usd(s.metrics.idleHollar) + ' in HOLLAR', 1)
  s.positions
    .filter((pos) => pos.id)
    .forEach((pos, i) => {
      const health =
        BigInt(pos.health) > 10n ** 40n ? 'No debt' : 'Health ' + fmt(Number(pos.health) / 1e18, 3)
      line('allocation', pos.kind + ' #' + pos.id, usd(pos.value), short(pos.account) + ' · ' + health, i + 2)
    })
  text('debt', usd(s.metrics.debt) + ' / ' + usd(s.capacity))
  $('bucket').value = Number(s.metrics.debt) / Math.max(Number(s.capacity), 1)
  text('room', usd(s.metrics.room) + ' remaining mint capacity')
  const recent = p?.snapshot && Math.abs(time - p.snapshot.time) <= 90 && !p.error
  tag('watch', !recent ? 'Offline or stale' : p.broadcast ? 'Monitoring' : 'Dry run', recent && p.broadcast)
  $('pauses').replaceChildren()
  for (const [i, name] of ['Deposits', 'Claims', 'Batches'].entries())
    line('pauses', name, s.paused & (1 << i) ? 'Paused' : 'Open')
  text(
    'incident',
    p?.snapshot
      ? 'Pauser NAV ' + usd(p.snapshot.nav) + ' · block ' + p.snapshot.block
      : 'Awaiting independent readings'
  )
  text('alerts', pretty(p?.incident || (p?.flags?.length && p.flags) || 'No incidents recorded'))
  const q = m?.proposal
  const expired = q && time >= q.deadline
  const box = $('suggestion')
  box.replaceChildren()
  $('review').hidden = !q || expired || stale || !!m.error
  tag(
    'mode',
    q ? (expired ? 'Expired' : q.authorized && m.broadcast ? 'Delegated' : 'Multisig') : 'Waiting',
    !!q && !expired
  )
  if (q) {
    box.append(node('h3', q.rule.id), node('p', q.reason), node('small', 'Source · ' + q.source))
    for (const { label, value, note } of operations)
      line('suggestion', label, value, note?.replace(/0x[0-9a-f]{40}/gi, short))
    box.append(
      node('p', 'Strategy ' + q.rule.strategyId + ' · expires ' + new Date(q.deadline * 1000).toUTCString())
    )
  } else {
    box.append(
      node('h3', 'No pending action'),
      node('p', 'The agent checks each rule, waits for its cooldown and simulates the transaction.')
    )
  }
  if (m?.document) {
    box.append(node('p', 'Market conditions met', 'conditions'))
    for (const rule of m.document.rules) {
      const count = rule.when.filter(({ metric, comparison, value }) => {
        const n = s.metrics[metric]
        return (
          n !== undefined && (comparison === 'gte' ? BigInt(n) >= BigInt(value) : BigInt(n) <= BigInt(value))
        )
      }).length
      const met = count === rule.when.length
      line(
        'suggestion',
        rule.id,
        node('span', count + ' of ' + rule.when.length, 'tag ' + (met ? 'ok' : '')),
        'Strategy ' + rule.strategyId + ' · ' + (rule.automatic ? 'Automatic requested' : 'Multisig')
      )
    }
  }
  $('history').replaceChildren()
  for (const b of m?.activity || p?.activity || [])
    line(
      'history',
      b.actions.join(' → '),
      short(b.tx),
      'Block ' + b.block + ' · strategy ' + b.strategyId + ' · ' + short(b.caller)
    )
  if (!$('history').childElementCount) text('history', 'No observed executions.')
  if (!m?.document || !m.snapshot)
    return warn('Manager snapshot unavailable. Strategy editing requires a manager policy.')
  const matched = s.mandate === m.policy
  tag('policyStatus', matched ? 'Adopted' : 'Awaiting adoption', matched)
  text('title', m.document.title)
  text(
    'summary',
    m.document.rules.length +
      ' recipes · ' +
      m.document.rules.filter((r) => r.automatic).length +
      ' marked automatic'
  )
  $('roles').replaceChildren()
  if (deployment) line('roles', 'Testnet genesis', deployment.genesis)
  line('roles', 'Manager', m.manager)
  line('roles', 'Operator', m.operator)
  line('roles', 'Mandate', s.mandate)
  line('roles', 'Strategy IDs', s.scope.strategyIds.join(', ') || 'None')
  line('roles', 'Allowed operations', m.grantedActions?.join(', ') || 'None')
  line('roles', 'Recipe digest', s.scope.recipes || 'None')
  if (!edited && previous !== m.policy) loadDraft()
}

function download(name, value) {
  const url = URL.createObjectURL(new Blob([pretty(value)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.download = name
  link.href = url
  link.click()
  URL.revokeObjectURL(url)
}
async function prepare(kind) {
  if (!board?.document) throw Error('Manager policy unavailable')
  const document = ['approve', 'revoke'].includes(kind) ? board.document : JSON.parse($('editor').value)
  const res = await fetch('/api/prepare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, document, id: board.proposal?.id }),
  })
  const result = await res.json()
  if (result.error) throw Error(result.error)
  if (kind === 'review') {
    text('preview', pretty({ policy: result.policy, scope: result.scope }))
    drawRules()
    return result.document
  }
  payload = result
  $('save').hidden = $('copy').hidden = !!result.preview
  text('txTitle', result.preview ? 'Preview only' : 'Unsigned transaction')
  $('signNote').hidden = !!result.preview
  text('operation', result.decoded.functionName)
  text('payload', pretty(result))
  text('copy', result.multisig ? 'Copy SCALE call' : 'Copy EVM calldata')
  $('transaction').showModal()
}
const report = (e) => {
  text('preview', e.message)
  warn(e.message)
}
for (const tab of document.querySelectorAll('[data-tab]'))
  tab.onclick = () => {
    for (const section of document.querySelectorAll('main section'))
      section.hidden = section.id !== tab.dataset.tab
    for (const b of document.querySelectorAll('nav button'))
      b.setAttribute('aria-pressed', String(b.dataset.tab === tab.dataset.tab))
  }
for (const button of document.querySelectorAll('[data-kind]'))
  button.onclick = () => prepare(button.dataset.kind).catch(report)
$('reload').onclick = () => {
  if (board?.document) loadDraft()
}
$('editor').oninput = () => {
  edited = true
  $('rules').replaceChildren()
  text('preview', 'Validate to refresh the rule list.')
}
$('validate').onclick = () => prepare('review').catch(report)
$('download').onclick = () =>
  prepare('review')
    .then((v) => download('mandate.json', v))
    .catch(report)
$('review').onclick = () => prepare('approve').catch(report)
$('save').onclick = () => download(payload.kind + '.json', payload)
$('copy').onclick = () =>
  navigator.clipboard
    .writeText(payload.multisig?.call || payload.transaction.data)
    .then(() => text('copy', 'Copied'))
    .catch(() => text('copy', 'Use JSON download'))
$('refresh').onclick = () => refresh().catch(report)
$('refresh').click()
setInterval(() => refresh().catch(report), 15000)
