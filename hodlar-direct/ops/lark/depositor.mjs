import { randomInt } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import {
  createPublicClient, encodeFunctionData, erc20Abi, formatEther, http, keccak256,
  parseAbi, parseEventLogs,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { stables } from '../hydration.mjs'

const interval = 300_000
const rpc = 'https://node0.lark.hydration.cloud'
const chainId = 222222
const genesis = '0x781592e5a5fb24aa0662137f3675d78f6d214580c751f1ec02d0816ed0288269'
const unpause = '0x230b4bb857c2636ef2d358ef0c58fa56a253ef55c26fe97ed9b157a510244121'
const vault = '0x40cca3da6cead6dada9e9ffc4c06e9039791876a'
const proxyHash = '0x1830a9f72b1e550489db3d507f3d0d64a72d202d754840c34fceaa4e6dacbdca'
const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const implementation = '0x71ef432a9bdb258732972e86427b42853e238f6a'
const implementationHash = '0x5ce2dfd73d2037a007412136883d939a6252bd94c78d274713af7423f94e8b63'
const hodlar = '0x0a93f18cd95fd8e6aba6e31ae302017f3c80db26'
const user = '0xAEAbc88335B457B9FbEF7Baa81E90fca1bF33e72'
const assets = ['USDC', 'USDT'].map((symbol, i) => ({ symbol, address: stables[i] }))
const unit = 10n ** 18n
const micro = 10n ** 6n
const abi = parseAbi([
  'event Deposited(address indexed user,address indexed token,uint256 amount,uint256 value,uint256 hodlar)',
  'function deposit(address token,uint256 amount,uint256 minHodlarOut) returns (uint256)',
  'function seeded() view returns (bool)',
  'function paused() view returns (uint8)',
  'function hodlar() view returns (address)',
  'function stables() view returns (address[])',
  ...['obligations', 'depositCap', 'minAmount', 'activeSupply', 'activeObligations']
    .map(name => 'function ' + name + '() view returns (uint256)'),
])
class DepositError extends Error {}

// Hydration and Lark share a chain ID. Check both the fork and the code behind the proxy.
async function verify(client) {
  const block = await client.getBlock()
  if (!block.number || !block.timestamp || Math.abs(Date.now() / 1000 - Number(block.timestamp)) > 120)
    throw new DepositError('Stale head')
  const [id, root, checkpoint, proxy, target, code] = await Promise.all([
    client.getChainId(),
    client.request({ method: 'chain_getBlockHash', params: [0] }),
    client.request({ method: 'chain_getBlockHash', params: [28223] }),
    client.codeHash(vault),
    client.getStorageAt({ address: vault, slot }),
    client.codeHash(implementation),
  ])
  if (id !== chainId || root !== genesis || checkpoint !== unpause) throw new DepositError('Wrong Lark fork')
  if (proxy !== proxyHash || target?.slice(-40).toLowerCase() !== implementation.slice(2)
    || code !== implementationHash) throw new DepositError('Unexpected vault deployment')
  return block
}

export function choose(state, balances, draw = randomInt) {
  if (!state.seeded || (state.paused & 1)) return { skip: 'Deposits closed' }
  const low = Math.max(100, Number((state.minAmount + unit - 1n) / unit))
  const room = (state.depositCap - state.obligations) / unit
  const options = balances.map(token => ({
    ...token, high: Math.min(1000, Number(room), Number(token.balance / micro)),
  })).filter(token => token.high >= low)
  if (!options.length) return { skip: 'Insufficient balance or capacity' }
  const { address, symbol, high } = options[draw(0, options.length)]
  const units = draw(low, high + 1)
  const value = BigInt(units) * unit
  const shares = state.activeSupply ? value * state.activeSupply / state.activeObligations : value
  if (!shares) throw new DepositError('Zero quote')
  return { address, symbol, units, amount: BigInt(units) * micro, value, minimum: shares - shares / 10000n }
}

async function plan(client, blockNumber, draw) {
  const read = (address, abi, functionName, args) =>
    client.readContract({ address, abi, functionName, args, blockNumber })
  const fields = ['seeded', 'paused', 'hodlar', 'stables', 'obligations', 'depositCap', 'minAmount',
    'activeSupply', 'activeObligations']
  const values = await Promise.all(fields.map(name => read(vault, abi, name)))
  const state = Object.fromEntries(fields.map((name, i) => [name, values[i]]))
  if (state.hodlar.toLowerCase() !== hodlar) throw new DepositError('Unexpected share token')
  const enabled = assets.filter(t => state.stables.some(a => a.toLowerCase() === t.address))
  const balances = await Promise.all(enabled.map(async token => {
    const [decimals, balance] = await Promise.all([
      read(token.address, erc20Abi, 'decimals'), read(token.address, erc20Abi, 'balanceOf', [user]),
    ])
    if (decimals !== 6) throw new DepositError('Unexpected decimals')
    return { ...token, balance }
  }))
  return choose(state, balances, draw)
}

async function send(client, account, call) {
  const { result } = await client.simulateContract({ ...call, account: user })
  if (!result) throw new DepositError('Simulation failed')
  const [estimate, price, balance, nonce, pending] = await Promise.all([
    client.estimateContractGas({ ...call, account: user }),
    client.getGasPrice(),
    client.getBalance({ address: user }),
    client.getTransactionCount({ address: user, blockTag: 'latest' }),
    client.getTransactionCount({ address: user, blockTag: 'pending' }),
  ])
  const gas = estimate * 5n / 4n
  const gasPrice = price * 5n / 4n
  if (gas > 2_000_000n || gasPrice > 10_000_000n || gas * gasPrice > balance)
    throw new DepositError('Gas budget exceeded')
  if (nonce !== pending) throw new DepositError('Pending transaction')
  await verify(client)
  const serializedTransaction = await account.signTransaction({
    chainId, type: 'legacy', nonce, gas, gasPrice, to: call.address, data: encodeFunctionData(call),
  })
  const hash = keccak256(serializedTransaction)
  console.log(JSON.stringify({ action: call.functionName, hash }))
  if (await client.sendRawTransaction({ serializedTransaction }) !== hash)
    throw new DepositError('Unexpected transaction hash')
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 90_000 })
  if (receipt.status !== 'success') throw new DepositError('Transaction reverted')
  return receipt
}

