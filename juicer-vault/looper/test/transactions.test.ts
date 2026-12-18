import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JuicerLooper } from '../src/looper.js';
import { CONFIG } from '../src/config.js';
import {decodeFunctionData, encodeAbiParameters, keccak256, parseAbi, toHex} from 'viem';
import {EXECUTION_ABI} from '../src/execution-policy.js';

const VAULT = '0x0000000000000000000000000000000000000002';
const SETTLE_ABI = parseAbi(['function pokeSettle() returns (uint256)']);

// local signer stand-in that records each signed transaction request
function signer(sends: any[]) {
  return {address: VAULT, signTransaction: async (tx: any) => { sends.push(tx); return toHex(`signed ${sends.length}`); }};
}

test('a mismatched controller rejects the entire harvest before previewing any swaps', async () => {
  const previous = CONFIG.EXECUTION_CONTROLLER;
  CONFIG.EXECUTION_CONTROLLER = VAULT;
  const other = '0x0000000000000000000000000000000000000004';
  const keeper = Object.create(JuicerLooper.prototype) as any;
  keeper.account = {address: VAULT};
  keeper.subLoop = VAULT;
  keeper.vaults = [other];
  keeper.publicClient = {
    readContract: async (r: any) => {
      assert.equal(r.blockNumber, 99n);
      return r.address === other ? other : VAULT;
    },
    simulateContract: async () => assert.fail('must not preview an unprotected route'),
  };
  try {
    await assert.rejects(() => keeper.quoteAction(VAULT, '0x12345678', 'harvest', 99n, 16000000n), /controller mismatch/);
  } finally { CONFIG.EXECUTION_CONTROLLER = previous; }
});

test('operator-funded gas cannot suppress a price-safe harvest and needs no gas oracle', async () => {
  const previous = CONFIG.SPONSORED_GAS;
  const keeper = Object.create(JuicerLooper.prototype) as any;
  keeper.subLoop = VAULT;
  keeper.pool = VAULT;
  keeper.harvester = VAULT;
  keeper.vaults = [];
  const reads: string[] = [];
  keeper.read = async (_abi: unknown, _address: string, method: string, args?: string[]) => {
    reads.push(method);
    // a harvester from before harvestToken(): paid in the loop's PRIME
    if (method === 'harvestToken') throw Object.assign(new Error('reverted'), {cause: {name: 'ContractFunctionRevertedError'}});
    if (method === 'prime' || method === 'ADDRESSES_PROVIDER' || method === 'getPriceOracle') return VAULT;
    if (method === 'getAssetPrice') {
      if (args?.[0] === VAULT) return 100000000n;
      assert.equal(CONFIG.SPONSORED_GAS, false, 'sponsored mode must not read the gas oracle');
      return 3000n * 100000000n;
    }
    if (method === 'decimals') return 6;
    if (method === 'lastHarvestAt') return 100n;
    assert.fail(method);
  };
  try {
    CONFIG.SPONSORED_GAS = true;
    assert.equal(await keeper.harvestWorthwhile(10000000n, 10n ** 18n, 101n, VAULT), true);
    assert.equal(reads.filter(r => r === 'getAssetPrice').length, 1);
    CONFIG.SPONSORED_GAS = false;
    assert.equal(await keeper.harvestWorthwhile(10000000n, 10n ** 18n, 101n, VAULT), false);
  } finally { CONFIG.SPONSORED_GAS = previous; }
});

