// A vault implementation upgrade on a local chopsticks fork of mainnet. The deploy and the proposal run unchanged:
// launch-rehearsal.mjs prepare, vault-impl-deploy.mjs --fork, vault-upgrade-proposal.mjs, launch-rehearsal.mjs
// enact <proposal.hex> --whitelist. Storage writes stay here and on local endpoints.
//   snapshot             the proxy's raw storage, queue and views before the enactment
//   check <plan.json> <launch rehearsal report>
//                        after it: Upgraded(impl) in the enactment block, the impl slot moved, nothing else changed
//   rebalance [execute]  the keeper's rebalance: direct, as in intent mode, or through ExecutionController.execute
//   unwinds              the next request's delay moved to now: it waits on a running de-lever, starts once settled
//   settle               the loop's unwind sold through the router as the keeper's quoted pokeRepay, then pokeSettle,
//                        until the de-lever and started exits are done (the fork has no ICE solver)
// WS (default ws://127.0.0.1:18098), JUICER_VAULT (default jETH), JUICER_ARTIFACT_DIR,
// JUICER_REHEARSAL_REPORT (default /tmp/juicer-vault-upgrade-rehearsal.json)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {artifact} from './native-artifacts.mjs';
const require=createRequire(import.meta.url);
const {ApiPromise,WsProvider}=require('@polkadot/api');
const {blake2AsHex}=require('@polkadot/util-crypto');
const {compactToU8a,hexToU8a,u8aToHex,u8aConcat}=require('@polkadot/util');
const v=require('viem');
const {mnemonicToAccount}=require('viem/accounts');
const [cmd,arg]=process.argv.slice(2);
const WS=process.env.WS||'ws://127.0.0.1:18098',RPC=WS.replace(/^ws/,'http');
assert.match(new URL(WS).hostname,/^(127\.0\.0\.1|localhost)$/,'the rehearsal writes storage: local forks only');
const REPORT=process.env.JUICER_REHEARSAL_REPORT||'/tmp/juicer-vault-upgrade-rehearsal.json';
const report=existsSync(REPORT)?JSON.parse(readFileSync(REPORT,'utf8')):{};
const json=x=>JSON.stringify(x,(_,y)=>typeof y==='bigint'?y.toString():y,2)+'\n';
const save=()=>writeFileSync(REPORT,json(report));
const VAULT=v.getAddress(process.env.JUICER_VAULT??'0x98db179d65b8abc53946bd89b3433a4fd3bfb60c');
const GOV='0xAa7e0000000000000000000000000000000Aa7e0';
const IMPL_SLOT='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const keeper=mnemonicToAccount('test test test test test test test test test test test junk',{addressIndex:22});
const events=name=>artifact(name).abi.filter(x=>x.type==='event');
const vaultAbi=[...artifact('CollateralVault').abi,...events('CompoundLogic')];
const loopAbi=[...artifact('SubLoop').abi,...events('SubLoopLogic')];
const ledgerAbi=artifact('JuicerMainDebt').abi,controlAbi=artifact('ExecutionController').abi;
const erc20=v.parseAbi(['function balanceOf(address) view returns (uint256)']);
const accountAbi=v.parseAbi(['function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)']);
const provider=new WsProvider(WS,2500,{},600000);
const api=await ApiPromise.create({provider,noInitWarn:true});
const send=(method,params)=>provider.send(method,params);
const head=async()=>(await api.rpc.chain.getHeader()).number.toNumber();
const chain={id:222222,name:'Hydration fork',nativeCurrency:{name:'WETH',symbol:'WETH',decimals:18},rpcUrls:{default:{http:[RPC]}}};
const pub=v.createPublicClient({chain,transport:v.http(RPC,{timeout:180000}),pollingInterval:500,cacheTime:0});
const read=(address,abi,functionName,args=[])=>pub.readContract({address,abi,functionName,args});
const word=async(address,slot)=>(await api.query.evm.accountStorages(address,slot)).toHex();
const slotHex=n=>v.toHex(n,{size:32});
const mapSlot=(key,slot)=>v.keccak256(v.encodeAbiParameters([{type:'uint256'},{type:'uint256'}],[BigInt(key),BigInt(slot)]));
const now=async()=>BigInt((await api.query.timestamp.now()).toString())/1000n;

