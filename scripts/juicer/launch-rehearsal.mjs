// The launch, end to end on a local chopsticks fork of mainnet. Test fixtures (storage writes, public dev
// keys) are confined here and to local endpoints; the deploy and the proposal run unchanged.
//   prepare               whitelist and fund the dev deployer, keeper and user; instant blocks for the deploy. a
//                         stableswap share is never storage-funded: the user buys it through its pool
//   enact <hex file>      note, submit, pass and enact the ONE Root referendum, then every scheduled batch;
//                         --whitelist: a TC majority whitelists the call, a WhitelistedCaller referendum dispatches it
//   rebalance <manifest>  the first keeper rebalance: governance's bootstrap into the loop, before readiness
//   smoke <manifest>      a collateral deposit, a keeper rebalance and intent, a headroom exit and exact claims
//   committee <manifest>  the committee's pause and rate powers through a TC motion; governance lifts them after
// WS (default ws://127.0.0.1:18098), JUICER_REHEARSAL_REPORT (default /tmp/juicer-launch-rehearsal.json),
// JUICER_LAUNCH_VAULTS (the user is funded with each launch collateral)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
const require=createRequire(import.meta.url);
const {ApiPromise,WsProvider,Keyring}=require('@polkadot/api');
const {blake2AsHex,blake2AsU8a,cryptoWaitReady}=require('@polkadot/util-crypto');
const {bnToU8a,compactToU8a,hexToU8a,stringToU8a,u8aToHex,u8aConcat}=require('@polkadot/util');
const v=require('viem');
const {mnemonicToAccount}=require('viem/accounts');
const {launchVaults,DISPATCH,token}=await import('./launch-manifest.mjs');
const {buyMax}=await import('./lark-collateral.mjs');
const [cmd,arg]=process.argv.slice(2);
const WS=process.env.WS||'ws://127.0.0.1:18098',RPC=WS.replace(/^ws/,'http');
assert.match(new URL(WS).hostname,/^(127\.0\.0\.1|localhost)$/,'the rehearsal writes storage: local forks only');
const REPORT=process.env.JUICER_REHEARSAL_REPORT||'/tmp/juicer-launch-rehearsal.json';
const report=existsSync(REPORT)?JSON.parse(readFileSync(REPORT,'utf8')):{};
const save=()=>writeFileSync(REPORT,JSON.stringify(report,(_,x)=>typeof x==='bigint'?x.toString():x,2)+'\n');
const dev=i=>mnemonicToAccount('test test test test test test test test test test test junk',{addressIndex:i});
const deployer=dev(Number(process.env.JUICER_DEPLOYER_INDEX??21)),keeper=dev(22),user=dev(23);
const WETH=20,GOV='0xAa7e0000000000000000000000000000000Aa7e0',ORACLE='0xAD33C0F0C42C5A0EAA65b5895D2BdB20cb6E8760';
// the smoke's deposit by collateral, about $1,000: 0.5 GIGAETH, 0.01 tBTC
const SMOKE={4200:{amount:5n*10n**17n,symbol:'GIGAETH'},1000765:{amount:10n**16n,symbol:'tBTC'}};
const provider=new WsProvider(WS,2500,{},600000);
const api=await ApiPromise.create({provider,noInitWarn:true});
const send=(method,params)=>provider.send(method,params);
const head=async()=>(await api.rpc.chain.getHeader()).number.toNumber();
const account=async address=>(await api.call.evmAccountsApi.accountId(address)).toString();
const chain={id:222222,name:'Hydration fork',nativeCurrency:{name:'WETH',symbol:'WETH',decimals:18},rpcUrls:{default:{http:[RPC]}}};
const pub=v.createPublicClient({chain,transport:v.http(RPC,{timeout:180000}),pollingInterval:500,cacheTime:0});
async function fund(address,balances,native){
 const who=native??await account(address),items=[];
 for(const [id,amount]of balances){
  assert.ok(id===0||(await api.query.stableswap.pools(id)).isNone,`${id} is a stableswap share: buy it through its pool`);
  if(id===0)items.push([api.query.system.account.key(who),api.registry.createType('AccountInfo',{nonce:(await api.query.system.account(who)).nonce,providers:1,sufficients:1,data:{free:amount.toString(),reserved:0,frozen:0,flags:0}}).toHex()]);
  else items.push([api.query.tokens.accounts.key(who,id),api.registry.createType('OrmlTokensAccountData',{free:amount.toString(),reserved:0,frozen:0}).toHex()]);
 }
 await send('dev_setStorage',[items]);
 return who;
}

// a dev key's EVM call with explicit gas: frontier's estimate can false-revert on precompile-heavy calls
const transact=(who,address,a,functionName,args=[],gas=6_000_000n)=>evmSend(who,address,v.encodeFunctionData({abi:a,functionName,args}),gas);
async function evmSend(who,to,data,gas){
 const wallet=v.createWalletClient({account:who,chain,transport:v.http(RPC,{timeout:180000})}),gasPrice=await pub.getGasPrice()*2n;
 let hash;
 for(let attempt=0;;attempt++){
  try{hash=await wallet.sendTransaction({to,data,gas,gasPrice:gasPrice+BigInt(attempt),type:'legacy'});break;}
  catch(e){if(attempt>=3||!String(e).includes('Expected input with 32 bytes'))throw e;}
 }
 return {hash,r:await pub.waitForTransactionReceipt({hash,timeout:240000})};
}

