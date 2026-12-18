import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JuicerLooper } from '../src/looper.js';
import { CONFIG } from '../src/config.js';
import { chooseHarvester, harvestLegs, harvestTokenOf, harvestValue, standingQuote } from '../src/harvest-policy.js';
import { executionQuotes } from '../src/execution-policy.js';

const LOOP = '0x0000000000000000000000000000000000000001';
const VAULT = '0x0000000000000000000000000000000000000002';
const COLLATERAL = '0x0000000000000000000000000000000000000003';
const OLD = '0x0000000000000000000000000000000000000004';
const NEW = '0x0000000000000000000000000000000000000005';
const PRIME = '0x000000000000000000000000000000010000002B';
const HOLLAR = '0x531a654d1696ED52e7275A8cede955E82620f99a';
const CONTROLLER = '0x0000000000000000000000000000000000000006';
const ZERO = '0x0000000000000000000000000000000000000000';

const reverted = () => Object.assign(new Error('execution reverted'), {
  cause: Object.assign(new Error('reverted'), {name: 'ContractFunctionRevertedError'}),
});

test('the loop names the harvester; the configured address stands in only without one', () => {
  assert.equal(chooseHarvester(NEW, OLD), NEW);
  assert.equal(chooseHarvester(undefined, OLD), OLD);
  assert.equal(chooseHarvester(ZERO, OLD), OLD);
});

test('a harvester without harvestToken() is paid in PRIME; other read failures propagate', async () => {
  const absent = (e: unknown) => (e as any)?.cause?.name === 'ContractFunctionRevertedError';
  assert.equal(await harvestTokenOf(async () => HOLLAR, async () => assert.fail('no fallback'), absent), HOLLAR);
  assert.equal(await harvestTokenOf(async () => { throw reverted(); }, async () => PRIME, absent), PRIME);
  await assert.rejects(() => harvestTokenOf(async () => { throw new Error('timeout'); }, async () => PRIME, absent), /timeout/);
});

test('harvest value follows the token: 18dp HOLLAR at par, 6dp PRIME at its oracle price', () => {
  assert.equal(harvestValue(50n * 10n ** 18n, 10n ** 8n, 18), 50n * 10n ** 8n);
  assert.equal(harvestValue(50n * 10n ** 6n, 107636435n, 6), 5381821750n);
});

function economics(harvestToken: () => string) {
  const keeper = Object.create(JuicerLooper.prototype) as any;
  Object.assign(keeper, {subLoop: LOOP, pool: LOOP, vaults: [], harvester: OLD});
  const priced: string[] = [];
  keeper.read = async (_abi: unknown, address: string, method: string, args?: string[]) => {
    if (method === 'harvestToken') return harvestToken();
    if (method === 'prime') { assert.equal(address, LOOP); return PRIME; }
    if (method === 'ADDRESSES_PROVIDER' || method === 'getPriceOracle') return LOOP;
    if (method === 'getAssetPrice') { priced.push(args![0]); return args![0] === PRIME ? 107636435n : 10n ** 8n; }
    if (method === 'decimals') return address === PRIME ? 6 : 18;
    if (method === 'lastHarvestAt') return 100n;
    assert.fail(method);
  };
  return {keeper, priced};
}

test('harvest economics value the harvester\'s own token, before and after the rewiring', async () => {
  const sponsored = CONFIG.SPONSORED_GAS, minimum = CONFIG.HARVEST_MIN_USD8, logs: string[] = [];
  const log = console.log;
  console.log = (line: string) => { logs.push(line); };
  try {
    CONFIG.SPONSORED_GAS = true;
    CONFIG.HARVEST_MIN_USD8 = 5_000_000_000n; // $50
    const prior = economics(() => { throw reverted(); });
    // 50 PRIME is ~$53.8, above the minimum
    assert.equal(await prior.keeper.harvestWorthwhile(50n * 10n ** 6n, 0n, 101n, OLD), true);
    assert.deepEqual(prior.priced, [PRIME]);
    const next = economics(() => HOLLAR);
    // read as 6dp PRIME, 49 HOLLAR would look like 49e12 PRIME; valued as HOLLAR it is $49
    assert.equal(await next.keeper.harvestWorthwhile(49n * 10n ** 18n, 0n, 101n, NEW), false);
    assert.equal(await next.keeper.harvestWorthwhile(51n * 10n ** 18n, 0n, 101n, NEW), true);
    assert.deepEqual(next.priced, [HOLLAR, HOLLAR]);
    assert.ok(logs.some(l => l.includes('valueUSD8=5100000000')));
  } finally {
    CONFIG.SPONSORED_GAS = sponsored; CONFIG.HARVEST_MIN_USD8 = minimum; console.log = log;
  }
});

