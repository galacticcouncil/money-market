// Forward-looking pool APY from each strategy's current rate, and the same after realised trading results.
import { createPublicClient, formatUnits, http, parseAbi, parseEventLogs, zeroAddress } from 'viem'
import { feeds, hollar, oracle } from '../hydration.mjs'
import { abi, same } from '../policy.mjs'
import { pools, tokens } from './batch.mjs'

const YEAR = 365 * 86400
const WEEK = 7 * 86400
const RAY = 10n ** 27n
// Stableswap pool accounts (pallet-derived, identical on mainnet and Lark), as their EVM addresses.
const poolAccounts = { USDC: '0x1a79ce2fc7f18b321b50f95a81ecce667ceb525c', USDT: '0x75c0a1e1253aa29fbe635e37b334314b07b5caf7' }
const market = '0x1b02e051683b5cfac5929c25e84adb26ecf87b38'
const bilVault = '0x6a21891db0940491603f3cca0a9f4dba4c6e810c'
const read = parseAbi([
  'function getAssetPrice(address) view returns (uint256)',
  'function convertToAssets(uint256) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function collateral() view returns (uint256)',
  'function debt() view returns (uint256)',
  'function getReserveData(address) view returns ((uint256 configuration,uint128 liquidityIndex,uint128 currentLiquidityRate,uint128 variableBorrowIndex,uint128 currentVariableBorrowRate,uint128 currentStableBorrowRate,uint40 lastUpdateTimestamp,uint16 id,address aTokenAddress,address stableDebtTokenAddress,address variableDebtTokenAddress,address interestRateStrategyAddress,uint128 accruedToTreasury,uint128 unbacked,uint128 isolationModeTotalDebt))',
  'event LooperOpened(uint256 indexed id, uint256 tokenId, address account)',
  'event RungSubmitted(uint8 kind, uint64 nonce, uint256 amountIn, uint256 minOut)',
  'event RungFilled(uint8 kind, uint64 nonce, uint256 amountOut)',
])
const aPrime = '0x4c892a298a9c6b4ced988b3d6e9cf93333aadcf7'
const TRADES = [6, 7, 8] // Swap, AddLiquidity, RemoveLiquidity
const usd = (n, price, decimals) => Number(formatUnits(n * price, decimals + 8))
const ray = (n) => Number(n) / Number(RAY)
// Annualise a growth ratio over `seconds`, compounding.
export const annualise = (ratio, seconds) => (seconds > 0 && ratio > 0 ? Math.expm1((Math.log(ratio) * YEAR) / seconds) : null)

// The block at or just after `time`, by bisection on timestamps.
// Start a few weeks back: public mainnet nodes prune old EVM blocks.
async function blockAt(client, time) {
  let high = await client.getBlockNumber()
  let low = high > 300000n ? high - 300000n : 1n
  const stamp = async (n) => Number((await client.getBlock({ blockNumber: n })).timestamp)
  if ((await stamp(low)) >= time) return low
  while (high - low > 1n) {
    const mid = (low + high) / 2n
    if ((await stamp(mid)) < time) low = mid
    else high = mid
  }
  return high
}

// Weighted current APY from rates, plus realised entry and exit results.
export function combine(rows, nav, results) {
  const total = Number(formatUnits(nav, 18))
  if (total <= 0) return null
  const income = rows.reduce((n, r) => n + r.value * (r.apy ?? 0), 0)
  const current = income / total
  return { current, effective: current + results / total, rows, results, nav: total }
}

export async function windowLogs(client, vault, loops, from, to) {
  const range = { fromBlock: BigInt(from), toBlock: BigInt(to) }
  const logs = await client.getLogs({ address: [vault, ...loops], ...range })
  const opened = parseEventLogs({ abi: read, eventName: 'LooperOpened', logs, strict: false })
    .filter((e) => same(e.address, vault) && !loops.has(e.args.account.toLowerCase()))
    .map((e) => e.args.account.toLowerCase())
  for (const account of opened) loops.add(account)
  if (!opened.length) return logs
  const more = await client.getLogs({ address: opened, ...range })
  return [...logs, ...more].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)
}