// events that mean a call inside the referendum did not do its job
const failed=e=>{
 const k=`${e.section}.${e.method}`;
 if(/^(evm\.ExecutedFailed|utility\.BatchInterrupted|utility\.ItemFailed|system\.ExtrinsicFailed|scheduler\.(CallUnavailable|PermanentlyOverweight|RetryFailed))$/.test(k))return true;
 const data=JSON.stringify(e.data.toJSON());
 if(/^(scheduler\.Dispatched|dispatcher\.TreasuryManagerCallDispatched|utility\.DispatchedAs|dispatcher\.(AaveManager|EmergencyAdmin)CallDispatched)$/.test(k))return /"err"/i.test(data);
 return /DispatchError/.test(data);
};
const eventsAt=async n=>(await (await api.at(await api.rpc.chain.getBlockHash(n))).query.system.events()).map(({event})=>event);
// the vault a step exercises: the first JUICER_LAUNCH_VAULTS names, so a later vault's rehearsal never deposits into a
// launched one (jETH sits at its cap)
const pickVault=m=>{const keys=(process.env.JUICER_LAUNCH_VAULTS||'').split(',').map(k=>k.trim()).filter(Boolean);
 const vault=m.vaults.find(x=>x.address&&(!keys.length||x.key===keys[0]));assert.ok(vault,`no deployed vault ${keys[0]} in the manifest`);return vault;};