const decoded=logs=>{
 const out=[];
 for(const l of logs)for(const abi of [vaultAbi,loopAbi,ledgerAbi,controlAbi]){
  try{const e=v.decodeEventLog({abi,data:l.data,topics:l.topics});out.push({address:l.address,event:e.eventName,args:e.args});break;}catch{}
 }
 return out;
};
async function transact(address,abi,functionName,args=[],gas=8_000_000n){
 const wallet=v.createWalletClient({account:keeper,chain,transport:v.http(RPC,{timeout:180000})}),gasPrice=await pub.getGasPrice()*2n;
 let hash;
 for(let attempt=0;;attempt++){
  try{hash=await wallet.writeContract({address,abi,functionName,args,gas,gasPrice:gasPrice+BigInt(attempt),type:'legacy'});break;}
  catch(e){if(attempt>=3||!String(e).includes('Expected input with 32 bytes'))throw e;}
 }
 const r=await pub.waitForTransactionReceipt({hash,timeout:240000});
 return {hash,r,logs:decoded(r.logs)};
}
// a call through the scheduler with Root's origin, as a referendum's enactment dispatches it
async function rootCall(call,label){
 const hex=call.method.toHex(),hash=blake2AsHex(hex),len=(hex.length-2)/2,body=hexToU8a(hex);
 await send('dev_setStorage',[[[api.query.preimage.preimageFor.key([hash,len]),u8aToHex(u8aConcat(compactToU8a(body.length),body))]]]);
 await send('dev_setStorage',[{Preimage:{RequestStatusFor:[[[hash],{Requested:{maybeTicket:null,count:1,maybeLen:len}}]]}}]);
 const t=(await head())+1;
 await send('dev_setStorage',[{Scheduler:{Agenda:[[[t],[{maybeId:null,priority:0,call:{Lookup:{hash_:hash,len}},maybePeriodic:null,origin:{system:'Root'}}]]]}}]);
 await send('dev_newBlock',[{count:1}]);
 const evs=(await (await api.at(await api.rpc.chain.getBlockHash(t))).query.system.events()).map(({event})=>event);
 const bad=evs.filter(e=>/ExecutedFailed|ExtrinsicFailed|BatchInterrupted/.test(e.method)||/"err"/i.test(JSON.stringify(e.data.toJSON()))&&/Dispatched/.test(e.method));
 assert.equal(bad.length,0,`${label}: ${bad.map(e=>`${e.section}.${e.method} ${JSON.stringify(e.data.toJSON())}`).join('; ')}`);
 return t;
}
const asGov=(to,data)=>api.tx.dispatcher.dispatchAsAaveManager(api.tx.evm.call(GOV,to,data,0,1_000_000,600_000_000,null,null,[],[]));

