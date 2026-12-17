import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPublicClient, encodeFunctionData, http, keccak256, parseAbi, parseEventLogs } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

// Lark shares its EVM chain ID with Hydration. A chain ID alone cannot identify this fork.
const rpc = 'https://node0.lark.hydration.cloud'
const chainId = 222222
const genesis = '0x781592e5a5fb24aa0662137f3675d78f6d214580c751f1ec02d0816ed0288269'
const seedBlock = '0xe7eb70458f7e10162198d00c94cbf0da5979ecfc198e32e3ce31c9d6930b3619'
const vault = '0x6a21891db0940491603f3cca0a9f4dba4c6e810c'
const proxyHash = '0x21d434bd7c1b71d12850c007bc346d089ca7cea1501d58b78fd85a083dd30bf7'
const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const implementation = '0x3f8251ec7704dafee2a3d013df1b551e3d2db951'
const implementationHash = '0x09004d163668f6399728cc5a008bee0b4b00874f97773fbabd1f11ec1109210d'
const keeper = '0xc6c716A26F287086408663796EB112735Eb77709'
const abi = parseAbi([
  'function syncMaturities(uint256 maxPositions) returns (uint256 processed)',
  'event PositionYieldCapped(uint256 indexed positionIndex, uint256 maturityTime, uint256 pendingYield)',
])
const call = { address: vault, abi, functionName: 'syncMaturities', args: [50n], account: keeper }

class KeeperError extends Error {}

async function verify(client) {
  const [id, root, seed, proxy, target, code] = await Promise.all([
    client.getChainId(),
    client.request({ method: 'chain_getBlockHash', params: [0] }),
    client.request({ method: 'chain_getBlockHash', params: [28032] }),
    client.codeHash(vault),
    client.getStorageAt({ address: vault, slot }),
    client.codeHash(implementation),
  ])
  if (id !== chainId || root !== genesis || seed !== seedBlock) throw new KeeperError('Wrong Lark fork')
  if (proxy !== proxyHash || target?.slice(-40).toLowerCase() !== implementation.slice(2)
    || code !== implementationHash) throw new KeeperError('Unexpected BIL deployment')
}

// No account in check mode. Simulate the exact calldata and check gas without signing.
export async function cycle(client, account) {
  const block = await client.getBlock()
  if (!block.number || !block.timestamp || Math.abs(Date.now() / 1000 - Number(block.timestamp)) > 120)
    throw new KeeperError('Stale head')
  const { result } = await client.simulateContract({ ...call, blockNumber: block.number })
  const status = { block: Number(block.number), due: Number(result) }
  if (result === 0n) return status

  const [estimate, price, balance, nonce, pending] = await Promise.all([
    client.estimateContractGas(call),
    client.getGasPrice(),
    client.getBalance({ address: keeper }),
    client.getTransactionCount({ address: keeper, blockTag: 'latest' }),
    client.getTransactionCount({ address: keeper, blockTag: 'pending' }),
  ])
  const gas = estimate * 5n / 4n
  const gasPrice = price * 5n / 4n
  if (gas > 15000000n || gasPrice > 10000000n) throw new KeeperError('Gas limit exceeded')
  if (balance < gas * gasPrice) throw new KeeperError('Low test gas balance')
  if (nonce !== pending) throw new KeeperError('Transaction pending')
  await verify(client)
  if (!account) return { ...status, gas: String(gas), gasPrice: String(gasPrice) }
  if (account.address !== keeper) throw new KeeperError('Wrong keeper account')
  const serializedTransaction = await account.signTransaction({
    chainId, type: 'legacy', nonce, gas, gasPrice, to: vault, data: encodeFunctionData(call),
  })
  const hash = keccak256(serializedTransaction)
  console.log(JSON.stringify({ ...status, submitting: hash }))
  const sent = await client.sendRawTransaction({ serializedTransaction })
  if (hash !== sent) throw new KeeperError('Unexpected transaction hash')
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120000 })
  if (receipt.status !== 'success') throw new KeeperError('Sync reverted')
  const logs = receipt.logs.filter(log => log.address.toLowerCase() === vault)
  const events = parseEventLogs({ abi, logs, eventName: 'PositionYieldCapped' })
  return { ...status, hash, included: Number(receipt.blockNumber), processed: events.length }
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
  await verify(client)
  if (process.argv.includes('--check')) {
    console.log(JSON.stringify(await cycle(client)))
    return
  }
  const account = privateKeyToAccount(readFileSync('/run/secrets/bil_maturity_key', 'utf8').trim())
  if (account.address !== keeper) throw new KeeperError('Wrong keeper account')
  let lastReport = 0
  for (;;) {
    try {
      const state = await cycle(client, account)
      if (state.hash || Date.now() - lastReport >= 60000) {
        await verify(client)
        const balance = await client.getBalance({ address: keeper })
        console.log(JSON.stringify({ ...state, gasBalanceWei: String(balance) }))
        lastReport = Date.now()
      }
      writeFileSync('/tmp/healthy', String(state.block))
    } catch (error) {
      report(error)
      // Avoid paying repeatedly for a reverting transaction if the chain is unstable.
      if (error instanceof KeeperError && error.message === 'Sync reverted') await sleep(60000)
    }
    await sleep(6000)
  }
}

function report(error) {
  // Never log provider payloads, signed transactions or secret parsing exceptions.
  console.error(error instanceof KeeperError ? error.message : 'BIL maturity check failed')
}

if (import.meta.main) main().catch(error => {
  report(error)
  process.exitCode = 1
})