async function harvestLanes(target: string, token: () => string) {
  const previous = CONFIG.EXECUTION_CONTROLLER;
  CONFIG.EXECUTION_CONTROLLER = CONTROLLER;
  const lanes: unknown[][] = [];
  const keeper = Object.create(JuicerLooper.prototype) as any;
  Object.assign(keeper, {account: {address: VAULT}, subLoop: LOOP, vaults: [VAULT]});
  keeper.publicClient = {
    readContract: async (r: any) => {
      if (r.functionName === 'executionController') return CONTROLLER;
      assert.equal(r.blockNumber, 99n);
      if (r.functionName === 'harvestToken') { assert.equal(r.address, target); return token(); }
      if (r.functionName === 'prime') { assert.equal(r.address, LOOP); return PRIME; }
      if (r.functionName === 'collateral') return COLLATERAL;
      if (r.functionName === 'lane') { lanes.push(r.args); return '0x01'; }
      if (r.functionName === 'available') return 10n ** 18n;
      if (r.functionName === 'limits') return ['0x00', 1n, 10n ** 18n];
      assert.fail(r.functionName);
    },
    simulateContract: async (r: any) => r.functionName === 'preview'
      ? {result: ['0x', [{lane: '0x01', amountIn: 10n ** 18n, amountOut: 10n ** 15n}]]}
      : {result: ['0x', [{lane: '0x01', amountIn: r.args[2][0].amountIn, amountOut: r.args[2][0].amountIn / 1000n + 1n}]]},
  };
  try {
    await keeper.quoteAction(target, '0x12345678', 'harvest', 99n, 16000000n);
  } finally { CONFIG.EXECUTION_CONTROLLER = previous; }
  return lanes;
}

test('harvest sizing quotes the lane of the token the harvester compounds', async () => {
  assert.deepEqual(await harvestLanes(NEW, () => HOLLAR), [[VAULT, HOLLAR, COLLATERAL]]);
  assert.deepEqual(await harvestLanes(OLD, () => { throw reverted(); }), [[VAULT, PRIME, COLLATERAL]]);
});

test('the keeper harvests through the loop\'s harvester and notes a stale HARVESTER_ADDRESS once', async () => {
  const calls: string[] = [], errors: string[] = [];
  const keeper = Object.create(JuicerLooper.prototype) as any;
  Object.assign(keeper, {cycle: 0, subLoop: LOOP, vaults: [VAULT], harvester: OLD, pool: ''});
  const state: Record<string, unknown> = {
    effectiveHealthFactor: 1n, targetHf: 1n, unwindTargetEquity: 0n, deleverDebtTarget: 0n, paused: false,
    emergencyPaused: false, queueHead: 0n, queueTail: 0n, queueUnwind: 0n, deleverTarget: 0n, reinvestAssets: 0n,
    mainDebt: VAULT, pendingSourceAccounting: false, pendingUnwindOf: 0n, harvestable: true, negativeCarryBps: 0n,
    deficitStop: false, yieldAccounting: VAULT, activePosition: [0n, 0n, 0n], activeFunds: 0n, equityOf: 0n,
    sourceValue: 0n, requiredSourceBacking: 0n, sourceFees: [0n, 0n], harvester: NEW,
    intentTtl: 0, pendingIntent: [0n, 0n, 0, false, 0n, 0n, 0n, 0n, 0n],
  };
  keeper.read = async (_abi: unknown, address: string, fn: string) => {
    assert.ok(fn in state, `unexpected read ${fn}`);
    if (fn === 'harvester') assert.equal(address, LOOP);
    if (fn === 'harvestable') assert.equal(address, NEW);
    return state[fn];
  };
  keeper.blockTimestamp = async () => 100n;
  keeper.readLeverage = async () => null;
  keeper.poke = async (_abi: unknown, address: string, fn: string) => {
    if (fn === 'maintainPeg') return false;
    calls.push(`${address}:${fn}`); return true;
  };
  const previous = console.error;
  console.error = (line: string) => { errors.push(String(line)); };
  try {
    await keeper.runCycle();
    await keeper.runCycle();
  } finally { console.error = previous; }
  assert.deepEqual(calls.filter(c => c.endsWith(':harvest')), [`${NEW}:harvest`, `${NEW}:harvest`]);
  assert.equal(errors.filter(e => e.includes('HARVESTER_ADDRESS')).length, 1);
});

test('a servicing lane without a fill gets a standing quote at its minimum and the oracle floor', () => {
  // 1e12 GIGAETH (18dp) at $1,408.48 into HOLLAR at $1: 0.00140848 HOLLAR, rounded up
  const q = standingQuote('0x05', 10n ** 12n, 140848000000n, 100000000n, 18, 18)!;
  assert.deepEqual(q, {lane: '0x05', amountIn: 10n ** 12n, minOut: 1408480000000000n});
  assert.equal(standingQuote('0x05', 0n, 1n, 1n, 18, 18), undefined);
  const fill = {lane: '0x05' as const, amountIn: 5n, amountOut: 10n};
  const harvest = {lane: '0x07' as const, amountIn: 50n, amountOut: 60n};
  // no servicing fill: the standing quote joins the harvest leg
  assert.deepEqual(executionQuotes([harvest], 2n, new Set(['0x05']), [q]).map(x => x.lane), ['0x07', '0x05']);
  // a measured servicing fill wins: 2x input at its unit floor
  assert.deepEqual(executionQuotes([fill], 2n, new Set(['0x05']), [q]), [{lane: '0x05', amountIn: 10n, minOut: 18n}]);
});

test('harvest legs are quoted at the surplus, not at the sale that interest left', () => {
  const quotes = [{lane: '0x07' as const, amountIn: 80n, minOut: 160n}, {lane: '0x05' as const, amountIn: 1n, minOut: 3n}];
  // 100 harvested, 20 paid Main interest, 80 sold: the leg is quoted at 100 with the same unit floor
  assert.deepEqual(harvestLegs(quotes, new Set(['0x05']), 100n),
    [{lane: '0x07', amountIn: 100n, minOut: 200n}, {lane: '0x05', amountIn: 1n, minOut: 3n}]);
  // the PRIME path sells everything: unchanged
  assert.deepEqual(harvestLegs(quotes, new Set(['0x05']), 80n), quotes);
});
