// Manual integration test. Only use a fresh, disposable Chopsticks instance at block 18219963.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { ApiPromise, WsProvider } from '@polkadot/api'
import { compactAddLength, u8aToHex } from '@polkadot/util'
import { createKeyMulti } from '@polkadot/util-crypto'
import { createWalletClient, createPublicClient, encodeFunctionData, http, parseAbi, toHex } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import { seconds } from '../observe.mjs'
import { mock } from 'node:test'
import { run } from '../bot.mjs'
import { prepare } from '../board.mjs'
import { examples } from '../examples.mjs'
import { admin, bilVault, governance, hollar, feeds, multisig, receipt, venues } from '../hydration.mjs'
import { activation, claimers, inspect, launch } from '../launch.mjs'
import { abi, json, encodeOp, controls, role } from '../policy.mjs'

const url = 'http://127.0.0.1:18634'
const provider = new WsProvider('ws://127.0.0.1:18634')
const api = await ApiPromise.create({ provider, noInitWarn: true })
const chain = {
  id: 222222,
  name: 'fork',
  nativeCurrency: { name: 'WETH', symbol: 'WETH', decimals: 18 },
  rpcUrls: { default: { http: [url] } },
}
const client = createPublicClient({ chain, transport: http(url), pollingInterval: 500 })
const account = (i) =>
  mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: i })
const send = async (tx, who = 41) => {
  const wallet = createWalletClient({ chain, transport: http(url), account: account(who) })
  const hash = await wallet.sendTransaction({ ...tx, gas: 15000000n, gasPrice: 600000000n, type: 'legacy' })
  const result = await client.waitForTransactionReceipt({ hash })
  console.log(tx.to || result.contractAddress, result.status, result.gasUsed)
  assert.equal(result.status, 'success')
  return result.contractAddress
}

async function enact(call) {
  const body = call.method
  const hash = body.hash.toHex()
  const len = body.encodedLength
  const dev = (method, args) => provider.send(method, args)
  await dev('dev_setBlockBuildMode', ['Manual'])
  await dev('dev_setStorage', [
    [[api.query.preimage.preimageFor.key([hash, len]), u8aToHex(compactAddLength(body.toU8a()))]],
  ])
  await dev('dev_setStorage', [
    {
      Preimage: {
        RequestStatusFor: [[[hash], { Requested: { maybeTicket: null, count: 1, maybeLen: len } }]],
      },
    },
  ])
  const n = (await api.rpc.chain.getHeader()).number.toNumber() + 1
  await dev('dev_setStorage', [
    {
      Scheduler: {
        Agenda: [
          [
            [n],
            [
              {
                maybeId: null,
                priority: 0,
                call: { Lookup: { hash_: hash, len } },
                maybePeriodic: null,
                origin: { system: 'Root' },
              },
            ],
          ],
        ],
      },
    },
  ])
  await dev('dev_newBlock', [{ count: 1 }])
  await dev('dev_setBlockBuildMode', ['Instant'])
  const evs = await (await api.at(await api.rpc.chain.getBlockHash(n))).query.system.events()
  const result = evs.find(({ event: e }) => api.events.scheduler.Dispatched.is(e))
  console.log('Root', n, result?.event.data.toHuman())
  assert.ok(result?.event.data.at(-1).isOk)
  assert.ok(!evs.some(({ event: e }) => e.section === 'evm' && e.method === 'ExecutedFailed'))
  return evs
}