async function state(){
 const s={block:await head(),timestamp:await now()};
 for(const f of ['deleverTarget','pendingWithdrawalShares','queueHead','queueUnwind','queueTail','loopShares','syntheticSupplied',
  'reinvestAssets','totalSupply','totalAssets','totalQueuedShares','totalQueuedDebt','totalQueuedCollateral','availableHollar','roundingReserve'])
  s[f]=await read(VAULT,vaultAbi,f);
 const [pool,ledger,loop,debtToken]=await Promise.all(['pool','mainDebt','yieldSource','hollarDebtToken'].map(f=>read(VAULT,vaultAbi,f)));
 const [coll8,debt8,,,,hf]=await read(pool,accountAbi,'getUserAccountData',[VAULT]);
 Object.assign(s,{debt:await read(debtToken,erc20,'balanceOf',[VAULT]),coll8,debt8,hf,
  ltvBps:debt8*10_000n/(coll8-s.syntheticSupplied/10n**10n),
  pendingUnwindOf:await read(loop,loopAbi,'pendingUnwindOf',[VAULT]),activeSourceRemaining:await read(ledger,ledgerAbi,'activeSourceRemaining'),
  pendingSourceAccounting:await read(ledger,ledgerAbi,'pendingSourceAccounting'),intentTtl:await read(loop,loopAbi,'intentTtl'),
  unwindTargetEquity:await read(loop,loopAbi,'unwindTargetEquity')});
 return s;
}
const show=s=>`block ${s.block} LTV ${(Number(s.ltvBps)/100).toFixed(2)}% debt ${(Number(s.debt/10n**14n)/1e4).toFixed(2)} HF ${(Number(s.hf/10n**14n)/1e4).toFixed(4)} `
 +`deleverTarget ${s.deleverTarget} loop pending ${s.pendingUnwindOf} queue ${s.queueHead}/${s.queueUnwind}/${s.queueTail}`;

async function snapshot(){
 const raw={};
 // the vault's declared storage ends at slot 461 (forge inspect storageLayout)
 for(let i=0;i<=470;i++)raw[i]=await word(VAULT,slotHex(i));
 const s=await state(),requests={};
 for(let i=0n;i<s.queueTail;i++){
  requests[i]={redemption:await read(VAULT,vaultAbi,'redemptions',[i]),eligibleAt:await read(VAULT,vaultAbi,'unwindEligibleAt',[i]),
   claimed:await read(VAULT,vaultAbi,'claimedCollateral',[i])};
 }
 const roles={};
 for(const r of ['DEFAULT_ADMIN_ROLE','ADMIN_ROLE','UPGRADER_ROLE','GUARDIAN_ROLE','DEPOSIT_GUARDIAN_ROLE']){
  const id=r==='DEFAULT_ADMIN_ROLE'?v.zeroHash:v.keccak256(v.toHex(r));
  roles[r]=await read(VAULT,vaultAbi,'hasRole',[id,GOV]);
 }
 return {impl:v.getAddress(v.slice(await word(VAULT,IMPL_SLOT),12)),raw,state:s,requests,roles};
}