async function poke(estimate: bigint, blockGas = 45_000_000n, status = 'success', estimateFails = false, result?: bigint, finalFails = false, fundedService = false, worthwhile = true) {
  const sends: any[] = [], simulations: any[] = [];
  const keeper = Object.create(JuicerLooper.prototype) as any;
  keeper.account = signer(sends);
  keeper.mainServiceWorthwhile = async (address: string, gasWei: bigint) => {
    assert.equal(address, VAULT);
    assert.equal(simulations.length, 2, 'funding is rechecked after the final simulation');
    assert.ok(gasWei > 0n);
    return worthwhile;
  };
  keeper.publicClient = {
    getBlock: async () => ({ gasLimit: blockGas }),
    getGasPrice: async () => 4_613_433n,
    getTransactionCount: async () => 0,
    simulateContract: async (request: any) => {
      simulations.push(request);
      if (finalFails && simulations.length === 2) throw new Error('out of gas at submitted allowance');
      return { request, result };
    },
    request: async (r: any) => {
      assert.equal(r.method, 'eth_estimateGas');
      const budget = [blockGas, CONFIG.MAX_TX_GAS, 16777216n].reduce((a, b) => a < b ? a : b);
      assert.equal(r.params[0].gas, toHex(budget * 100n / 120n));
      assert.equal(r.params[0].from, VAULT);
      if (estimateFails) throw new Error('estimation unavailable');
      return toHex(estimate);
    },
    sendRawTransaction: async () => undefined,
    waitForTransactionReceipt: async () => ({ status }),
  };
  const success = await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle', [], false, fundedService);
  return { success, sends, simulations, keeper };
}

test('cached pending nonces cannot reuse a mined maintenance nonce', async () => {
  const {keeper, sends} = await poke(100000n);
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), true);
  assert.deepEqual(sends.map((request: any) => request.nonce), [0, 1]);
  keeper.publicClient.getTransactionCount = async () => 7;
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), true);
  assert.equal(sends[2].nonce, 7);
});

test('shutdown refuses new work and cancels writes still awaiting their nonce', async () => {
  const {keeper, sends} = await poke(100000n);
  keeper.publicClient.getTransactionCount = async () => { keeper.stop(); return 1; };
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), false);
  assert.equal(sends.length, 1, 'shutdown during an RPC must prevent signing');
  keeper.publicClient.getBlock = async () => assert.fail('stopped keeper must not start work');
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), false);
  await keeper.runCycle();
});

test('shutdown drains a submitted transaction before releasing its signer lock', async () => {
  const {keeper, sends} = await poke(100000n);
  let finish!: (value: {status: string}) => void;
  let submitted!: () => void;
  const waiting = new Promise<void>(resolve => { submitted = resolve; });
  keeper.publicClient.waitForTransactionReceipt = () => {
    submitted();
    return new Promise(resolve => { finish = resolve; });
  };
  const inFlight = keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle');
  await waiting;
  keeper.stop();
  assert.equal(keeper.receiptPending, true);
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), false);
  assert.equal(sends.length, 2);
  finish({status: 'success'});
  assert.equal(await inFlight, true);
  assert.equal(keeper.receiptPending, false);
});