// Exercise the exported call with the runtime's actual 2-of-2 approval and execution.
// The local scheduler supplies the signed origins. No council keys are involved.
async function nativeBoard({ vault, manager: previous }, operator, block) {
  const members = ['0x' + '11'.repeat(32), '0x' + '22'.repeat(32)]
  const council = u8aToHex(createKeyMulti(members, 2))
  const manager = council.slice(0, 42)
  const signed = (who, call) => api.tx.utility.dispatchAsFallible({ system: { Signed: who } }, call)
  const read = (functionName, ...args) => client.readContract({ address: vault, abi, functionName, args })
  const { risk, mandate } = examples({ vault, manager, operator, block })
  mandate.rules = [
    {
      id: 'board-tranche',
      rationale: 'Test a native board approval on the local fork.',
      strategyId: 0,
      when: [{ metric: 'bilShares', comparison: 'gte', value: '14000000000000000000' }],
      ops: [{ action: 'BilRequestRedeem', amount: '14000000000000000000' }],
      automatic: false,
      cooldownSeconds: 7200,
    },
  ]
  const dir = 'state-fork/council'
  mkdirSync(dir, { recursive: true })
  const options = {
    RPC_URL: url,
    RISK_FILE: dir + '/risk.json',
    MANDATE_FILE: dir + '/policy.json',
    STATE_DIR: dir,
  }
  writeFileSync(options.RISK_FILE, json(risk))
  writeFileSync(options.MANDATE_FILE, json(mandate))
  if (!process.argv.includes('--once')) process.argv.push('--once')
  if (!(await read('hasRole', role('MANAGER'), manager))) {
    const accounts = [...members, council].map((who) => [
      api.query.system.account.key(who),
      api.registry
        .createType('AccountInfo', {
          providers: 1,
          sufficients: 1,
          data: { free: '10000000000000000', reserved: 0, frozen: 0, flags: 0 },
        })
        .toHex(),
    ])
    await provider.send('dev_setStorage', [accounts])
    const change = (functionName, args) => ({
      from: admin,
      to: vault,
      gas: 500000,
      data: encodeFunctionData({ abi, functionName, args }),
    })
    await enact(
      api.tx.utility.batchAll([
        signed(council, api.tx.evmAccounts.bindEvmAddress()),
        governance(api, [
          change('revokeRole', [role('MANAGER'), previous]),
          change('unpause', [4]),
          change('grantRole', [role('MANAGER'), manager]),
        ]),
      ])
    )
  }
  async function approve(transaction) {
    const { call, hash } = multisig(api, transaction)
    const inner = api.createType('Call', call)
    const pending = () => api.query.multisig.multisigs(council, hash)
    const weight = { refTime: 1000000000000n, proofSize: 4000000 }
    if ((await pending()).isNone) {
      await enact(
        signed(
          members[0],
          api.tx.multisig.approveAsMulti(2, [members[1]], null, hash, { refTime: 0, proofSize: 0 })
        )
      )
    }
    const when = (await pending()).unwrap().when
    const events = await enact(
      signed(members[1], api.tx.multisig.asMulti(2, [members[0]], when, inner, weight))
    )
    const result = events.find(({ event: e }) => api.events.multisig.MultisigExecuted.is(e))
    console.log('Multisig decision', result?.event.data.toHuman())
    assert.ok(result?.event.data.at(-1).isOk)
    assert.ok((await pending()).isNone)
  }
  mock.timers.enable({ apis: ['Date'], now: seconds((await client.getBlock()).timestamp) * 1000 })
  let state = await run('manager', options)
  if (state.snapshot.mandate !== state.policy) {
    await approve(prepare({ kind: 'adopt', document: mandate }, state).transaction)
    state = await run('manager', options)
  }
  assert.ok(state.proposal && !state.proposal.authorized)
  await approve(prepare({ kind: 'approve', document: mandate, id: state.proposal.id }, state).transaction)
  assert.equal(await read('sequence'), BigInt(state.snapshot.sequence) + 1n)
}

// Counterfactual fork test only. The launch builder never changes BIL's own capacity.
async function depositWithRoom({ vault, manager }) {
  const external = parseAbi([
    'function setTvlCap(uint256)',
    'function maxDeposit(address) view returns (uint256)',
    'function balanceOf(address) view returns (uint256)',
  ])
  const read = (address, functionName) =>
    client.readContract({ address, functionName, abi: external, args: [vault] })
  const call = (to, functionName, args) => ({
    from: admin,
    to,
    gas: 500000,
    functionName,
    data: encodeFunctionData({ abi: to === vault ? abi : external, functionName, args }),
  })
  assert.equal(await read(bilVault, 'maxDeposit'), 0n)
  // Restore the original development manager after the multisig test.
  await enact(
    governance(api, [
      call(bilVault, 'setTvlCap', [3500000n * 10n ** 18n]),
      call(vault, 'grantRole', [role('MANAGER'), manager]),
    ])
  )
  const amount = 10n * 10n ** 18n
  assert.ok((await read(bilVault, 'maxDeposit')) >= amount)
  const before = await read(receipt, 'balanceOf')
  const idle = await read(hollar, 'balanceOf')
  const data = encodeFunctionData({
    abi,
    functionName: 'execute',
    args: [0n, [encodeOp({ action: 'BilDeposit', amount: String(amount) })]],
  })
  await client.call({ account: manager, to: vault, data })
  await send({ to: vault, data }, 44)
  assert.ok((await read(receipt, 'balanceOf')) > before)
  assert.equal(idle - (await read(hollar, 'balanceOf')), amount)
}