const newBlocks=async(count=1)=>{await send('dev_newBlock',[{count}]);return head();};
// a call through the scheduler with the origin a referendum alarm or a motion would give it
async function scheduled(call,origin){
 const hex=call.method.toHex(),hash=blake2AsHex(hex),len=(hex.length-2)/2,body=hexToU8a(hex);
 await send('dev_setStorage',[[[api.query.preimage.preimageFor.key([hash,len]),u8aToHex(u8aConcat(compactToU8a(body.length),body))]]]);
 await send('dev_setStorage',[{Preimage:{RequestStatusFor:[[[hash],{Requested:{maybeTicket:null,count:1,maybeLen:len}}]]}}]);
 const t=(await head())+1;
 await send('dev_setStorage',[{Scheduler:{Agenda:[[[t],[{maybeId:null,priority:0,call:{Lookup:{hash_:hash,len}},maybePeriodic:null,origin}]]]}}]);
 await newBlocks();
 return {t,events:await eventsAt(t)};
}
async function rootCall(call,label){
 const {t,events}=await scheduled(call,{system:'Root'});
 const bad=events.filter(failed);
 assert.equal(bad.length,0,`${label}: ${bad.map(e=>`${e.section}.${e.method} ${JSON.stringify(e.data.toJSON())}`).join('; ')}`);
 return t;
}
// a share comes out of its own pool: the treasury (storage only when it is short) pays a base token whose stored
// route ends in that pool, and the user sells it in through the dispatch precompile
async function poolShare(who,id,amount){
 const free=async(asset,a)=>(await api.call.currenciesApi.account(asset,a)).free.toBigInt();
 const meta=async asset=>(await api.query.assetRegistry.assets(asset)).unwrap();
 const price=asset=>pub.readContract({address:ORACLE,abi:v.parseAbi(['function getAssetPrice(address) view returns (uint256)']),functionName:'getAssetPrice',args:[token(asset)]}).catch(()=>null);
 const treasury=api.registry.createType('AccountId',u8aConcat(stringToU8a('modl'),api.consts.treasury.palletId.toU8a(),new Uint8Array(20))).toString();
 const pool=u8aToHex(blake2AsU8a(u8aConcat(stringToU8a('sts'),bnToU8a(id,{bitLength:32,isLe:true})),256));
 const assets=(await api.query.stableswap.pools(id)).unwrap().assets.map(x=>x.toNumber()),acct=await account(who.address);
 const priceOut=await price(id),decimalsOut=Number((await meta(id)).decimals.toString()),routes=[];
 assert.ok(priceOut,`no oracle price for ${id}`);
 for(const [k,r]of await api.query.router.routes.entries()){
  const base=k.args[0].assetIn.toNumber(),route=r.unwrap(),last=route[route.length-1];
  if(k.args[0].assetOut.toNumber()!==id||!last.pool.isStableswap||last.pool.asStableswap.toNumber()!==id)continue;
  const m=await meta(base),priceIn=await price(base);
  if(m.assetType.toString()!=='Token'||!priceIn)continue;
  routes.push({base,route,need:buyMax(amount,{priceIn,priceOut,decimalsIn:Number(m.decimals.toString()),decimalsOut},300n),held:await free(base,treasury)});
 }
 const c=routes.find(x=>x.held>=x.need)??routes[0];
 assert.ok(c,`no stored route into ${id} through its own pool`);
 if(c.held>=c.need)await rootCall(api.tx.dispatcher.dispatchAsTreasury(api.tx.currencies.transfer(acct,c.base,c.need.toString())),`treasury pays ${c.need} of ${c.base}`);
 else await fund(null,[[c.base,c.need]],acct);
 const state=async()=>({issuance:(await api.query.tokens.totalIssuance(id)).toBigInt(),reserves:await Promise.all(assets.map(a=>free(a,pool))),base:await free(c.base,acct),share:await free(id,acct)});
 const before=await state();
 const {hash,r}=await evmSend(who,DISPATCH,api.tx.router.sell(c.base,id,c.need.toString(),amount.toString(),c.route).method.toHex(),3_000_000n);
 assert.equal(r.status,'success',`router.sell ${c.base} → ${id} reverted`);
 const after=await state(),minted=after.issuance-before.issuance,received=after.share-before.share,i=assets.indexOf(c.route[c.route.length-1].assetIn.toNumber());
 assert.ok(received>=amount,`bought ${received} of ${id}, short of ${amount}`);
 assert.equal(minted,received,'the share issuance moved by other than the user\'s buy');
 assert.ok(after.reserves[i]>before.reserves[i]&&after.reserves.every((x,j)=>x>=before.reserves[j]),'the pool\'s reserves did not back the new shares');
 const row={asset:id,pool,assets,base:c.base,route:c.route.toJSON(),funded:c.held>=c.need?'treasury':'storage',spent:before.base-after.base,received,tx:hash,block:Number(r.blockNumber),
  issuance:{before:before.issuance,after:after.issuance},reserves:{before:before.reserves,after:after.reserves}};
 console.log('SHARE',id,'from',row.funded,c.base,'spent',row.spent.toString(),'received',received.toString(),'issuance +',minted.toString(),
  'reserves +',after.reserves.map((x,j)=>`${assets[j]}:${x-before.reserves[j]}`).join(' '));
 return row;
}
async function signed(signer,tx,label){
 await tx.signAsync(signer,{nonce:-1});
 const hash=(await api.rpc.author.submitExtrinsic(tx)).toHex(),n=await newBlocks();
 const events=(await (await api.at(await api.rpc.chain.getBlockHash(n))).query.system.events());
 const mine=events.filter(({phase})=>phase.isApplyExtrinsic).map(({event})=>event);
 const fail=mine.find(e=>e.section==='system'&&e.method==='ExtrinsicFailed');
 assert.ok(!fail,`${label}: ${fail&&JSON.stringify(fail.data.toHuman())}`);
 console.log('SIGNED',label,'block',n,hash);
 return {block:n,events:mine};
}
async function enact(file,whitelisted){
 await cryptoWaitReady();
 await send('dev_setBlockBuildMode',['Manual']);
 let call=api.createType('Call',readFileSync(file,'utf8').trim());
 const alice=new Keyring({type:'sr25519',ss58Format:63}).addFromUri('//Alice');
 await fund(null,[[0,10_000_000n*10n**12n]],alice.address);
 const r=report.referendum={launchCall:{hash:call.hash.toHex(),len:call.encodedLength},startBlock:await head()};save();
 if(whitelisted){
  // the motion's close, as the collective dispatches it: a bare TC majority whitelists the launch call
  const members=(await api.query.technicalCommittee.members()).length,yes=Math.ceil(members/2);
  // JUICER_WHITELIST: whitelist-proposal.mjs's motion as submitted, with the stale hashes it removes
  const w=process.env.JUICER_WHITELIST?JSON.parse(readFileSync(process.env.JUICER_WHITELIST,'utf8')):null;
  if(w)assert.equal(w.inner.hash,call.hash.toHex(),'JUICER_WHITELIST whitelists another call');
  const proposal=w?api.createType('Call',w.motion.proposal):api.tx.whitelist.whitelistCall(call.hash).method,remove=w?.motion.remove??[];
  for(const h of remove)assert.ok((await api.query.whitelist.whitelistedCall(h)).isSome,`${h} is not whitelisted before the motion`);
  const {t,events}=await scheduled({method:proposal},{technicalCommittee:{members:[yes,members]}});
  const bad=events.filter(failed);
  assert.equal(bad.length,0,`the whitelist motion: ${bad.map(e=>`${e.section}.${e.method} ${JSON.stringify(e.data.toJSON())}`).join('; ')}`);
  assert.ok((await api.query.whitelist.whitelistedCall(call.hash)).isSome,'the launch call is not whitelisted');
  for(const h of remove)assert.ok((await api.query.whitelist.whitelistedCall(h)).isNone,`${h} is still whitelisted`);
  r.whitelist={motion:`TC ${yes}/${members}`,block:t,proposalHash:proposal.hash.toHex(),removed:remove,
   events:events.filter(e=>e.section==='whitelist').map(e=>`${e.section}.${e.method} ${JSON.stringify(e.data.toJSON())}`)};
  call=api.tx.whitelist.dispatchWhitelistedCallWithPreimage(call).method;
 }
 const hex=call.toHex(),hash=call.hash.toHex(),len=call.encodedLength;
 r.preimage={hash,len};save();
 const name=t=>String(t.toHuman().name).replace(/\0/g,'').trim();
 const [trackId,track]=api.consts.referenda.tracks.find(([,t])=>name(t)===(whitelisted?'whitelisted_caller':'root'));
 // the referendum, as a proposer submits it
 await signed(alice,api.tx.preimage.notePreimage(hex),'preimage.notePreimage');
 const sub=await signed(alice,api.tx.referenda.submit(whitelisted?{Origins:'WhitelistedCaller'}:{system:'Root'},{Lookup:{hash,len}},{After:1}),'referenda.submit');
 r.index=sub.events.find(e=>e.section==='referenda'&&e.method==='Submitted').data[0].toNumber();
 await signed(alice,api.tx.referenda.placeDecisionDeposit(r.index),'referenda.placeDecisionDeposit');
 await signed(alice,api.tx.convictionVoting.vote(r.index,{Standard:{vote:{aye:true,conviction:'Locked1x'},balance:(1_000_000n*10n**12n).toString()}}),'convictionVoting.vote');
 // time compressed: decision and confirmation periods already elapsed with a passing tally
 const info=(await api.query.referenda.referendumInfoFor(r.index)).unwrap(),og=info.asOngoing,h=await head(),big=(5_000_000_000n*10n**12n).toString();
 assert.equal(og.track.toNumber(),trackId.toNumber(),`not on the ${name(track)} track`);
 const ongoing=api.registry.createType(og.toRawType(),{...og.toJSON(),track:trackId.toNumber(),origin:og.origin,proposal:og.proposal,enactment:og.enactment,
  deciding:{since:h-1,confirming:h-track.confirmPeriod.toNumber()-2},tally:{ayes:big,nays:0,support:big},inQueue:false,alarm:null});
 await send('dev_setStorage',[[[api.query.referenda.referendumInfoFor.key(r.index),api.registry.createType(info.toRawType(),{Ongoing:ongoing}).toHex()]]]);
 r.compressed={decidingSince:h-1,confirmingSince:h-track.confirmPeriod.toNumber()-2,note:'storage: decision and confirm periods elapsed, tally passing'};
 r.nudgeBlock=await rootCall(api.tx.referenda.nudgeReferendum(r.index),'referenda.nudgeReferendum');
 const state=(await api.query.referenda.referendumInfoFor(r.index)).unwrap();
 assert.ok(state.isApproved,`referendum ${r.index}: ${state.type}`);
 r.approvedBlock=state.asApproved[0].toNumber();save();
 // the chain's own enactment, at the track's minimum enactment period; every block mined, none skipped
 let enactAt;
 for(const [k,agenda]of await api.query.scheduler.agenda.entries())for(const t of agenda)
  if(t.isSome&&t.unwrap().call.isLookup&&t.unwrap().call.asLookup.hash_.toHex()===hash)enactAt=k.args[0].toNumber();
 assert.ok(enactAt,'enactment not scheduled');
 r.enactmentBlock=enactAt;save();
 console.log('APPROVED',r.index,'at',r.approvedBlock,'enactment at',enactAt);
 while(await head()<enactAt-1)await newBlocks(Math.min(50,enactAt-1-await head()));
 const batches=JSON.parse(readFileSync(process.env.JUICER_PLAN_OUT,'utf8')).batches.length;
 r.blocks=[];
 const maxW=api.consts.scheduler.maximumWeight;
 for(let n=enactAt;n<=enactAt+batches-1;n++){
  await newBlocks();
  const events=await eventsAt(n),at=await api.at(await api.rpc.chain.getBlockHash(n));
  const w=(await at.query.system.blockWeight()).toJSON(),mandatory=w.mandatory;
  const count=k=>events.filter(e=>`${e.section}.${e.method}`===k).length;
  const row={block:n,batch:n-enactAt,events:events.length,evmExecuted:count('evm.Executed'),executedFailed:count('evm.ExecutedFailed'),
   dispatched:events.filter(e=>e.section==='scheduler'&&e.method==='Dispatched').map(e=>e.data.toJSON()),
   treasury:count('dispatcher.TreasuryManagerCallDispatched'),failures:events.filter(failed).map(e=>`${e.section}.${e.method} ${JSON.stringify(e.data.toJSON())}`),
   // the treasury's buys: asset in, asset out, amount in, amount out
   routerExecuted:events.filter(e=>e.section==='router'&&e.method==='Executed').map(e=>e.data.slice(0,4).map(x=>x.toString())),
   mandatoryWeight:mandatory,schedulerShare:`${(Number(BigInt(mandatory.refTime))/Number(maxW.refTime.toBigInt())*100).toFixed(1)}% ref, ${(Number(BigInt(mandatory.proofSize))/Number(maxW.proofSize.toBigInt())*100).toFixed(1)}% proof`};
  r.blocks.push(row);save();
  console.log('BLOCK',n,'batch',row.batch,'evm',row.evmExecuted,'failed',row.executedFailed,'treasury',row.treasury,'failures',row.failures.length,'weight',row.schedulerShare,
   ...row.routerExecuted.map(x=>`buy ${x[3]} of ${x[1]} for ${x[2]} of ${x[0]}`));
 }
 // every batch serviced in its own block, none postponed or left behind
 const left=[];
 for(let n=enactAt;n<=enactAt+batches-1;n++)if((await api.query.scheduler.agenda(n)).some(t=>t.isSome))left.push(n);
 // the referendum's dispatch takes the whitelist entry with it
 if(whitelisted)r.whitelist.consumed=(await api.query.whitelist.whitelistedCall(r.launchCall.hash)).isNone;
 r.unserviced=left;r.clean=r.blocks.every(b=>!b.failures.length)&&!left.length&&(!whitelisted||r.whitelist.consumed);save();
 console.log('ENACTED',r.clean?'clean':'WITH FAILURES',JSON.stringify(r.blocks.map(b=>[b.block,b.failures])));
}
// what a keeper does first after enactment: rebalance each vault, so governance's bootstrap borrows into the
// loop. permissionless; readiness wants the loop equity it leaves
async function firstRebalance(file){
 const {artifact}=await import('./native-artifacts.mjs');
 const m=JSON.parse(readFileSync(file,'utf8')),abi=artifact('CollateralVault').abi;
 const erc20=v.parseAbi(['function balanceOf(address) view returns (uint256)']);
 const read=(address,a,functionName,args=[])=>pub.readContract({address,abi:a,functionName,args});
 await send('dev_setBlockBuildMode',['Instant']);
 report.firstRebalance=[];save();
 for(const vault of m.vaults.filter(x=>x.address)){
  const {hash,r}=await transact(keeper,vault.address,abi,'rebalance');
  assert.equal(r.status,'success',`${vault.symbol}: the first rebalance reverted`);
  const row={vault:vault.address,symbol:vault.symbol,block:Number(r.blockNumber),tx:hash,gasUsed:r.gasUsed,
   mainDebt:await read(m.market.hollarDebt,erc20,'balanceOf',[vault.address]),loopShares:await read(vault.address,abi,'loopShares'),
   totalAssets:await read(vault.address,abi,'totalAssets')};
  assert.ok(row.mainDebt>0n&&row.loopShares>0n,`${vault.symbol}: the bootstrap borrowed nothing into the loop`);
  report.firstRebalance.push(row);save();
  console.log('FIRST REBALANCE',vault.symbol,'block',row.block,'Main debt',row.mainDebt.toString(),'loop shares',row.loopShares.toString());
 }
}
// a user, the keeper and the queue on the enacted launch
async function smoke(file){
 const {artifact}=await import('./native-artifacts.mjs');
 const m=JSON.parse(readFileSync(file,'utf8')),vault=pickVault(m),A=m.addresses;
 await send('dev_setBlockBuildMode',['Instant']);
 const s=report.smoke={vault:vault.address,steps:[]};save();
 const abi=[...artifact('CollateralVault').abi,...artifact('CompoundLogic').abi.filter(x=>x.type==='event')];
 const loopAbi=[...artifact('SubLoop').abi,...artifact('SubLoopLogic').abi.filter(x=>x.type==='event')];
 const erc20=v.parseAbi(['function approve(address,uint256) returns (bool)','function balanceOf(address) view returns (uint256)']);
 const read=(address,a,functionName,args=[])=>pub.readContract({address,abi:a,functionName,args});
 async function call(who,label,address,a,functionName,args=[],gas=6_000_000n){
  const {hash,r}=await transact(who,address,a,functionName,args,gas);
  const logs=[];
  for(const l of r.logs)for(const x of [abi,loopAbi,artifact('ExecutionController').abi]){
   try{const e=v.decodeEventLog({abi:x,data:l.data,topics:l.topics});logs.push({address:l.address,event:e.eventName,args:e.args});break;}catch{}
  }
  const row={label,from:who.address,block:Number(r.blockNumber),status:r.status,gasUsed:r.gasUsed,tx:hash,events:logs.map(e=>e.event)};
  s.steps.push(row);save();
  console.log('SMOKE',label,r.status,'block',row.block,'gas',r.gasUsed.toString(),row.events.join(','));
  assert.equal(r.status,'success',`${label} reverted`);
  return logs;
 }
 // the discount deployed up front is the reviewed build, bound to the aToken the referendum's initReserves made.
 // an adopted one, or one an earlier run deployed, is the live chain's: held to the code hash its deploy recorded
 const recorded=m.deployments.find(d=>d.address.toLowerCase()===A.discount.toLowerCase());
 const earlier=recorded&&(recorded.adopted||(m.runs??[]).slice(0,-1).some(r=>(r.deployments??[]).includes(recorded.label)));
 const code=await pub.getBytecode({address:A.discount});
 if(earlier)assert.equal(v.keccak256(code),recorded.codeHash,'the live discount differs from the code its deploy recorded');
 else{
  const discount=artifact('JuicerDiscount').deployedBytecode;
  let live=code.slice(2).toLowerCase(),want=discount.object.replace(/^0x/,'').toLowerCase();
  for(const refs of Object.values(discount.immutableReferences??{}))for(const {start,length}of refs){
   const mask=x=>x.slice(0,start*2)+'0'.repeat(length*2)+x.slice((start+length)*2);live=mask(live);want=mask(want);
  }
  assert.equal(live,want,'the created discount differs from its artifact');
 }
 const listed=(await read(m.market.pool,v.parseAbi(['function getReserveData(address) view returns ((uint256 configuration,uint128 liquidityIndex,uint128 liquidityRate,uint128 borrowIndex,uint128 borrowRate,uint128 stableRate,uint40 updatedAt,uint16 id,address aToken,address stableDebt,address variableDebt,address strategy,uint128 accrued,uint128 unbacked,uint128 isolationDebt))']),'getReserveData',[A.synth])).aToken;
 const bound=await read(A.discount,v.parseAbi(['function aSynthetic() view returns (address)']),'aSynthetic');
 s.discount={address:A.discount,...(earlier?{recorded:true,adopted:!!recorded.adopted,codeHash:recorded.codeHash}:{matchesArtifact:true}),prediction:m.prediction,listedAToken:listed,boundAToken:bound};save();
 assert.equal(listed.toLowerCase(),m.prediction.aSynthetic.toLowerCase(),'initReserves made another aToken than predicted');
 assert.equal(bound.toLowerCase(),listed.toLowerCase(),'the discount reads another aToken');
 const c=SMOKE[vault.assetId];
 assert.ok(c,`no smoke deposit size for collateral ${vault.assetId}`);
 const collateral=vault.asset,amount=c.amount,units=`${v.formatUnits(amount,18)} ${c.symbol}`;
 const govCall=(to,data,label)=>rootCall(api.tx.dispatcher.dispatchAsAaveManager(api.tx.evm.call(GOV,to,data,0,500000,'600000000',null,null,[],[])),label);
 const asGov=(data,label)=>govCall(vault.address,data,label);
 await call(user,`user approves ${units}`,collateral,erc20,'approve',[vault.address,amount],500_000n);
 const before=await read(vault.address,abi,'balanceOf',[user.address]);
 await call(user,`user deposits ${units} into ${vault.symbol}`,vault.address,abi,'deposit',[amount,user.address]);
 const shares=await read(vault.address,abi,'balanceOf',[user.address])-before;
 assert.ok(shares>0n,'no shares minted');s.shares=shares;
 const debtBefore=await read(m.market.hollarDebt,erc20,'balanceOf',[vault.address]);
 await call(keeper,`keeper rebalances ${vault.symbol} (Main borrow into the loop)`,vault.address,abi,'rebalance',[]);
 const debt=await read(m.market.hollarDebt,erc20,'balanceOf',[vault.address]);
 assert.ok(debt>debtBefore,'the rebalance borrowed nothing');s.mainDebt=debt;s.loopShares=await read(vault.address,abi,'loopShares');
 // fork only: the referendum names the launch keepers, whose keys a fork lacks; the smoke's dev keeper gets
 // the same loop role for the quoted poke, revoked after
 const keeperRole=await read(A.subLoop,loopAbi,'KEEPER_ROLE');
 const lent=!(await read(A.subLoop,loopAbi,'hasRole',[keeperRole,keeper.address]));
 const roleData=fn=>v.encodeFunctionData({abi:loopAbi,functionName:fn,args:[keeperRole,keeper.address]});
 if(lent)await govCall(A.subLoop,roleData('grantRole'),'fork only: KEEPER_ROLE for the smoke keeper');
 assert.ok(await read(A.subLoop,loopAbi,'hasRole',[keeperRole,keeper.address]),'the keeper lacks KEEPER_ROLE');
 const intent=await call(keeper,'keeper pokeBorrowQuoted: the entry intent goes to ICE',A.subLoop,loopAbi,'pokeBorrowQuoted',[0n]);
 s.intent=intent.map(e=>e.event);
 // the loop refuses an unwind while an intent is in flight, and settlement waits for it too. no solver runs on a
 // fork, so once past its deadline the
 // keeper's cleanup signer returns the input (intent.cleanupIntent), the loop pays the callback in WETH and reconciles
 const submitted=intent.find(e=>e.event==='IntentSubmitted').args,loopAccount=await account(A.subLoop);
 const ids=(await api.query.intent.accountIntents.keys(loopAccount)).map(k=>k.args[1].toString());
 assert.equal(ids.length,1,'the loop should have exactly its entry intent in flight');
 while(BigInt((await api.query.timestamp.now()).toString())<=BigInt(submitted.deadline))await newBlocks(10);
 const wethBefore=(await api.call.currenciesApi.account(WETH,loopAccount)).free.toBigInt();
 await send('dev_setBlockBuildMode',['Manual']);
 await cryptoWaitReady();
 const alice=new Keyring({type:'sr25519',ss58Format:63}).addFromUri('//Alice');
 // a live vault's smoke runs without enact, which is what funds alice
 if((await api.query.system.account(alice.address)).data.free.toBigInt()===0n)await fund(null,[[0,1000n*10n**12n]],alice.address);
 const cleanup=await signed(alice,api.tx.intent.cleanupIntent(ids[0]),'intent.cleanupIntent after the deadline');
 await newBlocks(3);
 await send('dev_setBlockBuildMode',['Instant']);
 s.intentCleanup={id:ids[0],deadline:submitted.deadline,block:cleanup.block,events:cleanup.events.map(e=>`${e.section}.${e.method}`),
  loopWethSpent:(wethBefore-(await api.call.currenciesApi.account(WETH,loopAccount)).free.toBigInt()).toString(),
  feeCurrency:(await api.query.multiTransactionPayment.accountCurrencyMap(loopAccount)).toJSON()};save();
 await call(keeper,'keeper reconciles the loop',A.subLoop,loopAbi,'reconcile',[]);
 assert.equal(Number((await read(A.subLoop,loopAbi,'pendingIntent'))[2]??1),0,'the intent is still pending');
 // fork only: aura rejects a 12 h timestamp jump, so this request skips the withdrawal delay, restored after
 const delay=Number(await read(vault.address,abi,'withdrawalDelay'));
 const delayData=d=>v.encodeFunctionData({abi,functionName:'setWithdrawalDelay',args:[d]});
 await asGov(delayData(0),'fork only: withdrawal delay 0');
 const exitShares=shares*3n/100n;
 const req=await call(user,'user requests 3% of the shares',vault.address,abi,'requestRedeem',[exitShares,user.address]);
 const id=req.find(e=>e.event==='RedeemRequested').args.requestId;s.requestId=id;
 const started=await call(keeper,'keeper starts the unwind',vault.address,abi,'startUnwinds',[1n]);
 const headroom=started.find(e=>e.event==='HeadroomExit');
 s.headroom=headroom?{kept:headroom.args.keptShares,unwound:headroom.args.unwoundShares,shortfall:headroom.args.shortfall}:null;
 assert.ok(headroom,'the exit did not take the headroom path');
 await call(keeper,'keeper settles the queue',vault.address,abi,'pokeSettle',[]);
 // owner, shares, collateralOwed, debtShare, synthShare, repaid, collateralSettled, sharesBurned, active
 const r=await read(vault.address,abi,'redemptions',[id]);
 s.redemption={collateralOwed:r[2],debtShare:r[3],repaid:r[5],collateralSettled:r[6]};
 const pending=r[6];
 assert.ok(pending>0n,'nothing settled');
 const half=pending/2n,b0=await read(collateral,erc20,'balanceOf',[user.address]);
 await call(user,`user claims exactly ${half}`,vault.address,abi,'claim',[id,user.address,half]);
 const b1=await read(collateral,erc20,'balanceOf',[user.address]);
 assert.equal(b1-b0,half,'the exact claim paid a different amount');
 await call(user,`user claims the remaining ${pending-half}`,vault.address,abi,'claim',[id,user.address,pending-half]);
 assert.equal(await read(collateral,erc20,'balanceOf',[user.address])-b1,pending-half);
 await asGov(delayData(delay),`fork only: withdrawal delay back to ${delay}`);
 assert.equal(Number(await read(vault.address,abi,'withdrawalDelay')),delay);
 if(lent){
  await govCall(A.subLoop,roleData('revokeRole'),'fork only: the smoke keeper\'s KEEPER_ROLE revoked');
  assert.ok(!(await read(A.subLoop,loopAbi,'hasRole',[keeperRole,keeper.address])),'the smoke keeper kept its role');
 }
 s.claimed=pending;s.delayOverride=`0 for request ${id}, restored to ${delay}`;
 s.keeperRole=lent?`fork only: lent to ${keeper.address} for the quoted poke, revoked after`:'held from the referendum';s.passed=true;save();
 console.log('SMOKE PASSED',JSON.stringify(s,(_,x)=>typeof x==='bigint'?x.toString():x).slice(0,600));
}