try{
 assert.equal(Number(await send('eth_chainId',[])),222222);
 if(cmd==='snapshot'){
  report.before=await snapshot();save();
  console.log('SNAPSHOT impl',report.before.impl,show(report.before.state));
 }else if(cmd==='check'){
  const plan=JSON.parse(readFileSync(arg,'utf8')),before=report.before,after=await snapshot();
  assert.ok(before,'snapshot first');
  assert.equal(after.impl,v.getAddress(plan.impl),'the proxy does not run the new implementation');
  const changed=Object.keys(before.raw).filter(i=>before.raw[i]!==after.raw[i]);
  assert.deepEqual(changed,[],`raw slots changed: ${changed}`);
  assert.equal(json(after.requests),json(before.requests),'requests changed');
  assert.equal(json(after.roles),json(before.roles),'roles changed');
  for(const k of ['deleverTarget','pendingWithdrawalShares','queueHead','queueUnwind','queueTail','loopShares','syntheticSupplied','totalSupply'])
   assert.equal(String(after.state[k]),String(before.state[k]),`${k} changed`);
  // the enactment block's evm logs: Upgraded(impl) from the proxy
  const enacted=JSON.parse(readFileSync(process.argv[4],'utf8')).referendum.enactmentBlock;
  const evs=(await (await api.at(await api.rpc.chain.getBlockHash(enacted))).query.system.events()).map(({event})=>event);
  const upgraded=evs.filter(e=>e.section==='evm'&&e.method==='Log').map(e=>e.data[0].toJSON())
   .find(l=>l.address.toLowerCase()===VAULT.toLowerCase()&&l.topics[0]===v.keccak256(v.toHex('Upgraded(address)')));
  assert.ok(upgraded&&v.getAddress(v.slice(upgraded.topics[1],12))===after.impl,'no Upgraded(impl) in the enactment block');
  report.after={impl:after.impl,enactmentBlock:enacted,state:after.state,rawSlotsCompared:Object.keys(before.raw).length,
   requestsCompared:Object.keys(before.requests).length};save();
  console.log('CHECKED Upgraded',after.impl,'at',enacted,`raw slots 0..470, ${Object.keys(before.requests).length} requests and roles unchanged`,show(after.state));
 }else if(cmd==='rebalance'){
  await send('dev_setBlockBuildMode',['Instant']);
  const data=v.encodeFunctionData({abi:vaultAbi,functionName:'rebalance'});
  const control=await read(VAULT,vaultAbi,'executionController');
  const before=await state();
  // both paths simulated on the same state, then the chosen one sent
  const direct=await pub.call({account:keeper.address,to:VAULT,data,gas:8_000_000n});
  // bound to the block before the head, as the keeper quotes: a call at the head reads its own blockhash as zero
  const n=await head()-1,quotedHash=(await api.query.ethereum.blockHash(n)).toHex(),deadline=await now()+50n;
  const executeData=v.encodeFunctionData({abi:controlAbi,functionName:'execute',args:[VAULT,data,BigInt(n),quotedHash,deadline,[]]});
  const viaController=await pub.call({account:keeper.address,to:control,data:executeData,gas:8_000_000n});
  const work=v.decodeFunctionResult({abi:vaultAbi,functionName:'rebalance',data:direct.data});
  const controllerWork=v.decodeAbiParameters([{type:'uint256'}],v.decodeAbiParameters([{type:'bytes'}],viaController.data)[0])[0];
  console.log('SIMULATED rebalance work direct',work,'through execute',controllerWork);
  const sent=arg==='execute'
   ?await transact(control,controlAbi,'execute',[VAULT,data,BigInt(n),quotedHash,deadline,[]])
   :await transact(VAULT,vaultAbi,'rebalance');
  assert.equal(sent.r.status,'success','rebalance reverted');
  const after=await state();
  report.rebalance={path:arg==='execute'?'ExecutionController.execute':'direct',simulated:{direct:work,execute:controllerWork},tx:sent.hash,
   block:Number(sent.r.blockNumber),gasUsed:sent.r.gasUsed,events:sent.logs,before,after};save();
  for(const e of sent.logs)console.log('  EVENT',e.event,json(e.args).replace(/\s+/g,' '));
  console.log('BEFORE',show(before));
  console.log('AFTER ',show(after));
 }else if(cmd==='unwinds'){
  await send('dev_setBlockBuildMode',['Instant']);
  const s=await state();
  assert.ok(s.queueTail>s.queueUnwind,'no waiting request');
  const id=s.queueUnwind,eligibleAt=await read(VAULT,vaultAbi,'unwindEligibleAt',[id]),t=await now();
  // fixture: the request's delay ends now instead of in days
  if(eligibleAt>t){
   await send('dev_setStorage',[[[api.query.evm.accountStorages.key(VAULT,mapSlot(id,427)),slotHex(t-1n)]]]);
   assert.equal(await read(VAULT,vaultAbi,'unwindEligibleAt',[id]),t-1n,'unwindEligibleAt is not at slot 427');
  }
  const sent=await transact(VAULT,vaultAbi,'startUnwinds',[8n]);
  assert.equal(sent.r.status,'success','startUnwinds reverted');
  const after=await state(),started=sent.logs.filter(e=>e.event==='UnwindStarted');
  const waited=s.deleverTarget!==0n||s.activeSourceRemaining!==0n;
  if(waited)assert.equal(after.queueUnwind,s.queueUnwind,'an exit started under a running de-lever');
  else assert.ok(after.queueUnwind>s.queueUnwind&&started.length>0,'no exit started after the de-lever settled');
  (report.unwinds??=[]).push({request:id,originalEligibleAt:eligibleAt,deleverTarget:s.deleverTarget,activeSourceRemaining:s.activeSourceRemaining,
   queueUnwind:[s.queueUnwind,after.queueUnwind],started:started.map(e=>e.args),tx:sent.hash});save();
  console.log(waited?'WAITED':'STARTED',`request ${id} (eligible ${new Date(Number(eligibleAt)*1000).toISOString()}),`,
   `deleverTarget ${s.deleverTarget}, queueUnwind ${s.queueUnwind} → ${after.queueUnwind}`,...started.map(e=>json(e.args).replace(/\s+/g,' ')));
 }else if(cmd==='settle'){
  await send('dev_setBlockBuildMode',['Instant']);
  const loop=await read(VAULT,vaultAbi,'yieldSource'),control=await read(VAULT,vaultAbi,'executionController');
  const rows=report.settle??={steps:[]};
  if(await read(loop,loopAbi,'intentTtl')!==0){
   // fixture: router mode, as no solver fills an ICE intent on the fork
   const drift=await read(loop,loopAbi,'intentDriftBps');
   rows.routerMode=await rootCall(asGov(loop,v.encodeFunctionData({abi:loopAbi,functionName:'configureIntents',args:[0,drift]})),'configureIntents(0)');
   console.log('FIXTURE loop.configureIntents(0,',drift,') at',rows.routerMode);
  }
  const pokeRepay=v.encodeFunctionData({abi:loopAbi,functionName:'pokeRepay'});
  for(let i=0;i<200;i++){
   const s=await state();
   if(s.deleverTarget===0n&&s.activeSourceRemaining===0n&&s.queueHead===s.queueUnwind&&s.pendingUnwindOf===0n&&!s.pendingSourceAccounting)break;
   // the keeper's guarded path: preview the sale, bind it to a block, execute with the measured fill less 1%
   let step={block:s.block,ltvBps:s.ltvBps,deleverTarget:s.deleverTarget,pendingUnwindOf:s.pendingUnwindOf};
   if(s.unwindTargetEquity>0n){
    const preview=await pub.call({account:keeper.address,to:control,data:v.encodeFunctionData({abi:controlAbi,functionName:'preview',args:[loop,pokeRepay]}),gas:8_000_000n});
    const [,fills]=v.decodeFunctionResult({abi:controlAbi,functionName:'preview',data:preview.data});
    const quotes=fills.filter(f=>f.amountOut>0n).map(f=>({lane:f.lane,amountIn:f.amountIn,minOut:f.amountOut*99n/100n}));
    if(quotes.length){
     const n=await head()-1;
     const sent=await transact(control,controlAbi,'execute',[loop,pokeRepay,BigInt(n),(await api.query.ethereum.blockHash(n)).toHex(),await now()+50n,quotes]);
     assert.equal(sent.r.status,'success','quoted pokeRepay reverted');
     step.sold=quotes.map(q=>q.amountIn);step.repayTx=sent.hash;
    }else step.paced=true;
   }
   const settled=await transact(VAULT,vaultAbi,'pokeSettle');
   assert.equal(settled.r.status,'success','pokeSettle reverted');
   step.settleTx=settled.hash;step.settled=settled.logs.filter(e=>e.event==='RedeemSettled').map(e=>e.args);
   rows.steps.push(step);save();
   console.log('STEP',i,step.sold?`sold ${step.sold}`:step.paced?'paced':'settle only',show(await state()));
   // the lane's pacing interval is 60 s; let the next sale's window open
   if(step.paced||step.sold)await send('dev_newBlock',[{count:10}]);
  }
  rows.final=await state();save();
  console.log('SETTLED',show(rows.final));
 }else throw Error(`unknown command ${cmd}`);
}finally{await api.disconnect();}