async function deploy() {
  assert.equal(await client.getBlockNumber(), 18219963n)
  const items = []
  for (const i of [41, 42, 43, 44, 45, 46]) {
    const who = (await api.call.evmAccountsApi.accountId(account(i).address)).toString()
    items.push([
      api.query.system.account.key(who),
      api.registry
        .createType('AccountInfo', {
          providers: 1,
          sufficients: 1,
          data: { free: '10000000000000000', reserved: 0, frozen: 0, flags: 0 },
        })
        .toHex(),
    ])
    for (const id of [20, 21, 43])
      items.push([
        api.query.tokens.accounts.key(who, id),
        api.registry
          .createType('OrmlTokensAccountData', {
            free: id === 20 ? '1000000000000000000' : '1000000000',
            reserved: 0,
            frozen: 0,
          })
          .toHex(),
      ])
  }
  await provider.send('dev_setStorage', [items])
  await enact(api.tx.evmAccounts.addContractDeployer(account(41).address))
  const libraries = {}
  async function create(name, args = []) {
    const artifact = JSON.parse(
      readFileSync(new URL('../../out/' + name + '.sol/' + name + '.json', import.meta.url))
    )
    let bytecode = artifact.bytecode.object
    for (const refs of Object.values(artifact.bytecode.linkReferences)) {
      for (const [lib, locations] of Object.entries(refs))
        for (const { start, length } of locations) {
          bytecode =
            bytecode.slice(0, 2 + start * 2) +
            libraries[lib].slice(2) +
            bytecode.slice(2 + (start + length) * 2)
        }
    }
    const { encodeDeployData } = await import('viem')
    return send({ data: encodeDeployData({ abi: artifact.abi, bytecode, args }) })
  }
  for (const name of ['Operations', 'Registry']) libraries[name] = await create(name)
  const implementation = await create('HODLARVault')
  const strategy = await create('StrategyAccount')
  const init = encodeFunctionData({
    abi,
    functionName: 'initialize',
    args: [
      '0xaa7e0000000000000000000000000000000aa7e0',
      account(42).address,
      account(43).address,
      venues,
      strategy,
    ],
  })
  const vault = await create('ERC1967Proxy', [implementation, init])
  const token = await client.readContract({ address: vault, abi, functionName: 'hodlar' })
  mkdirSync('state-fork', { recursive: true })
  writeFileSync(
    'state-fork/deploy.json',
    json({
      vault,
      token,
      upgrader: account(42).address,
      guardian: account(43).address,
      manager: account(44).address,
      pauser: account(45).address,
      operator: account(46).address,
      block: await client.getBlockNumber(),
    })
  )
}