// the committee acts as the emergency admin through a TC majority motion; a minority is refused
async function committee(file){
 const {artifact}=await import('./native-artifacts.mjs');
 const {COMMITTEE}=await import('./launch-manifest.mjs');
 const m=JSON.parse(readFileSync(file,'utf8')),vault=pickVault(m),A=m.addresses;
 assert.equal(m.committee.toLowerCase(),COMMITTEE.toLowerCase(),'the manifest names another committee');
 await send('dev_setBlockBuildMode',['Manual']);
 const members=(await api.query.technicalCommittee.members()).length,majority=Math.ceil(members/2);
 const c=report.committee={address:COMMITTEE,members,majority,steps:[]};save();
 const vaultAbi=artifact('CollateralVault').abi,loopAbi=artifact('SubLoop').abi,discountAbi=artifact('JuicerDiscount').abi;
 const read=(address,a,functionName,args=[])=>pub.readContract({address,abi:a,functionName,args});
 const data=(a,functionName,args=[])=>v.encodeFunctionData({abi:a,functionName,args});
 const evm=(from,to,input)=>api.tx.evm.call(from,to,input,0,500000,'600000000',null,null,[],[]);
 async function motion(yes,to,input,label){
  const {t,events}=await scheduled(api.tx.dispatcher.dispatchAsEmergencyAdmin(evm(COMMITTEE,to,input)),{technicalCommittee:{members:[yes,members]}});
  const bad=events.filter(failed).map(e=>`${e.section}.${e.method} ${JSON.stringify(e.data.toJSON())}`);
  c.steps.push({label,origin:`TC ${yes}/${members}`,block:t,failures:bad});save();
  console.log('COMMITTEE',label,`TC ${yes}/${members}`,'block',t,bad.length?`refused ${bad.join('; ')}`:'ok');
  return bad;
 }
 const gov=(to,input,label)=>rootCall(api.tx.dispatcher.dispatchAsAaveManager(evm(GOV,to,input)),label);
 assert.ok((await motion(majority-1,vault.address,data(vaultAbi,'pause'),'a minority pauses the vault')).some(x=>/badorigin/i.test(x)),'a minority motion went through');
 assert.equal(await read(vault.address,vaultAbi,'paused'),false);
 assert.equal((await motion(majority,vault.address,data(vaultAbi,'pause'),'the majority pauses the vault')).length,0);
 assert.equal(await read(vault.address,vaultAbi,'paused'),true);
 assert.equal((await motion(majority,A.subLoop,data(loopAbi,'pauseEmergency'),'the majority freezes the loop')).length,0);
 assert.equal(await read(A.subLoop,loopAbi,'emergencyPaused'),true);
 const rate=await read(A.discount,discountAbi,'discountBps');
 assert.equal((await motion(majority,A.discount,data(discountAbi,'setDiscountBps',[0]),'the majority sets the Main discount to 0')).length,0);
 assert.equal(await read(A.discount,discountAbi,'discountBps'),0);
 assert.equal((await motion(majority,A.discount,data(discountAbi,'setDiscountBps',[rate]),`the majority restores it to ${rate}`)).length,0);
 assert.equal(await read(A.discount,discountAbi,'discountBps'),rate);
 // only governance lifts a pause or the freeze
 await gov(vault.address,data(vaultAbi,'unpause'),'governance unpauses the vault');
 await gov(A.subLoop,data(loopAbi,'unpauseEmergency'),'governance lifts the freeze');
 assert.equal(await read(vault.address,vaultAbi,'paused'),false);
 assert.equal(await read(A.subLoop,loopAbi,'emergencyPaused'),false);
 c.passed=true;save();
 console.log('COMMITTEE PASSED',COMMITTEE,`majority ${majority}/${members}`);
}

