import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeAbiParameters, keccak256, toEventSelector, toFunctionSelector, toHex } from 'viem'
import { cycle } from './maturities.mjs'

const vault = '0x6a21891db0940491603f3cca0a9f4dba4c6e810c'
const implementation = '0x3f8251ec7704dafee2a3d013df1b551e3d2db951'
const address = '0xc6c716A26F287086408663796EB112735Eb77709'
const noSigning = { address, signTransaction: () => assert.fail('Unexpected signature') }

function rpc(overrides) {
  return {
    getBlock: () => ({ number: 28100n, timestamp: Math.floor(Date.now() / 1000) }),
    simulateContract: () => ({ result: 5n }),
    estimateContractGas: () => 600000n,
    getGasPrice: () => 1500000n,
    getBalance: () => 490000000000000n,
    getTransactionCount: () => 2,
    getChainId: () => 222222,
    request: ({ params }) => ({
      0: '0x781592e5a5fb24aa0662137f3675d78f6d214580c751f1ec02d0816ed0288269',
      28032: '0xe7eb70458f7e10162198d00c94cbf0da5979ecfc198e32e3ce31c9d6930b3619',
    })[params[0]],
    codeHash: target => ({
      [vault]: '0x21d434bd7c1b71d12850c007bc346d089ca7cea1501d58b78fd85a083dd30bf7',
      [implementation]: '0x09004d163668f6399728cc5a008bee0b4b00874f97773fbabd1f11ec1109210d',
    })[target],
    getStorageAt: () => implementation,
    ...overrides,
  }
}

test('no work incurs no gas or signature', async () => {
  const client = rpc({ simulateContract: () => ({ result: 0n }), estimateContractGas: assert.fail })
  assert.deepEqual(await cycle(client, noSigning), { block: 28100, due: 0 })
})

test('check mode estimates without a signer or broadcaster', async () => {
  assert.deepEqual(await cycle(rpc()), { block: 28100, due: 5, gas: '750000', gasPrice: '1875000' })
})

test('rejects stale state, wrong fork, changed code and unsafe fees before signing', async () => {
  for (const [changes, reason] of [
    [{ getBlock: () => ({ timestamp: 0n }) }, /Stale/],
    [{ request: () => '0x00' }, /fork/],
    [{ getChainId: () => 1 }, /fork/],
    [{ getStorageAt: () => vault }, /deployment/],
    [{ codeHash: () => '0x1234' }, /deployment/],
    [{ estimateContractGas: () => 15000001n }, /Gas/],
    [{ getGasPrice: () => 10000001n }, /Gas/],
    [{ getBalance: () => 1n }, /balance/],
    [{ getTransactionCount: ({ blockTag }) => blockTag === 'pending' ? 3 : 2 }, /pending/],
  ]) await assert.rejects(cycle(rpc(changes), noSigning), reason)
  await assert.rejects(cycle(rpc(), { ...noSigning, address: vault }), /account/)
})

test('signs only syncMaturities(50) and counts actual BIL events, even if another keeper raced it', async () => {
  const log = {
    address: vault,
    topics: [toEventSelector('PositionYieldCapped(uint256,uint256,uint256)'), toHex(1, { size: 32 })],
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [1n, 2n]),
  }
  const signer = { address, signTransaction(tx) {
    assert.deepEqual(tx, {
      chainId: 222222, nonce: 2, to: vault, type: 'legacy', gas: 750000n, gasPrice: 1875000n,
      data: toFunctionSelector('syncMaturities(uint256)') + toHex(50, { size: 32 }).slice(2),
    })
    return '0x1234'
  } }
  const client = rpc({
    sendRawTransaction: ({ serializedTransaction }) => keccak256(serializedTransaction),
    waitForTransactionReceipt: () => ({
      status: 'success', blockNumber: 28101n, logs: [log, { ...log, address: implementation }],
    }),
  })
  const result = await cycle(client, signer)
  assert.equal(result.processed, 1)
  assert.equal(result.included, 28101)
  client.waitForTransactionReceipt = () => ({ status: 'reverted' })
  await assert.rejects(cycle(client, signer), /reverted/)
})