export async function cycle(client, account, draw) {
  if (account && account.address !== user) throw new DepositError('Wrong signer')
  const { number } = await verify(client)
  const order = await plan(client, number, draw)
  const block = Number(number)
  if (order.skip) return { block, skip: order.skip }
  const { address, symbol, units, amount, minimum } = order
  const status = { block, symbol, units, minimum: formatEther(minimum) }
  if (!account) return { ...status, check: true }
  const allowance = await client.readContract({
    address, abi: erc20Abi, functionName: 'allowance', args: [user, vault],
  })
  if (allowance !== amount) {
    await send(client, account, { address, abi: erc20Abi, functionName: 'approve', args: [vault, amount] })
  }
  const receipt = await send(client, account, {
    address: vault, abi, functionName: 'deposit', args: [address, amount, minimum],
  })
  const logs = receipt.logs.filter(log => log.address.toLowerCase() === vault)
  const events = parseEventLogs({ abi, logs, eventName: 'Deposited', strict: true })
  const event = events[0]?.args
  if (events.length !== 1 || event.user !== user || event.token.toLowerCase() !== address ||
    event.amount !== amount || event.value !== order.value || event.hodlar < minimum)
    throw new DepositError('Unexpected deposit event')
  return { ...status, hash: receipt.transactionHash, included: Number(receipt.blockNumber),
    received: formatEther(event.hodlar) }
}

// Recover the last successful deposit from the chain after a restart. No catch-up bursts.
export async function startupDelay(client) {
  const head = await verify(client)
  const logs = await client.getLogs({
    address: vault, event: abi[0], args: { user }, fromBlock: head.number - 100n, toBlock: head.number,
  })
  if (!logs.length) return 0
  const last = await client.getBlock({ blockNumber: logs.at(-1).blockNumber })
  return Math.max(0, interval - Number(head.timestamp - last.timestamp) * 1000)
}

function report(error) {
  // RPC errors may include a signed transaction.
  console.error(error instanceof DepositError ? error.message : 'Lark 0 deposit check failed')
}

async function main() {
  const client = createPublicClient({
    transport: http(rpc, { timeout: 10000, retryCount: 1, fetchOptions: { redirect: 'error' } }),
    cacheTime: 0, pollingInterval: 2000,
  }).extend(base => ({
    async codeHash(address) {
      const code = await base.getCode({ address })
      return code && keccak256(code)
    },
  }))
  if (process.argv[2] === '--check') return console.log(JSON.stringify(await cycle(client)))
  if (process.argv.length !== 2) throw new DepositError('Unexpected argument')
  const account = privateKeyToAccount(readFileSync('/run/secrets/hodlar_depositor', 'utf8').trim())
  if (account.address !== user) throw new DepositError('Wrong signer')
  const delay = await startupDelay(client)
  const healthy = () => writeFileSync('/tmp/healthy', String(Date.now()))
  healthy()
  await sleep(delay)
  for (;;) {
    const start = Date.now()
    try {
      console.log(JSON.stringify(await cycle(client, account)))
      healthy()
    } catch (error) {
      report(error)
    }
    const remaining = interval - (Date.now() - start)
    await sleep(remaining > 0 ? remaining : interval)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => { report(error); process.exitCode = 1 })