/// Trailing growth and market rates change slowly, so cache them. Trading results update every block.
export function yields(client, { vault, start }, mainnetUrl = 'https://rpc.hydradx.cloud') {
  const mainnet = createPublicClient({ transport: http(mainnetUrl, { timeout: 15000, retryCount: 1 }) })
  const cache = new Map()
  const once = (key, ttl, fn) => {
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < ttl) return hit.value
    const value = fn().catch((e) => {
      cache.delete(key)
      throw e
    })
    cache.set(key, { at: Date.now(), value })
    return value
  }
  // Trailing seven-day growth of a value read at two blocks.
  const trailing = (c, readAt) => async () => {
    const head = await c.getBlock()
    const then = await blockAt(c, Number(head.timestamp) - WEEK)
    const begin = Number((await c.getBlock({ blockNumber: then })).timestamp)
    const [a, b] = await Promise.all([readAt(then), readAt(head.number)])
    return { apy: annualise(Number(b) / Number(a), Number(head.timestamp) - begin), days: (Number(head.timestamp) - begin) / 86400 }
  }
  const primeYield = () => once('prime', 1800000, trailing(mainnet, (blockNumber) =>
    mainnet.readContract({ address: oracle, abi: read, functionName: 'getAssetPrice', args: [tokens.PRIME.key], blockNumber })))
  const bilYield = () => once('bil', 1800000, trailing(client, (blockNumber) =>
    client.readContract({ address: bilVault, abi: read, functionName: 'convertToAssets', args: [10n ** 18n], blockNumber })))
  const reserve = (asset) => once('reserve:' + asset, 300000, () =>
    client.readContract({ address: market, abi: read, functionName: 'getReserveData', args: [asset] }))

  // Realised trading results, scanned once per block range and kept by block.
  const decimals = new Map()
  const results = []
  const loops = new Set()
  let cursor = start - 1
  // aPRIME is a market receipt for PRIME and carries PRIME's price.
  const feedFor = (token) => feeds.find(([address]) => same(address, same(token, aPrime) ? tokens.PRIME.address : token))
  async function value(token, amount, blockNumber) {
    const feed = feedFor(token)
    if (!feed) throw Error('No price feed for ' + token)
    const key = token.toLowerCase()
    if (!decimals.has(key)) decimals.set(key, await client.readContract({ address: token, abi: read, functionName: 'decimals' }))
    const price = same(token, hollar) ? 10n ** 8n
      : await client.readContract({ address: feed[3], abi: read, functionName: 'getAssetPrice', args: [feed[2]], blockNumber })
    return usd(amount, price, decimals.get(key))
  }
  async function scan(head) {
    while (cursor < head) {
      const from = cursor + 1
      const to = Math.min(head, from + 999)
      const logs = await windowLogs(client, vault, loops, from, to)
      const found = []
      const submitted = new Map()
      for (const e of parseEventLogs({ abi: [...abi, ...read], logs, strict: false })) {
        if (same(e.address, vault) && e.eventName === 'OpExecuted' && TRADES.includes(Number(e.args.action)))
          found.push([e.blockNumber, e.args.assetIn, e.args.amountIn, e.args.assetOut, e.args.amountOut])
        if (e.eventName === 'RungSubmitted') submitted.set(e.address.toLowerCase() + e.args.nonce, e.args)
        if (e.eventName === 'RungFilled') {
          const s = submitted.get(e.address.toLowerCase() + e.args.nonce) ?? (await rung(e.address, e.args.nonce, e.blockNumber))
          if (!s) continue
          const entry = Number(e.args.kind) === 1
          found.push([e.blockNumber, entry ? hollar : aPrime, s.amountIn, entry ? aPrime : hollar, e.args.amountOut])
        }
      }
      for (const [blockNumber, assetIn, amountIn, assetOut, amountOut] of found) {
        const time = Number((await client.getBlock({ blockNumber })).timestamp)
        const result = (await value(assetOut, amountOut, blockNumber)) - (await value(assetIn, amountIn, blockNumber))
        results.push({ block: Number(blockNumber), time, result })
      }
      cursor = to
    }
  }
  // A fill can land in a later scan window than its submission.
  async function rung(position, nonce, before) {
    const logs = await client.getLogs({ address: position, fromBlock: BigInt(start), toBlock: before })
    return parseEventLogs({ abi: read, eventName: 'RungSubmitted', logs }).find((e) => e.args.nonce === nonce)?.args
  }

  return async (s, holdings) => {
    await scan(s.block)
    const block = BigInt(s.block)
    const [prime, bil, hollarR, primeR, ...lp] = await Promise.all([
      primeYield(), bilYield(), reserve(hollar), reserve(tokens.PRIME.address),
      ...Object.keys(pools).flatMap((k) => [reserve(pools[k].share), reserve(tokens[k].address)]),
    ])
    const rows = [{ name: 'BIL', value: Number(formatUnits(s.bil, 18)), apy: bil.apy, basis: 'Lark BIL rate, trailing ' + bil.days.toFixed(1) + ' days' }]
    const primeIdle = BigInt(s.metrics['idle:' + tokens.PRIME.address] ?? 0)
    const primePrice = await client.readContract({ address: oracle, abi: read, functionName: 'getAssetPrice', args: [tokens.PRIME.key], blockNumber: block })
    const primeValue = usd(primeIdle, primePrice, 6)
    const idle = Number(formatUnits(s.idle, 18))
    rows.push({ name: 'Idle PRIME', value: primeValue, apy: prime.apy, basis: 'PRIME price growth on mainnet, trailing 7 days' })
    rows.push({ name: 'Idle stablecoins and HOLLAR', value: idle - primeValue, apy: 0, basis: 'Earns nothing' })
    const loopPos = s.positions.find((p) => p.id === 1)
    if (loopPos && !same(loopPos.account, zeroAddress)) {
      const get = (functionName) => client.readContract({ address: loopPos.account, abi: read, functionName, blockNumber: block })
      const [c, d] = (await Promise.all([get('collateral'), get('debt')])).map((n) => Number(formatUnits(n, 8)))
      const equity = Number(formatUnits(loopPos.value, 18))
      const borrow = ray(hollarR.currentVariableBorrowRate)
      const carry = prime.apy + ray(primeR.currentLiquidityRate)
      rows.push({
        name: 'PRIME loop', value: equity, apy: equity > 0 ? (c * carry - d * borrow) / equity : null,
        basis: (c / Math.max(c - d, 1e-9)).toFixed(2) + 'x · PRIME ' + (carry * 100).toFixed(2) + '% · HOLLAR borrow ' + (borrow * 100).toFixed(2) + '%',
      })
    }
    let account = Number(formatUnits(s.positions.find((p) => p.id === 2)?.value ?? 0n, 18))
    for (const [i, k] of Object.keys(pools).entries()) {
      const p = pools[k]
      const units = holdings?.find((h) => h.symbol === p.symbol)?.units
      if (!units) continue
      const [share, stable] = [lp[2 * i], lp[2 * i + 1]]
      const [aStable, hollars, price] = await Promise.all([
        client.readContract({ address: p.wrapped, abi: read, functionName: 'balanceOf', args: [poolAccounts[k]], blockNumber: block }),
        client.readContract({ address: hollar, abi: read, functionName: 'balanceOf', args: [poolAccounts[k]], blockNumber: block }),
        client.readContract({ address: oracle, abi: read, functionName: 'getAssetPrice', args: [p.share], blockNumber: block }),
      ])
      const weight = Number(formatUnits(aStable, 6)) / (Number(formatUnits(aStable, 6)) + Number(formatUnits(hollars, 18)))
      const value = Number(units) * Number(formatUnits(price, 8))
      account -= value
      rows.push({
        name: p.symbol, value, apy: ray(share.currentLiquidityRate) + weight * ray(stable.currentLiquidityRate),
        basis: (weight * 100).toFixed(0) + '% a' + k + ' at ' + (ray(stable.currentLiquidityRate) * 100).toFixed(2) + '% · fees and incentives excluded',
      })
    }
    if (Math.abs(account) >= 1) rows.push({ name: 'Other account #2 balances', value: account, apy: 0, basis: 'Loose balances earn nothing' })
    const window = results.filter((r) => r.time > s.time - YEAR)
    const net = window.reduce((n, r) => n + r.result, 0)
    const out = combine(rows, s.nav, net)
    return out && { ...out, trades: window.length, primeDays: prime.days }
  }
}