test('large settlement uses estimated gas and the live fee quote', async () => {
  const { success, sends } = await poke(7_372_545n);
  assert.equal(success, true);
  assert.equal(sends[0].gas, 8_847_054n);
  assert.equal(sends[0].gasPrice, 5_536_120n);
});
test('a duty write is signed only while its slot is still clear of the end guard', async () => {
  const {keeper, sends} = await poke(100000n);
  const [count, index, slot, guard] = [CONFIG.OPERATOR_COUNT, CONFIG.OPERATOR_INDEX, CONFIG.OPERATOR_SLOT_SECONDS, CONFIG.OPERATOR_GUARD_SECONDS];
  Object.assign(CONFIG, {OPERATOR_COUNT: 2, OPERATOR_INDEX: 0, OPERATOR_SLOT_SECONDS: 60, OPERATOR_GUARD_SECONDS: 15});
  let now = 170n;
  keeper.publicClient.getBlock = async () => ({gasLimit: 45_000_000n, timestamp: now});
  try {
    assert.equal(await keeper.onTurn(() => keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle')), false);
    assert.equal(sends.length, 1, 'past the guard the settle waits for the next turn');
    now = 150n;
    assert.equal(await keeper.onTurn(() => keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle')), true);
    assert.equal(sends.length, 2);
    now = 170n;
    assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), true, 'work every operator does is not slot-bound');
  } finally {
    Object.assign(CONFIG, {OPERATOR_COUNT: count, OPERATOR_INDEX: index, OPERATOR_SLOT_SECONDS: slot, OPERATOR_GUARD_SECONDS: guard});
  }
});

test('intent submissions reserve the wider intent margin, everything else keeps 20%', async () => {
  const sends: any[] = [];
  const keeper = Object.create(JuicerLooper.prototype) as any;
  keeper.account = signer(sends);
  const caps: string[] = [];
  keeper.publicClient = {
    getBlock: async () => ({gasLimit: 45_000_000n}),
    getGasPrice: async () => 1n,
    getTransactionCount: async () => sends.length,
    simulateContract: async (request: any) => ({request, result: undefined}),
    request: async (r: any) => { caps.push(r.params[0].gas); return toHex(100_000n); },
    sendRawTransaction: async () => undefined,
    waitForTransactionReceipt: async () => ({status: 'success'}),
  };
  const intent = parseAbi(['function pokeBorrowQuoted(uint256)']);
  assert.equal(await keeper.poke(intent, VAULT, 'pokeBorrowQuoted', 'entry', [1n], true), true);
  assert.equal(sends[0].gas, 100_000n * BigInt(100 + CONFIG.INTENT_GAS_MARGIN_PCT) / 100n);
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle', [], true), true);
  assert.equal(sends[1].gas, 120_000n);
  const budget = 16777216n;
  assert.deepEqual(caps, [toHex(budget * 100n / BigInt(100 + CONFIG.INTENT_GAS_MARGIN_PCT)), toHex(budget * 100n / 120n)]);
});

test('small operations only reserve their estimated gas plus margin', async () => {
  assert.equal((await poke(100_001n)).sends[0].gas, 120_002n);
});
test('an operator budget cannot be silently exceeded', async () => {
  const { success, sends, simulations } = await poke(CONFIG.MAX_TX_GAS);
  assert.equal(success, false);
  assert.equal(sends.length, 0);
  assert.equal(simulations[0].gas, CONFIG.MAX_TX_GAS);
});
test('the live chain limit also bounds the submission budget', async () => {
  const { success, sends, simulations } = await poke(7_372_545n, 8_000_000n);
  assert.equal(success, false);
  assert.equal(sends.length, 0);
  assert.equal(simulations[0].gas, 8_000_000n);
});
test('a larger operator budget cannot bypass the native per-transaction cap', async () => {
  const previous = CONFIG.MAX_TX_GAS;
  CONFIG.MAX_TX_GAS = 45_000_000n;
  try {
    const { success, sends, simulations } = await poke(14_344_272n);
    assert.equal(success, false);
    assert.equal(sends.length, 0);
    assert.equal(simulations[0].gas, 16_777_216n);
  } finally { CONFIG.MAX_TX_GAS = previous; }
});
test('estimation failure never falls back to a fixed gas limit', async () => {
  assert.equal((await poke(1n, 45_000_000n, 'success', true)).sends.length, 0);
});
test('an RPC gas result cannot bypass successful simulation at the submitted allowance', async () => {
  const {success, sends, simulations} = await poke(100000n, 45000000n, 'success', false, 1n, true);
  assert.equal(success, false);
  assert.equal(sends.length, 0);
  assert.equal(simulations[1].gas, 120000n);
});
test('a reverted receipt is not treated as successful maintenance', async () => {
  assert.equal((await poke(100_000n, 45_000_000n, 'reverted')).success, false);
});

test('a successful no-op simulation never becomes a paid transaction', async () => {
  const {success, sends} = await poke(1_400_000n, 45_000_000n, 'success', false, 0n);
  assert.equal(success, false);
  assert.equal(sends.length, 0);
});

test('idle interest service rechecks funding and gas before signing', async () => {
  const rejected = await poke(100000n, 45000000n, 'success', false, 1n, false, true, false);
  assert.equal(rejected.success, false);
  assert.equal(rejected.sends.length, 0);
  const accepted = await poke(100000n, 45000000n, 'success', false, 1n, false, true, true);
  assert.equal(accepted.success, true);
  assert.equal(accepted.sends.length, 1);
});

test('guarded writes use a pinned preview, bounded input and positive quote floor', async () => {
  const previous = CONFIG.EXECUTION_CONTROLLER;
  CONFIG.EXECUTION_CONTROLLER = '0x0000000000000000000000000000000000000003';
  const sends: any[] = [], simulations: any[] = [];
  const keeper = Object.create(JuicerLooper.prototype) as any;
  const hash = `0x${'ab'.repeat(32)}`;
  const lane = `0x${'cd'.repeat(32)}`;
  const result = encodeAbiParameters([{type: 'uint256'}], [100n]);
  keeper.account = signer(sends);
  keeper.subLoop = VAULT;
  keeper.publicClient = guardedClient(simulations, hash, lane, result, 10n);
  try {
    assert.equal(await keeper.poke(parseAbi(['function pokeBorrow() returns (uint256)']), VAULT, 'pokeBorrow', 'ramp'), true);
    assert.equal(simulations[0].blockNumber, 7n, 'quoted three blocks below the head by default');
    assert.equal(sends[0].to, CONFIG.EXECUTION_CONTROLLER);
    const call = decodeFunctionData({abi: EXECUTION_ABI, data: sends[0].data});
    assert.equal(call.functionName, 'execute');
    assert.deepEqual(call.args.slice(2), [7n, hash, 160n, [{lane, amountIn: 100n, minOut: 999n}]]);
    assert.ok(!simulations.some(s => s.functionName === 'previewBounded'), 'a quote that still fits the window is not re-pinned');
  } finally { CONFIG.EXECUTION_CONTROLLER = previous; }
});

// one 100-unit lane; previews at block 17 pay 10% more
function guardedClient(simulations: any[], hash: string, lane: string, result: string, head: bigint) {
  return {
    getBlock: async (o: any) => ({number: o.blockNumber ?? head, timestamp: 100n, gasLimit: 45_000_000n, hash}),
    getBlockNumber: async () => head,
    getGasPrice: async () => 100n,
    getTransactionCount: async () => 0,
    readContract: async (r: any) => r.functionName === 'executionController' ? CONFIG.EXECUTION_CONTROLLER : r.functionName === 'available' ? 100n
      : r.functionName === 'limits' ? [lane, 100n, 100n] : r.functionName === 'lane' ? lane
      : r.functionName === 'maxQuoteBlocks' ? 5n : VAULT,
    simulateContract: async (request: any) => {
      simulations.push(request);
      const amountOut = request.blockNumber === 17n ? 1100n : 1000n;
      return {request, result: ['preview', 'previewBounded'].includes(request.functionName)
        ? [result, [{lane, amountIn: 100n, amountOut}]] : result};
    },
    request: async () => toHex(100000n),
    sendRawTransaction: async () => undefined,
    waitForTransactionReceipt: async () => ({status: 'success'}),
  };
}

test('a quote that would age out before inclusion is re-pinned at the chosen size', async () => {
  const previous = CONFIG.EXECUTION_CONTROLLER;
  CONFIG.EXECUTION_CONTROLLER = '0x0000000000000000000000000000000000000003';
  const sends: any[] = [], simulations: any[] = [];
  const keeper = Object.create(JuicerLooper.prototype) as any;
  const hash = `0x${'ab'.repeat(32)}`;
  const lane = `0x${'cd'.repeat(32)}`;
  keeper.account = signer(sends);
  keeper.subLoop = VAULT;
  // the chain moved ten blocks while the keeper was quoting and estimating
  keeper.publicClient = guardedClient(simulations, hash, lane, encodeAbiParameters([{type: 'uint256'}], [100n]), 20n);
  keeper.publicClient.getBlock = async (o: any) => ({number: o.blockNumber ?? 10n, timestamp: 100n, gasLimit: 45_000_000n, hash});
  try {
    assert.equal(await keeper.poke(parseAbi(['function pokeBorrow() returns (uint256)']), VAULT, 'pokeBorrow', 'ramp'), true);
    const repin = simulations.find(s => s.blockNumber === 17n);
    assert.equal(repin.functionName, 'previewBounded');
    assert.deepEqual(repin.args[2], [{lane, amountIn: 100n, minOut: 0n}]);
    const call = decodeFunctionData({abi: EXECUTION_ABI, data: sends[0].data});
    assert.deepEqual(call.args.slice(2), [17n, hash, 160n, [{lane, amountIn: 100n, minOut: 1099n}]]);
  } finally { CONFIG.EXECUTION_CONTROLLER = previous; }
});

test('a receipt RPC failure retains the signer lock instead of blindly sending another transaction', async () => {
  const keeper = Object.create(JuicerLooper.prototype) as any;
  const sends: any[] = [];
  keeper.account = signer(sends);
  keeper.publicClient = {
    getBlock: async () => ({gasLimit: 45_000_000n}), getGasPrice: async () => 100n,
    getTransactionCount: async () => 0,
    simulateContract: async (request: any) => ({request, result: 1n}),
    request: async () => toHex(100000n),
    sendRawTransaction: async () => undefined,
    waitForTransactionReceipt: async () => { throw new Error('RPC disconnected'); },
  };
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), false);
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), false);
  assert.equal(sends.length, 1);
  assert.equal(keeper.receiptPending, true);
});

