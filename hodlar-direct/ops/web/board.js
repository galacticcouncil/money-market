import { composer } from './batch.js'

const $ = (id) => document.getElementById(id)
const text = (id, value) => {
  $(id).textContent = value
}
const fmt = (n, digits = 2) =>
  n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
const usd = (raw) => '$' + fmt(Number(raw) / 1e18)
const short = (address) => address.slice(0, 7) + '…' + address.slice(-5)
const pretty = (value) => JSON.stringify(value, null, 2)
const pauseNames = (bits) => ['Deposits', 'Claims', 'Batches'].filter((_, i) => bits & (1 << i)).join(', ')
const reviewWarning = (flags) => 'Manual review required · ' + flags.map((flag) => flag.reason).join(' · ')

function theme(mode) {
  document.documentElement.dataset.theme = mode
  const label = mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
  $('theme').setAttribute('aria-label', label)
  $('theme').title = label
}
try {
  if (localStorage.getItem('hodlar-theme') === 'light') theme('light')
} catch {
  // Storage may be disabled in a private browser.
}
$('theme').onclick = () => {
  const mode = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
  theme(mode)
  try {
    localStorage.setItem('hodlar-theme', mode)
  } catch {
    // Keep the theme for this page only.
  }
}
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
  const detail = typeof value === 'string' ? node('span', value) : value
  if (where === 'pauses') detail.className = 'tag ' + (value === 'Paused' ? 'warn' : 'ok')
  row.append(name, detail)
  $(where).append(row)
  return row
}
// Turn a portfolio row into a button that opens its available actions.
function pick(row, id, onclick, expanded) {
  const button = node('button', undefined, 'line pick')
  button.type = 'button'
  button.dataset.pick = id
  if (expanded !== undefined) button.setAttribute('aria-expanded', String(expanded))
  button.append(...row.childNodes)
  button.onclick = onclick
  row.replaceWith(button)
  return button
}
const compose = composer({ $, text, fmt, node })
let idleOpen = true

let board,
  payload,
  edited = false
