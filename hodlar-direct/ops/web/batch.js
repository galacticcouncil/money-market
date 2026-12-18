// Compose typed vault actions, rehearse them on the server and hand over one unsigned call.
const stableActions = (symbol) => [
  ['supply', 'Deposit to H' + symbol, 'Adds liquidity to the HOLLAR pool and supplies the LP shares for H' + symbol + '. No borrowing.'],
  ['swap:PRIME', 'Swap to PRIME', 'Holds PRIME in the vault without leverage.'],
  ['loop', 'Swap to PRIME + loop', 'Swaps to PRIME, then supplies it to the PRIME loop.'],
  ['swap:HOLLAR', 'Swap to HOLLAR', 'Outstanding facilitator debt is repaid first. The rest stays idle.'],
]
const exits = (symbol) => [
  ['withdraw:' + symbol, 'Withdraw to ' + symbol, 'Removes liquidity and returns ' + symbol + ' to idle funds.'],
  ['withdraw:HOLLAR', 'Withdraw to HOLLAR', 'Removes liquidity as HOLLAR. It repays outstanding facilitator debt first and the rest stays idle. Simulate to see the gain or cost at the current pool balance.'],
]
const sources = {
  USDC: { unit: 'USDC', decimals: 6, actions: stableActions('USDC') },
  USDT: { unit: 'USDT', decimals: 6, actions: stableActions('USDT') },
  PRIME: {
    unit: 'PRIME',
    decimals: 6,
    actions: [
      ['loop', 'Loop', 'Supplies PRIME and borrows HOLLAR to buy more.'],
      ['swap:HOLLAR', 'Swap to HOLLAR', 'Outstanding facilitator debt is repaid first. The rest stays idle.'],
    ],
  },
  HUSDC: { unit: 'HUSDC', decimals: 18, actions: exits('USDC') },
  HUSDT: { unit: 'HUSDT', decimals: 18, actions: exits('USDT') },
  LOOP: { actions: [['unwind', 'Unwind', 'Sells PRIME to repay HOLLAR, then returns the freed PRIME to idle funds.']] },
}
const addresses = {
  USDC: '0x0000000000000000000000000000000100000015',
  USDT: '0x0000000000000000000000000000000100000017',
  PRIME: '0x000000000000000000000000000000010000002b',
}
const solverNote = ' The batch starts the loop. The solver completes it over later blocks.'

export function toAtomic(value, decimals) {
  const clean = value.trim().replaceAll(',', '')
  if (!/^(\d+\.?\d*|\.\d+)$/.test(clean)) return null
  const [whole, part = ''] = clean.split('.')
  if (part.length > decimals) return null
  return BigInt((whole || '0') + part.padEnd(decimals, '0'))
}
export function toDecimal(n, decimals) {
  const digits = n.toString().padStart(decimals + 1, '0')
  return (digits.slice(0, -decimals) + '.' + digits.slice(-decimals)).replace(/\.?0+$/, '')
}