test('a broadcast error still spends its nonce; a stale gateway cannot hand it out again', async () => {
  const keeper = Object.create(JuicerLooper.prototype) as any;
  const sends: any[] = [];
  keeper.account = signer(sends);
  keeper.publicClient = {
    getBlock: async () => ({gasLimit: 45_000_000n}), getGasPrice: async () => 100n,
    getTransactionCount: async () => 0,
    simulateContract: async (request: any) => ({request, result: 1n}),
    request: async () => toHex(100000n),
    sendRawTransaction: async () => { throw new Error('request timed out'); },
    waitForTransactionReceipt: async () => ({status: 'success'}),
  };
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), true, 'the node accepted it before timing out');
  assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), true);
  assert.deepEqual(sends.map(s => s.nonce), [0, 1]);
});

test('a dropped transaction never hangs maintenance and is re-sent unchanged until its nonce is mined', async () => {
  const previous = CONFIG.RECEIPT_TIMEOUT_MS;
  CONFIG.RECEIPT_TIMEOUT_MS = 1000;
  const keeper = Object.create(JuicerLooper.prototype) as any;
  const sends: any[] = [], broadcasts: string[] = [];
  let mined = 0;
  keeper.account = signer(sends);
  keeper.publicClient = {
    getBlock: async () => ({gasLimit: 45_000_000n}), getGasPrice: async () => 100n,
    getTransactionCount: async (r: any) => r.blockTag === 'latest' ? mined : 0,
    simulateContract: async (request: any) => ({request, result: 1n}),
    request: async () => toHex(100000n),
    sendRawTransaction: async ({serializedTransaction}: any) => { broadcasts.push(serializedTransaction); },
    waitForTransactionReceipt: async () => { throw new Error('Timed out while waiting for transaction'); },
    getTransactionReceipt: async () => { throw new Error('receipt not found'); },
  };
  try {
    assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), false);
    assert.equal(keeper.receiptPending, true);
    assert.equal(keeper.pendingHash, keccak256(broadcasts[0] as `0x${string}`));
    await keeper.recoverPending();
    assert.equal(broadcasts.length, 1, 're-send waits for the receipt timeout');
    keeper.broadcastAt -= 1000;
    await keeper.recoverPending();
    assert.deepEqual(broadcasts, [broadcasts[0], broadcasts[0]], 'the same signed bytes, same nonce and hash');
    assert.equal(await keeper.poke(SETTLE_ABI, VAULT, 'pokeSettle', 'settle'), false, 'still locked');
    assert.equal(sends.length, 1);
    mined = 1;
    await keeper.recoverPending();
    assert.equal(keeper.receiptPending, false, 'a spent nonce releases the signer');
  } finally { CONFIG.RECEIPT_TIMEOUT_MS = previous; }
});