const multisigNotice = $('signNote').textContent
function warn(message, kind = 'notice') {
  $('warnings').append(node('p', message, kind))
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
    cb.setAttribute('aria-label', 'Automatic execution for ' + rule.id)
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
  $('reviewSpot').hidden = true
  const response = await fetch('/api/state')
  const { manager: m, pauser: p, operations, time, error, preview, deployment, insights, composer: editable } = await response.json()
  $('warnings').replaceChildren()
  if (error) throw Error(error)
  if (deployment) {
    text('network', deployment.network)
    warn('Testnet only · Lark shares the mainnet chain ID. Check the genesis hash before signing.', 'info')
  }
  const s = m?.snapshot || p?.snapshot
  if (m?.error) warn('Manager · ' + m.error)
  if (p?.error) warn('Pauser · ' + p.error)
  if (p?.blind) warn('Valuation unavailable since ' + new Date(p.blind.since * 1000).toUTCString() +
    ' · attempts ' + p.blind.attempts)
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
  const limits = []
  if (!preview && m && !m.broadcast) limits.push('Manager proposes only')
  if (!preview && !p?.broadcast) limits.push('Pauses require manual submission')
  if (limits.length) warn(limits.join(' · '), 'limits')
  for (const f of p?.flags || []) {
    const held = p.holds?.[f.reason]
    warn('Pauser · ' + f.reason + (held ? ' · held after unpause · ' + pauseNames(held) : ''))
  }
  for (const f of m?.flags || []) warn('Manager · ' + f.reason)
  $('vaultStatus').hidden = false
  tag('vaultStatus', s.paused === 7 ? 'Paused' : s.paused ? 'Partially paused' : 'Open', !s.paused)
  if (s.paused && s.paused !== 7)
    warn('Paused · ' + pauseNames(s.paused))
  const chain = deployment ? deployment.network + ' · ' : 'Hydration · '
  text('network', preview ? 'Offline preview' : chain + domain.chainId)
  $('network').classList.toggle('connected', !preview && !stale && !m?.error && !p?.error)
  $('copyVault').disabled = false
  $('copyVault').title = domain.vault
  text('vault', short(domain.vault))
  $('copyVault').onclick = async () => {
    try {
      await navigator.clipboard.writeText(domain.vault)
      text('vault', 'Copied')
      setTimeout(() => text('vault', short(domain.vault)), 1500)
    } catch {
      warn('Copy the full vault address from the footer.')
    }
  }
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
  const view = !stale && !m?.error && insights?.hash === s.hash ? insights : null
  const direct = view?.direct
  text('boardKind', direct?.active ? 'Manager board' : 'Manager multisig')
  if (direct?.active) warn('Alice is a public Lark test account with solo manager access.', 'limits')
  const y = view?.stats
  $('performance').hidden = !deployment && !y
  const rate = (value) => (value === null || value === undefined ? '—' : fmt(value * 100) + '%')
  const holder = Math.expm1(Number(s.apr) / 10000)
  const margin = y ? y.effective - holder : null
  text('currentApy', y ? rate(y.current) : '—')
  text('effectiveApy', y ? rate(y.effective) : '—')
  text('holderApy', rate(holder))
  text('yieldMargin', y ? (margin > 0 ? '+' : margin < 0 ? '−' : '') + fmt(Math.abs(margin) * 100) + ' pp' : '—')
  $('yieldMargin').className = margin > 0 ? 'positive' : margin < 0 ? 'negative' : ''
  text('tradeResult', y ? (y.results < 0 ? '−$' : '+$') + fmt(Math.abs(y.results)) + ' from ' + y.trades + ' trades, 365 days' : 'Awaiting rates')
  $('yieldRows').replaceChildren()
  for (const r of y?.rows || [])
    if (Math.abs(r.value) >= 1)
      line('yieldRows', r.name, rate(r.apy), '$' + fmt(r.value) + ' · ' + fmt((r.value / y.nav) * 100, 1) + '% of NAV · ' + r.basis)
  const focused = document.activeElement?.dataset?.pick
  $('allocation').replaceChildren()
  if (editable) compose.update({ snapshot: s, view, deployment })
  text('allocationHint', editable ? 'Select an asset to act on it' : 'USD equivalent')
  const choose = (row, id) => editable && compose.can(id) && pick(row, id, () => compose.open(id))
  line('allocation', 'BIL', usd(s.bil), fmt(Number(s.locked) / 1e18) + ' shares pending redemption', 0)
  const idle = line('allocation', 'Idle funds', usd(s.idle), editable ? 'USDC, USDT, PRIME and HOLLAR' : usd(s.metrics.idleHollar) + ' in HOLLAR', 1)
  if (editable) {
    const nested = node('div', undefined, 'nested')
    nested.id = 'idleAssets'
    nested.hidden = !idleOpen
    $('allocation').append(nested)
    const header = pick(idle, 'idle', () => {
      idleOpen = !idleOpen
      nested.hidden = !idleOpen
      header.setAttribute('aria-expanded', String(idleOpen))
    }, idleOpen)
    header.setAttribute('aria-controls', nested.id)
    for (const [symbol, address] of [['USDC', '15'], ['USDT', '17'], ['PRIME', '2b']])
      choose(line(nested.id, symbol, fmt(Number(s.metrics['idle:0x' + '1'.padStart(32, '0') + address.padStart(8, '0')] ?? 0) / 1e6)), symbol)
    line(nested.id, 'HOLLAR', fmt(Number(s.metrics.idleHollar) / 1e18))
  } else if (Number(direct?.held) > 0) line('allocation', 'PRIME', direct.held, 'Vault units included in idle funds')
  for (const { symbol, units } of view?.holdings || []) {
    if (Number(units) > 0) choose(line('allocation', symbol, fmt(Number(units), 4), 'Units held in account #2'), symbol)
  }
  s.positions
    .filter((pos) => pos.id)
    .forEach((pos, i) => {
      const health =
        BigInt(pos.health) > 10n ** 40n ? 'No debt' : 'Health ' + fmt(Number(pos.health) / 1e18, 3)
      const loop = pos.kind === 'Looper' && view?.loop
      const row = line('allocation', pos.kind === 'Looper' ? 'PRIME loop' : pos.kind + ' #' + pos.id, usd(pos.value),
        pos.kind === 'Looper' && BigInt(pos.account) === 0n ? 'Not opened'
          : short(pos.account) + ' · ' + health + (loop ? ' · ' + fmt(Number(loop.leverage) / 1e18) + 'x · ' + loop.state : ''), i + 2)
      if (loop && Number(loop.nav) > 0) choose(row, 'LOOP')
    })
  if (focused) document.querySelector('[data-pick="' + focused + '"]')?.focus()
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
  const alerts = p?.incident || (p?.flags?.length && p.flags)
  text('alerts', alerts ? pretty(alerts) : 'No incidents recorded.')
  const q = m?.proposal
  const clear = !q && !s.paused && recent && !p.flags?.length && !m?.flags?.length
  const spot = clear && direct?.active && direct.order?.deadline > time && direct.order
  const advice = clear && !direct?.pending && view?.advice
  if ($('transaction').open && payload?.kind === 'lark-alice-prime' &&
    (!spot || payload.deadline <= time || spot.policy !== payload.policy ||
      spot.expectedSequence !== payload.expectedSequence)) {
    $('transaction').close()
    warn('The PRIME quote expired or became unavailable. Review a fresh quote before signing.')
  }
  text('agentTitle', direct?.pending ? 'Proposed allocation' : advice ? 'Agent recommendation' : 'Agent proposal')
  const expired = q && time >= q.deadline
  const box = $('suggestion')
  box.replaceChildren()
  $('review').hidden = !q || expired || stale || !!m.error
  tag(
    'mode',
    q ? (expired ? 'Expired' : q.authorized && m.broadcast && !m.flags?.length ? 'Delegated' : 'Multisig') : 'Waiting',
    !!q && !expired
  )
  if (q) {
    if (m.flags?.length) box.append(node('p', reviewWarning(m.flags), 'notice'))
    box.append(node('h3', q.rule.id), node('p', q.reason), node('small', 'Source · ' + q.source))
    for (const { label, value, note } of operations)
      line('suggestion', label, value, note?.replace(/0x[0-9a-f]{40}/gi, short))
    box.append(
      node('p', 'Strategy ' + q.rule.strategyId + ' · expires ' + new Date(q.deadline * 1000).toUTCString())
    )
  } else if (spot) {
    tag('mode', 'Alice approval', false)
    box.append(node('h3', 'Buy PRIME'), node('p', 'Hold PRIME in the vault. No borrowing, looping or automatic execution.'))
    line('suggestion', 'Spend', fmt(Number(spot.input)) + ' USDC')
    line('suggestion', 'Simulated receipt', spot.output + ' PRIME')
    line('suggestion', 'Oracle floor now', spot.floor + ' PRIME')
    line('suggestion', 'Estimated entry cost', '$' + fmt(Number(spot.cost)), 'Compared with the oracle')
    box.append(node('small', 'The vault recalculates the floor at execution, ' + spot.bps +
      ' bps below the oracle quote. Network fees are separate.'))
    $('reviewSpot').hidden = false
    $('reviewSpot').onclick = () => reviewSpot(spot, deployment).catch(report)
  } else if (direct?.pending) {
    tag('mode', 'Waiting', false)
    box.append(node('h3', 'Buy PRIME'), node('p', 'Waiting for clear risk checks and a successful swap simulation.'))
  } else if (advice) {
    tag('mode', 'Advisory only', false)
    box.append(node('h3', 'Allocate idle stablecoins'), node('p', advice.rationale))
    for (const row of advice.balances)
      line('suggestion', row.symbol + ' → ' + row.target, fmt(Number(row.amount), 2) + ' ' + row.symbol)
    box.append(
      node('small', 'Strategy review · ' + advice.source + ' · Amounts calculated locally', 'model'),
      node('p', 'Board review required. This suggestion has no transaction attached.', 'allocation-terms')
    )
  } else {
    const reason = s.paused & 4
      ? 'Management batches are paused.'
      : !s.isManager
      ? 'The multisig is awaiting its manager role.'
      : m?.policy !== s.mandate
      ? 'The current strategy is awaiting board adoption.'
      : 'The agent checks conditions, cooldowns and transaction simulations.'
    box.append(node('h3', 'No pending action'), node('p', reason))
    if (deployment?.model) box.append(node('small', 'Configured model · ' + deployment.model, 'model'))
  }
  if (m?.document && !advice && !direct?.pending) {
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
  line('roles', 'Manager multisig', m.manager, s.isManager ? 'Active' : 'Inactive')
  if (direct) line('roles', 'Lark Alice', direct.manager, direct.active ? 'Solo manager' : 'Inactive')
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
  $('openApp').hidden = true
  $('openApp').removeAttribute('href')
  $('save').hidden = $('copy').hidden = !!result.preview
  text('txTitle', result.preview ? 'Preview only' : 'Unsigned transaction')
  const warning = result.flags?.length ? reviewWarning(result.flags) : ''
  $('signNote').hidden = !!result.preview && !warning
  text('signNote', [warning, !result.preview && multisigNotice].filter(Boolean).join(' · '))
  text('operation', result.decoded.functionName)
  text('payload', pretty(result))
  text('copy', result.multisig ? 'Copy SCALE call' : 'Copy EVM calldata')
  $('transaction').showModal()
}
async function reviewSpot(previous, deployment) {
  const data = await (await fetch('/api/state')).json()
  const order = data.insights?.direct?.order
  if (!order || order.policy !== previous.policy || order.expectedSequence !== previous.expectedSequence ||
    data.deployment?.genesis !== deployment.genesis || data.deployment?.revision !== deployment.revision ||
    data.insights.hash !== data.manager.snapshot.hash || order.deadline <= Date.now() / 1000)
    throw Error('Proposal unavailable. Refresh the board and check the current quote.')
  payload = { kind: 'lark-alice-prime', deployment, ...order }
  text('txTitle', 'Unsigned Lark 0 call · Alice only')
  text('operation', order.input + ' USDC → ' + order.output + ' PRIME')
  text('signNote', 'Review the native utility.batchAll call. It sets a one-use mandate, buys PRIME, then clears the mandate. ' +
    'No loop or delegation. The output is simulated. The oracle floor changes at execution. Expires ' +
    new Date(order.deadline * 1000).toUTCString() + '. Connect Alice in Hydration to review and sign on Lark 0.')
  const app = new URL('/submit-transaction', deployment.appOrigin)
  app.searchParams.set('rpc', 'lark0')
  app.hash = 'hodlar=' + order.hash
  $('openApp').href = app.href
  $('openApp').hidden = false
  text('payload', pretty(payload))
  text('copy', 'Copy SCALE call')
  $('save').hidden = $('copy').hidden = $('signNote').hidden = false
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
    .writeText(payload.call || payload.multisig?.call || payload.transaction.data)
    .then(() => text('copy', 'Copied'))
    .catch(() => text('copy', 'Use JSON download'))
async function update() {
  if ($('refresh').disabled) return
  $('refresh').disabled = true
  try {
    await refresh()
  } catch (e) {
    if ($('transaction').open && payload?.kind === 'lark-alice-prime') $('transaction').close()
    $('network').classList.remove('connected')
    $('warnings').replaceChildren()
    warn('Could not refresh the board. ' + e.message)
  } finally {
    $('refresh').disabled = false
  }
}
$('refresh').onclick = update
$('refresh').click()
setInterval(update, 15000)