export function composer({ $, text, fmt, node }) {
  const steps = []
  let balances = {}
  let loop, appOrigin, sequence, result, source, action
  let running = false

  // Subtract capital already used by this batch. The simulation checks final balances.
  const free = (id) => steps.filter((s) => s.source === id)
    .reduce((n, s) => n - (toAtomic(s.request.amount ?? '0', sources[id].decimals) ?? 0n), balances[id] ?? 0n)
  // Shares refer to the whole balance, so two halves use all of it. Never exceed what is still unused.
  const share = (id, percent) => {
    const left = free(id) > 0n ? free(id) : 0n
    const part = ((balances[id] ?? 0n) * percent) / 100n
    return part < left ? part : left
  }
  const proceeds = (id) => steps.some((s) => s.request.to === id)
  const loopStaged = () => steps.some((s) => ['loop', 'unwind'].includes(s.request.kind))
  const number = (value, digits = 2) => fmt(Number(value), digits)
  const toggle = (id, message) => {
    $(id).hidden = !message
    text(id, message || '')
  }

  function configure(id) {
    action = id
    const [, , note] = sources[source].actions.find(([key]) => key === id)
    const looping = id === 'loop'
    const slider = $('slider')
    $('amountField').hidden = id === 'unwind'
    $('sliderField').hidden = !(id === 'unwind' || (looping && !loop))
    if (id === 'unwind') {
      Object.assign(slider, { min: 1, max: 100, step: 1, value: 50 })
      text('sliderLabel', 'Share to unwind')
    } else if (looping) {
      Object.assign(slider, { min: 1.1, max: 3, step: 0.1, value: 2 })
      text('sliderLabel', 'Target leverage')
    }
    text('composerNote', note + (looping && loop ? ' It joins the open loop at its existing leverage.' : '')
      + (looping || id === 'unwind' ? solverNote : ''))
    const blocked = (looping || id === 'unwind') && (loopStaged() ? 'This batch already has a loop action. Only one fits per batch.'
      : loop?.busy && 'The loop is still filling. Try again when it is idle.')
    toggle('composerError', blocked)
    $('addStep').disabled = !!blocked
    slide()
  }
  function slide() {
    const value = $('slider').value
    text('sliderValue', action === 'unwind'
      ? value + '% · about ' + number((Number(loop?.nav ?? 0) / 1e6) * value / 100) + ' PRIME'
      : Number(value).toFixed(1) + 'x')
  }
  function open(id) {
    source = id
    const config = sources[id]
    text('composerSource', id === 'LOOP' ? 'PRIME loop' : id.startsWith('H') ? 'Pool position' : 'Idle funds')
    text('composerTitle', id === 'LOOP' ? 'Manage loop' : 'Use ' + config.unit)
    const box = $('choices').querySelector('div')
    box.replaceChildren(...config.actions.map(([key, label], i) => {
      const item = node('label')
      const input = node('input')
      Object.assign(input, { type: 'radio', name: 'action', value: key, checked: i === 0 })
      input.onchange = () => configure(key)
      item.append(input, label)
      return item
    }))
    $('amount').value = ''
    if (config.unit) {
      text('unit', config.unit)
      const left = number(toDecimal(free(id) > 0n ? free(id) : 0n, config.decimals))
      const total = number(toDecimal(balances[id] ?? 0n, config.decimals))
      text('available', left === total ? left + ' available' : left + ' of ' + total + ' unused by this batch')
    }
    configure(config.actions[0][0])
    $('composer').showModal()
    if (config.unit) $('amount').focus()
  }

  const name = ({ source: from, request: r }) =>
    r.kind === 'unwind' ? 'Unwind ' + r.percent + '% of the PRIME loop'
    : r.kind === 'withdraw' ? number(r.amount) + ' ' + from + ' → ' + r.to
    : number(r.amount) + ' ' + from + ' → ' + (r.kind === 'supply' ? 'H' + r.asset
      : r.kind === 'swap' ? r.to : 'PRIME loop' + (r.leverage ? ' at ' + r.leverage + 'x' : ''))
  function outcome(step, r) {
    const { request } = step
    const cost = r.cost === null ? '' : ' · ' + (r.cost >= 0 ? 'cost $' : 'gain $') + fmt(Math.abs(r.cost)) + ' against the oracle'
    if (request.kind === 'unwind') return 'Requests ' + number(r.requested) + ' PRIME' + (r.pending ? ' · first sale submitted' : '')
    if (request.kind === 'loop') return 'Supplies ' + number(r.looped) + ' PRIME' + (r.pending ? ' · first borrow submitted' : '') + cost
    const unit = request.kind === 'supply' ? 'H' + request.asset : request.to
    return 'Receives ' + number(r.credited ?? r.received) + ' ' + unit + cost
  }
  function draw() {
    $('batch').hidden = !steps.length
    $('batchSteps').replaceChildren(...steps.map((step, i) => {
      const row = node('div', undefined, 'line')
      const label = node('span')
      label.append(node('b', i + 1 + '. ' + name(step)),
        node('small', result ? outcome(step, result.steps[i]) : 'Not simulated'))
      const remove = node('button', '✕', 'icon')
      remove.type = 'button'
      remove.setAttribute('aria-label', 'Remove action ' + (i + 1))
      remove.disabled = running
      remove.onclick = () => change(() => steps.splice(i, 1))
      row.append(label, remove)
      return row
    }))
    $('batchState').className = 'tag ' + (result ? 'ok' : '')
    text('batchState', running ? 'Simulating' : result ? 'Passed at block ' + fmt(result.block, 0) : 'Draft')
    $('simulate').disabled = $('batchClear').disabled = running
    $('simulate').className = result ? 'light' : ''
    text('simulate', running ? 'Simulating…' : result ? 'Simulate again' : 'Simulate batch')
    $('batchResult').hidden = !result
    $('batchOpen').hidden = !result || !appOrigin
    text('batchOpen', 'Copy call and open Hydration ↗')
    if (!result) return
    text('batchNote', 'Every action succeeds together or none do. Paste the copied call on the Hydration page, connect Alice and compare the hash before signing.'
      + (result.funding ? ' Includes ' + number(result.funding, 0) + ' HDX from Alice for loop fees.' : ''))
    text('batchHash', 'Call hash ' + result.hash)
    text('batchCall', result.call)
  }
  function change(edit) {
    edit()
    result = null
    toggle('batchError')
    draw()
  }

  $('slider').oninput = slide
  for (const button of document.querySelectorAll('[data-share]'))
    button.onclick = () => {
      $('amount').value = toDecimal(share(source, BigInt(button.dataset.share)), sources[source].decimals)
    }
  $('composerForm').onsubmit = (event) => {
    event.preventDefault()
    const [kind, to] = action.split(':')
    let request
    if (kind === 'unwind') request = { kind, percent: Number($('slider').value) }
    else {
      const { decimals, unit } = sources[source]
      const n = toAtomic($('amount').value, decimals)
      if (!n) return toggle('composerError', 'Enter an amount above zero with at most ' + decimals + ' decimals.')
      if (n > free(source) && !proceeds(source))
        return toggle('composerError', 'Only ' + toDecimal(free(source) > 0n ? free(source) : 0n, decimals) + ' ' + unit + ' is available.')
      const amount = toDecimal(n, decimals)
      request = kind === 'swap' ? { kind, from: source, to, amount }
        : kind === 'loop' ? { kind, from: source, amount, ...(loop ? {} : { leverage: String(Number($('slider').value)) }) }
        : { kind, asset: source.replace(/^H/, ''), ...(to ? { to } : {}), amount }
    }
    if (steps.length === 8) return toggle('composerError', 'A batch holds at most eight actions.')
    $('composer').close()
    change(() => steps.push({ source, request }))
    $('batch').scrollIntoView({ block: 'nearest' })
  }
  $('batchClear').onclick = () => change(() => steps.splice(0))
  $('simulate').onclick = async () => {
    running = true
    result = null
    toggle('batchError')
    draw()
    try {
      const response = await fetch('/api/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steps: steps.map((s) => s.request) }),
      })
      const data = await response.json()
      if (data.error) throw Error(data.error)
      result = { ...data, sequence }
    } catch (e) {
      toggle('batchError', e.message)
    } finally {
      running = false
      draw()
    }
  }
  $('batchOpen').onclick = async (event) => {
    event.preventDefault()
    try {
      await navigator.clipboard.writeText(result.call)
      text('batchOpen', 'Copied. Opening Hydration ↗')
      window.open($('batchOpen').href, '_blank', 'noopener')
    } catch {
      toggle('batchError', 'The browser blocked copying. Copy the call data below, then open ' + $('batchOpen').href)
      $('batchResult').querySelector('details').open = true
    }
  }

  return {
    open,
    can: (id) => id === 'LOOP' ? !!loop : (balances[id] ?? 0n) > 0n || proceeds(id),
    update({ snapshot, view, deployment }) {
      for (const [id, address] of Object.entries(addresses)) balances[id] = BigInt(snapshot.metrics['idle:' + address] ?? 0)
      // Keep the last reading while a new block's positions load.
      for (const { symbol, units } of view?.holdings || []) balances[symbol] = toAtomic(units, 18)
      if (view) loop = view.loop
      appOrigin = deployment?.appOrigin
      if (appOrigin) $('batchOpen').href = new URL('/submit-transaction?rpc=lark0', appOrigin).href
      if (result && result.sequence !== snapshot.sequence) {
        result = null
        toggle('batchError', 'The vault has changed since this simulation. If your batch went through, clear it. Otherwise simulate again.')
        draw()
      }
      sequence = snapshot.sequence
    },
  }
}