try {
  assert.equal(await client.getChainId(), 222222)
  const stage = process.argv[2]
  assert.ok(['deploy', 'seed', 'activate', 'exercise', 'agents', 'multisig', 'bil-room'].includes(stage))
  if (stage === 'deploy') await deploy()
  else {
    const { block, operator, ...addresses } = JSON.parse(readFileSync('state-fork/deploy.json'))
    const terms = { ...addresses, ...JSON.parse(readFileSync(new URL('terms.json', import.meta.url))) }
    if (stage === 'multisig') await nativeBoard(terms, operator, block)
    else if (stage === 'bil-room') await depositWithRoom(terms)
    else {
      const status = await inspect(client, terms, ['seed', 'activate'].includes(stage) ? stage : 'live')
      console.log(json(status))
      if (stage === 'exercise') {
        const { vault } = terms
        const { risk, mandate } = examples({ ...terms, block, operator })
        risk.maxAgeSeconds = 86400 // pinned fork
        writeFileSync('state-fork/risk.json', json(risk))
        writeFileSync('state-fork/mandate.json', json(mandate))
        const read = (address, functionName, ...args) =>
          client.readContract({ address, abi: address === vault ? abi : erc, functionName, args })
        const erc = parseAbi([
          'function balanceOf(address) view returns (uint256)',
          'function approve(address,uint256) returns (bool)',
          'function transfer(address,uint256) returns (bool)',
        ])
        const call = (to, functionName, args, who = 41) =>
          send({ to, data: encodeFunctionData({ abi: to === vault ? abi : erc, functionName, args }) }, who)
        const execute = (id, ...ops) => call(vault, 'execute', [BigInt(id), ops.map(encodeOp)], 44)
        const [, , [prime], [usd], [wrapped], [lp]] = feeds
        const fee = '0x0000000000000000000000000000000100000000'
        await send({ to: vault, data: controls(mandate).adopt }, 44)
        await call(usd, 'approve', [vault, 200000000n])
        await call(vault, 'deposit', [usd, 200000000n, 0n])
        assert.equal(await read(usd, 'balanceOf', vault), 200000000n)
        await execute(0, { action: 'Swap', asset: usd, other: hollar, amount: '50000000' })
        const received = await read(hollar, 'balanceOf', vault)
        console.log('Router output', received)
        assert.ok(received >= 49750000000000000000n)
        await execute(
          2,
          { action: 'Fund', asset: usd, amount: '25000000' },
          { action: 'Supply', asset: usd, amount: '25000000' },
          { action: 'AddLiquidity', asset: wrapped, other: lp, amount: '24999999' }
        )
        const shares = await read(lp, 'balanceOf', status.accounts[1])
        console.log('LP shares', shares)
        await execute(2, { action: 'Supply', asset: lp, amount: String(shares) })
        const amount = String(shares - 1n)
        await execute(
          2,
          { action: 'Withdraw', asset: lp, amount },
          { action: 'RemoveLiquidity', asset: lp, other: hollar, amount }
        )
        const out = await read(hollar, 'balanceOf', status.accounts[1])
        console.log('LP redemption', out)
        await execute(2, { action: 'Defund', asset: hollar, amount: String(out) })
        const bilOps = [encodeOp({ action: 'BilDeposit', amount: '10000000000000000000' })]
        // The pinned BIL market has no deposit room. A refused entry must leave the vault whole.
        await assert.rejects(
          client.simulateContract({
            account: terms.manager,
            address: vault,
            abi,
            functionName: 'execute',
            args: [0n, bilOps],
          })
        )
        await execute(0, { action: 'BilRequestRedeem', amount: '10000000000000000000' })
        await call(prime, 'transfer', [vault, 100000000n])
        await call(fee, 'transfer', [vault, 50000000000000n])
        await execute(1, {
          action: 'LooperOpen',
          amount: '100000000',
          leverage: '3000000000000000000',
          feeBudget: '50000000000000',
        })
        const position = (await read(vault, 'getStrategy', 1n)).account
        console.log('PRIME position', position)
        assert.ok(!/^0x0+$/.test(position))
        const { missingClaimers } = await inspect(client, terms, 'claimers')
        assert.deepEqual(missingClaimers, [position])
        await enact(governance(api, claimers(terms, missingClaimers)))
      } else if (stage === 'agents') {
        const { vault } = terms
        const { risk, mandate } = examples({ ...terms, block, operator })
        // Keep time local to this historical fork. The bot itself always uses wall clock time.
        mock.timers.enable({ apis: ['Date'], now: seconds((await client.getBlock()).timestamp) * 1000 })
        if (!process.argv.includes('--once')) process.argv.push('--once')
        risk.maxAgeSeconds = 300
        mandate.validitySeconds = 7200
        mandate.rules = [false, true].map((automatic, i) => ({
          id: automatic ? 'auto-test' : 'board-test',
          rationale: 'Queue a test BIL tranche on the fork.',
          strategyId: 0,
          when: [{ metric: 'bilShares', comparison: 'gte', value: '20000000000000000000' }],
          ops: [{ action: 'BilRequestRedeem', amount: String((12n + BigInt(i)) * 10n ** 18n) }],
          automatic,
          cooldownSeconds: 7200,
        }))
        risk.permissions.at(-1).actions.push('BilRequestRedeem')
        const dir = 'state-fork/agents'
        mkdirSync(dir, { recursive: true })
        const options = {
          RPC_URL: url,
          RISK_FILE: dir + '/risk.json',
          MANDATE_FILE: dir + '/policy.json',
          STATE_DIR: dir,
        }
        writeFileSync(options.RISK_FILE, json(risk))
        writeFileSync(options.MANDATE_FILE, json(mandate))
        const calls = controls(mandate)
        await send({ to: vault, data: calls.adopt }, 44)
        const sequence = await client.readContract({ address: vault, abi, functionName: 'sequence' })
        await send({ to: vault, data: controls(mandate, sequence).delegate }, 44)
        const board = await run('manager', options)
        assert.ok(board.proposal && !board.proposal.authorized)
        const { transaction } = prepare(
          { kind: 'approve', document: mandate, id: board.proposal.id },
          board,
          board.snapshot.time
        )
        console.log('Board call', multisig(api, transaction).hash)
        await send({ to: vault, data: transaction.data }, 44)
        const automated = await run('manager', {
          ...options,
          BROADCAST: 'yes',
          OPERATOR_KEY: toHex(account(46).getHdKey().privateKey),
        })
        assert.ok(automated.executed?.hash)
        // Independent pauser disagrees with the delegated action.
        risk.permissions.pop()
        writeFileSync(options.RISK_FILE, json(risk))
        const paused = await run('pauser', {
          ...options,
          BROADCAST: 'yes',
          PAUSER_KEY: toHex(account(45).getHdKey().privateKey),
        })
        assert.ok(paused.pause?.hash)
        assert.equal(await client.readContract({ address: vault, abi, functionName: 'paused' }), 4)
      } else if (stage === 'seed') {
        writeFileSync('state-fork/launch.json', json(terms))
        await enact(governance(api, launch(terms)))
        console.log(json(await inspect(client, terms, 'activate')))
      } else if (stage === 'activate') {
        await enact(governance(api, activation(terms, status.accounts)))
        console.log(json(await inspect(client, terms, 'live')))
      }
    }
  }
} finally {
  await api.disconnect()
}