test('a rejected large quote is retried at a smaller input while RPC errors are not resized', async () => {
  const previous = CONFIG.EXECUTION_CONTROLLER;
  CONFIG.EXECUTION_CONTROLLER = VAULT;
  const keeper = Object.create(JuicerLooper.prototype) as any;
  keeper.account = {address: VAULT};
  keeper.subLoop = VAULT;
  keeper.vaults = [];
  const lane = `0x${'ab'.repeat(32)}`;
  const calls: any[] = [];
  keeper.publicClient = {
    readContract: async (r: any) => r.functionName === 'executionController' ? CONFIG.EXECUTION_CONTROLLER : r.functionName === 'available' ? 1000n
      : r.functionName === 'limits' ? [lane, 1n, 1000n] : r.functionName === 'lane' ? lane : VAULT,
    simulateContract: async (r: any) => {
      calls.push(r);
      if (r.functionName === 'preview') throw Object.assign(new Error('price floor'), {name: 'ContractFunctionRevertedError'});
      assert.equal(r.args[2][0].amountIn, 500n);
      assert.equal(r.blockNumber, 99n);
      return {result: [encodeAbiParameters([{type: 'uint256'}], [1n]), []]};
    },
  };
  try {
    assert.deepEqual(await keeper.quoteAction(VAULT, '0x12345678', 'pokeBorrow', 99n, 16000000n), [encodeAbiParameters([{type: 'uint256'}], [1n]), []]);
    assert.equal(calls.length, 2);
    keeper.publicClient.simulateContract = async () => { throw new Error('RPC offline'); };
    keeper.publicClient.readContract = async (r: any) => {
      if (r.functionName === 'executionController') return CONFIG.EXECUTION_CONTROLLER;
      assert.fail('RPC failure must not be mistaken for an oversized trade');
    };
    await assert.rejects(() => keeper.quoteAction(VAULT, '0x12345678', 'pokeBorrow', 99n, 16000000n), /RPC offline/);
  } finally { CONFIG.EXECUTION_CONTROLLER = previous; }
});