try{
 assert.equal(Number(await send('eth_chainId',[])),222222);
 if(cmd==='prepare'){
  await send('dev_setBlockBuildMode',['Instant']);
  // a fresh fork drops the first block's heavy signed tx (ExhaustsResources): one empty block first
  await newBlocks();
  // mainnet's deployer is whitelisted by its own earlier decision; the dev key gets the same entry here
  await send('dev_setStorage',[[[api.query.evmAccounts.contractDeployer.key(deployer.address),'0x']]]);
  await fund(deployer.address,[[0,1000n*10n**12n],[WETH,10n**18n]]);
  await fund(keeper.address,[[0,1000n*10n**12n],[WETH,10n**18n]]);
  const vaults=[];
  for(const p of launchVaults(process.env.JUICER_LAUNCH_VAULTS))vaults.push({...p,share:(await api.query.stableswap.pools(p.assetId)).isSome});
  await fund(user.address,[[0,1000n*10n**12n],[WETH,10n**18n],...vaults.filter(p=>!p.share).map(p=>[p.assetId,SMOKE[p.assetId].amount*5n])]);
  report.shares=[];
  for(const p of vaults.filter(p=>p.share)){report.shares.push(await poolShare(user,p.assetId,SMOKE[p.assetId].amount));save();}
  report.fork={block:await head(),hash:(await api.rpc.chain.getBlockHash()).toHex(),runtime:(await api.rpc.state.getRuntimeVersion()).specVersion.toNumber()};
  report.fixtures={deployer:deployer.address,keeper:keeper.address,user:user.address,note:'storage-funded public dev keys; deployer whitelisted as on mainnet'};save();
  console.log('PREPARED',JSON.stringify(report.fixtures),'fork',JSON.stringify(report.fork));
 }else if(cmd==='enact')await enact(arg,process.argv.includes('--whitelist'));
 else if(cmd==='rebalance')await firstRebalance(arg);
 else if(cmd==='smoke')await smoke(arg);
 else if(cmd==='committee')await committee(arg);
 else throw Error(`unknown command ${cmd}`);
}finally{await api.disconnect();}