test('an executable large quote is still compared with smaller, better-priced slices', async () => {
  const previous = CONFIG.EXECUTION_CONTROLLER;
  CONFIG.EXECUTION_CONTROLLER = VAULT;
  const keeper = Object.create(JuicerLooper.prototype) as any;
  keeper.account = {address: VAULT};
  keeper.subLoop = VAULT;
  keeper.vaults = [];
  const lane = `0x${'ab'.repeat(32)}`;
  const amounts: bigint[] = [];
  keeper.publicClient = {
    readContract: async (r: any) => {
      assert.equal(r.blockNumber, 99n);
      return r.functionName === 'executionController' ? CONFIG.EXECUTION_CONTROLLER : r.functionName === 'available' ? 1000n : r.functionName === 'limits' ? [lane, 10n, 1000n]
        : r.functionName === 'lane' ? lane : VAULT;
    },
    simulateContract: async (r: any) => {
      assert.equal(r.blockNumber, 99n);
      const amount = r.functionName === 'preview' ? 1000n : r.args[2][0].amountIn;
      amounts.push(amount);
      return {result: [encodeAbiParameters([{type: 'uint256'}], [amount]),
        [{lane, amountIn: amount, amountOut: amount === 1000n ? 999n : amount}]]};
    },
  };
  try {
  const [, fills] = await keeper.quoteAction(VAULT, '0x12345678', 'pokeBorrow', 99n, 16000000n);
  assert.equal(fills[0].amountIn, 500n, 'largest tested slice at the best unit price');
  assert.ok(amounts.length > 2, 'a successful first simulation does not end price discovery');
  assert.ok(amounts.every(a => a >= 10n), 'sizing never goes below the configured minimum');
  assert.ok(amounts.includes(10n), 'even large budgets sample the minimum within the bounded search');
  } finally { CONFIG.EXECUTION_CONTROLLER = previous; }
});

test('quotes default to three blocks of depth and a window that cannot hold them is alerted once', async () => {
  assert.equal(CONFIG.QUOTE_DEPTH_BLOCKS, 3);
  const errors: string[] = [];
  const previous = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    for (const [window, alerts] of [[5n, 0], [4n, 1]] as const) {
      errors.length = 0;
      const keeper = Object.create(JuicerLooper.prototype) as any;
      let reads = 0;
      keeper.publicClient = {readContract: async () => { ++reads; return window; }};
      assert.equal(await keeper.maxQuoteBlocks(), window);
      assert.equal(await keeper.maxQuoteBlocks(), window);
      assert.equal(reads, 1);
      assert.equal(errors.length, alerts);
    }
  } finally { console.error = previous; }
});
