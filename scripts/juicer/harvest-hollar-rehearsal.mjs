// The harvest on a local chopsticks fork of mainnet, as the keeper runs it: preview through the ExecutionController,
// quotes from the measured fills less the keeper's drift, then execute at the quoted block. Run it once on a fork
// with the live (PRIME) harvester and once on a fork of the same block after the HOLLAR proposal enacted, then compare.
//   snapshot                the loop and vault storage before the enactment
//   check <plan.json>       after it: what moved in the loop's storage, the wiring the plan promised
//   harvest <label>         one keeper harvest, measured; the report keeps it under <label> (old, new)
//   compare                 the old and the new harvest side by side
// WS (default ws://127.0.0.1:18099), JUICER_ARTIFACT_DIR, JUICER_REHEARSAL_REPORT (default
// /var/tmp/juicer-harvest-hollar/rehearsal.json), JUICER_QUOTE_DRIFT_BPS (default 2, the keeper's)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {artifact} from './native-artifacts.mjs';
const require=createRequire(import.meta.url);
const {ApiPromise,WsProvider}=require('@polkadot/api');
const v=require('viem');
const {mnemonicToAccount}=require('viem/accounts');
const [cmd,arg]=process.argv.slice(2);
const WS=process.env.WS||'ws://127.0.0.1:18099',RPC=WS.replace(/^ws/,'http');
assert.match(new URL(WS).hostname,/^(127\.0\.0\.1|localhost)$/,'the rehearsal writes storage: local forks only');
const REPORT=process.env.JUICER_REHEARSAL_REPORT||'/var/tmp/juicer-harvest-hollar/rehearsal.json';
mkdirSync(dirname(REPORT),{recursive:true});
const report=existsSync(REPORT)?JSON.parse(readFileSync(REPORT,'utf8')):{};
const json=x=>JSON.stringify(x,(_,y)=>typeof y==='bigint'?y.toString():y,2)+'\n';
const save=()=>writeFileSync(REPORT,json(report));
const DRIFT=BigInt(process.env.JUICER_QUOTE_DRIFT_BPS??2);
const LOOP=v.getAddress('0x2df1d70f413b5edd16bb794791117948a7436a45');
const VAULTS=['0x98db179d65b8abc53946bd89b3433a4fd3bfb60c','0x507b64e0f1b2044be9971bb3112349f79e796ee9'].map(a=>v.getAddress(a));
const ORACLE='0xAD33C0F0C42C5A0EAA65b5895D2BdB20cb6E8760',POOL='0x1b02E051683b5cfaC5929C25E84adb26ECf87B38';
const IMPL_SLOT='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const keeper=mnemonicToAccount('test test test test test test test test test test test junk',{addressIndex:22});
const events=name=>artifact(name).abi.filter(x=>x.type==='event');
const loopAbi=[...artifact('SubLoop').abi,...events('SubLoopLogic')];
const vaultAbi=[...artifact('CollateralVault').abi,...events('CompoundLogic')];
const harvesterAbi=artifact('Harvester').abi,ledgerAbi=artifact('JuicerMainDebt').abi,controlAbi=artifact('ExecutionController').abi;
const feesAbi=artifact('JuicerFeeController').abi,accountingAbi=artifact('JuicerYieldAccounting').abi;
const erc20=v.parseAbi(['function balanceOf(address) view returns (uint256)','function decimals() view returns (uint8)',
 'event Transfer(address indexed from,address indexed to,uint256 value)']);
const poolAbi=v.parseAbi(['function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)',
 'function getReserveData(address) view returns ((uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128,uint128,uint128))']);
const priceAbi=v.parseAbi(['function getAssetPrice(address) view returns (uint256)']);
const provider=new WsProvider(WS,2500,{},600000);
const api=await ApiPromise.create({provider,noInitWarn:true});
const send=(method,params)=>provider.send(method,params);
const head=async()=>(await api.rpc.chain.getHeader()).number.toNumber();
const chain={id:222222,name:'Hydration fork',nativeCurrency:{name:'WETH',symbol:'WETH',decimals:18},rpcUrls:{default:{http:[RPC]}}};
const pub=v.createPublicClient({chain,transport:v.http(RPC,{timeout:180000}),pollingInterval:500,cacheTime:0});
const read=(address,abi,functionName,args=[])=>pub.readContract({address,abi,functionName,args});
const now=async()=>BigInt((await api.query.timestamp.now()).toString())/1000n;
const word=async(address,slot)=>(await api.query.evm.accountStorages(address,slot)).toHex();
const assetId=a=>Number(BigInt(a)&0xffffffffn);
const decoders=[loopAbi,vaultAbi,harvesterAbi,ledgerAbi,controlAbi,feesAbi,accountingAbi];
const decoded=logs=>{
 const out=[];
 for(const l of logs){
  let e;for(const abi of decoders){try{e=v.decodeEventLog({abi,data:l.data,topics:l.topics});break;}catch{}}
  if(e)out.push({address:l.address,event:e.eventName,args:e.args});
 }
 return out;
};

async function harvestToken(harvester){
 try{return v.getAddress(await read(harvester,harvesterAbi,'harvestToken'));}
 catch{return v.getAddress(await read(harvester,harvesterAbi,'prime'));}
}

async function state(){
 const [hollar,prime,aPrime,harvester]=(await Promise.all(['hollar','prime','primeAToken','harvester'].map(f=>read(LOOP,loopAbi,f)))).map(a=>v.getAddress(a));
 const debtToken=(await read(POOL,poolAbi,'getReserveData',[hollar]))[10];
 const [coll8,debt8,,lt,,hf]=await read(POOL,poolAbi,'getUserAccountData',[LOOP]);
 const s={block:await head(),timestamp:await now(),harvester,harvestToken:await harvestToken(harvester),loop:{
  aPrime:await read(aPrime,erc20,'balanceOf',[LOOP]),cash:await read(hollar,erc20,'balanceOf',[LOOP]),debt:await read(debtToken,erc20,'balanceOf',[LOOP]),
  coll8,debt8,lt,hf,totalEquity:await read(LOOP,loopAbi,'totalEquity'),principalEquity:await read(LOOP,loopAbi,'principalEquity'),
  harvestCapacity:await read(LOOP,loopAbi,'harvestCapacity'),totalShares:await read(LOOP,loopAbi,'totalShares'),
  executionCostReserve:await read(LOOP,loopAbi,'executionCostReserve'),deployHfFloor:await read(LOOP,loopAbi,'deployHfFloor'),
  reservedFreed:await read(LOOP,loopAbi,'reservedFreed'),unwindTargetEquity:await read(LOOP,loopAbi,'unwindTargetEquity')},
  prices:{hollar:await read(ORACLE,priceAbi,'getAssetPrice',[hollar]),prime:await read(ORACLE,priceAbi,'getAssetPrice',[prime])},vaults:{}};
 const fees=await read(VAULTS[0],vaultAbi,'feeController');
 for(const vault of VAULTS){
  const [collateral,aToken,ledger,accounting]=await Promise.all(['collateral','collateralAToken','mainDebt','yieldAccounting'].map(f=>read(vault,vaultAbi,f)));
  const [vc,vd,,,,vhf]=await read(POOL,poolAbi,'getUserAccountData',[vault]);
  s.vaults[vault]={collateral,decimals:await read(collateral,erc20,'decimals'),price:await read(ORACLE,priceAbi,'getAssetPrice',[collateral]),
   symbol:await read(vault,vaultAbi,'symbol'),totalAssets:await read(vault,vaultAbi,'totalAssets'),supplied:await read(aToken,erc20,'balanceOf',[vault]),
   loopShares:await read(LOOP,loopAbi,'sharesOf',[vault]),interest:await read(ledger,ledgerAbi,'interestOf',[0n]),ownedCash:await read(ledger,ledgerAbi,'ownedCash'),
   activeFunds:await read(ledger,ledgerAbi,'activeFunds'),fund:await read(vault,vaultAbi,'walletOf',[accounting]),reinvest:await read(vault,vaultAbi,'reinvestAssets'),
   fees:await read(fees,feesAbi,'claimableProtocolFees',[collateral]),coll8:vc,debt8:vd,hf:vhf,totalSupply:await read(vault,vaultAbi,'totalSupply')};
 }
 return s;
}

async function transact(address,abi,functionName,args=[],gas=12_000_000n){
 const wallet=v.createWalletClient({account:keeper,chain,transport:v.http(RPC,{timeout:180000})}),gasPrice=await pub.getGasPrice()*2n;
 let hash;
 for(let attempt=0;;attempt++){
  try{hash=await wallet.writeContract({address,abi,functionName,args,gas,gasPrice:gasPrice+BigInt(attempt),type:'legacy'});break;}
  catch(e){if(attempt>=3||!String(e).includes('Expected input with 32 bytes'))throw e;}
 }
 const r=await pub.waitForTransactionReceipt({hash,timeout:240000});
 return {hash,r,logs:decoded(r.logs)};
}

// the substrate router's trades in a block: asset in, asset out, amount in, amount out
async function routerTrades(block){
 const evs=(await (await api.at(await api.rpc.chain.getBlockHash(block))).query.system.events()).map(({event})=>event);
 return evs.filter(e=>e.section==='router'&&e.method==='Executed').map(e=>({assetIn:Number(e.data[0].toString()),assetOut:Number(e.data[1].toString()),
  amountIn:BigInt(e.data[2].toString()),amountOut:BigInt(e.data[3].toString())}));
}

const bps=(fair,out)=>fair===0n?null:Number((fair-out)*1_000_000n/fair)/100;
const fmt=(x,d=18,p=4)=>(Number(x)/10**d).toFixed(p);

async function harvest(label){
 assert.ok(label,'usage: harvest <label>');
 await send('dev_setBlockBuildMode',['Instant']);
 const before=await state(),harvester=before.harvester,token=before.harvestToken;
 const control=await read(harvester,harvesterAbi,'executionController');
 const data=v.encodeFunctionData({abi:harvesterAbi,functionName:'harvest',args:[[]]});
 const tokenDecimals=await read(token,erc20,'decimals');
 const preview=await pub.call({account:keeper.address,to:control,data:v.encodeFunctionData({abi:controlAbi,functionName:'preview',args:[harvester,data]}),gas:12_000_000n});
 const [result,fills]=v.decodeFunctionResult({abi:controlAbi,functionName:'preview',data:preview.data});
 const surplus=v.decodeAbiParameters([{type:'uint256'}],result)[0];
 // servicing legs get the keeper's 2x input at the same unit floor; the harvest legs stay exact
 const service=new Set();
 for(const vault of VAULTS){
  const ledger=await read(vault,vaultAbi,'mainDebt'),collateral=await read(vault,vaultAbi,'collateral');
  service.add((await read(control,controlAbi,'lane',[ledger,collateral,await read(LOOP,loopAbi,'hollar')])).toLowerCase());
 }
 let quotes=fills.map(f=>{const k=service.has(f.lane.toLowerCase())?2n:1n;
  return {lane:f.lane,amountIn:f.amountIn*k,minOut:f.amountOut*(10_000n-DRIFT)/10_000n*k};});
 // the keeper's harvest quoting: HOLLAR legs at the surplus (interest is paid before the sale), and a standing quote
 // on each servicing lane without a fill, without which serviceBlocked reads true inside execute
 const sold=quotes.filter(q=>!service.has(q.lane.toLowerCase())).reduce((a,q)=>a+q.amountIn,0n);
 if(sold>0n&&surplus>sold)quotes=quotes.map(q=>service.has(q.lane.toLowerCase())?q:{lane:q.lane,amountIn:q.amountIn*surplus/sold,minOut:q.minOut*surplus/sold});
 for(const vault of VAULTS){
  const ledger=await read(vault,vaultAbi,'mainDebt'),collateral=await read(vault,vaultAbi,'collateral'),hollar=await read(LOOP,loopAbi,'hollar');
  const lane=await read(control,controlAbi,'lane',[ledger,collateral,hollar]);
  if(quotes.some(q=>q.lane.toLowerCase()===lane.toLowerCase()))continue;
  const [,minimum]=await read(control,controlAbi,'limits',[lane]);
  if(minimum===0n)continue;
  const pIn=await read(ORACLE,priceAbi,'getAssetPrice',[collateral]),pOut=await read(ORACLE,priceAbi,'getAssetPrice',[hollar]);
  const num=minimum*pIn*10n**18n,den=pOut*10n**BigInt(await read(collateral,erc20,'decimals'));
  quotes.push({lane,amountIn:minimum,minOut:(num+den-1n)/den||1n});
 }
 const n=await head()-1,quotedHash=(await api.query.ethereum.blockHash(n)).toHex();
 const sent=await transact(control,controlAbi,'execute',[harvester,data,BigInt(n),quotedHash,await now()+50n,quotes]);
 assert.equal(sent.r.status,'success','the quoted harvest reverted');
 const block=Number(sent.r.blockNumber),after=await state(),trades=await routerTrades(block);
 const run={label,harvester,harvestToken:token,tokenDecimals,surplusPreview:surplus,fills,quotes,tx:sent.hash,block,gasUsed:sent.r.gasUsed,
  events:sent.logs,trades,before,after};
 // each sale against the oracle at the block; HOLLAR is an Erc20 asset, the rest sit behind the asset precompile
 const hollar=await read(LOOP,loopAbi,'hollar');
 const priceOf=async id=>({price:await read(ORACLE,priceAbi,'getAssetPrice',[id===222?hollar:v.toHex((1n<<32n)|BigInt(id),{size:20})]).catch(()=>0n),
  decimals:Number((await api.query.assetRegistry.assets(id)).unwrap().decimals.toString())});
 run.sales=[];
 for(const t of trades){
  const i=await priceOf(t.assetIn),o=await priceOf(t.assetOut);
  const fair=i.price&&o.price?t.amountIn*i.price*10n**BigInt(o.decimals)/(o.price*10n**BigInt(i.decimals)):0n;
  run.sales.push({...t,fair,shortfallBps:bps(fair,t.amountOut)});
 }
 report[label]=run;save();
 console.log(`HARVEST ${label} via ${harvester} (${token}) block ${block} tx ${sent.hash} gas ${sent.r.gasUsed}`);
 console.log(`  surplus ${fmt(surplus,tokenDecimals)}; loop aPRIME ${fmt(before.loop.aPrime,6)} → ${fmt(after.loop.aPrime,6)}, debt ${fmt(before.loop.debt)} → ${fmt(after.loop.debt)}, `
  +`cash ${fmt(before.loop.cash)} → ${fmt(after.loop.cash)}, HF ${fmt(before.loop.hf)} → ${fmt(after.loop.hf)} (floor ${fmt(before.loop.deployHfFloor)})`);
 for(const s of run.sales)console.log(`  sale ${s.assetIn} → ${s.assetOut}: ${s.amountIn} → ${s.amountOut}, oracle ${s.fair}, ${s.shortfallBps} bps under`);
 for(const vault of VAULTS){
  const b=before.vaults[vault],a=after.vaults[vault];
  console.log(`  ${b.symbol}: assets +${fmt(a.totalAssets-b.totalAssets,Number(b.decimals),8)}, fee +${fmt(a.fees-b.fees,Number(b.decimals),8)}, `
   +`Main interest ${fmt(b.interest)} → ${fmt(a.interest)}, cash ${fmt(b.ownedCash)} → ${fmt(a.ownedCash)}, reward shares +${a.fund-b.fund}, HF ${fmt(b.hf)} → ${fmt(a.hf)}`);
 }
}

function compare(){
 const o=report.old,n=report.new;
 assert.ok(o&&n,'harvest old and new first');
 const row=(r)=>{
  const out={label:r.label,token:r.harvestToken,surplus:r.surplusPreview,block:r.block,gas:r.gasUsed,loop:{
   aPrimeDelta:BigInt(r.after.loop.aPrime)-BigInt(r.before.loop.aPrime),debtDelta:BigInt(r.after.loop.debt)-BigInt(r.before.loop.debt),
   cashDelta:BigInt(r.after.loop.cash)-BigInt(r.before.loop.cash),hf:[r.before.loop.hf,r.after.loop.hf],
   equityDelta:BigInt(r.after.loop.totalEquity)-BigInt(r.before.loop.totalEquity)},sales:r.sales.map(s=>`${s.assetIn}→${s.assetOut} ${s.shortfallBps} bps`),vaults:{}};
  for(const vault of VAULTS){
   const b=r.before.vaults[vault],a=r.after.vaults[vault],price=BigInt(b.price),dec=10n**BigInt(b.decimals);
   // collateral to the holders and the fee, valued at the oracle in HOLLAR (18dp at $1)
   const usd=x=>BigInt(x)*price*10n**18n/(dec*10n**8n);
   out.vaults[b.symbol]={assets:BigInt(a.totalAssets)-BigInt(b.totalAssets),assetsUsd:usd(BigInt(a.totalAssets)-BigInt(b.totalAssets)),
    fee:BigInt(a.fees)-BigInt(b.fees),feeUsd:usd(BigInt(a.fees)-BigInt(b.fees)),interestPaid:BigInt(b.interest)-BigInt(a.interest),
    cashDelta:BigInt(a.ownedCash)-BigInt(b.ownedCash),rewardShares:BigInt(a.fund)-BigInt(b.fund),hf:[b.hf,a.hf]};
  }
  return out;
 };
 report.comparison={old:row(o),new:row(n)};save();
 console.log(json(report.comparison));
}

async function snapshot(){
 const raw={};
 for(const address of [LOOP,...VAULTS]){
  raw[address]={};
  for(let i=0;i<=480;i++)raw[address][i]=await word(address,v.toHex(i,{size:32}));
  raw[address].impl=await word(address,IMPL_SLOT);
 }
 report.snapshot={block:await head(),raw,state:await state()};save();
 console.log('SNAPSHOT at',report.snapshot.block,'harvester',report.snapshot.state.harvester);
}

async function check(planFile){
 const plan=JSON.parse(readFileSync(planFile,'utf8')),before=report.snapshot;
 assert.ok(before,'snapshot first');
 const moved={};
 for(const address of [LOOP,...VAULTS]){
  moved[address]=[];
  for(let i=0;i<=480;i++)if(before.raw[address][i]!==await word(address,v.toHex(i,{size:32})))moved[address].push(i);
  if(before.raw[address].impl!==await word(address,IMPL_SLOT))moved[address].push('impl');
 }
 const s=await state(),u=plan.upgrade;
 assert.equal(v.getAddress(v.slice(await word(LOOP,IMPL_SLOT),12)),v.getAddress(u.subLoop.impl),'the loop runs another implementation');
 for(const x of u.vaults)assert.equal(v.getAddress(v.slice(await word(x.address,IMPL_SLOT),12)),v.getAddress(u.impl),`${x.address} runs another implementation`);
 assert.equal(v.getAddress(await read(LOOP,loopAbi,'logic')),v.getAddress(u.subLoop.logic),'the loop delegates to another logic');
 assert.equal(s.harvestToken,v.getAddress(await read(LOOP,loopAbi,'hollar')),'the harvester is not paid in HOLLAR');
 assert.equal(v.getAddress(await read(LOOP,loopAbi,'harvestToken')),s.harvestToken,'the loop pays another token');
 const fees=await read(VAULTS[0],vaultAbi,'feeController'),control=await read(VAULTS[0],vaultAbi,'executionController');
 for(const vault of VAULTS){
  await read(fees,feesAbi,'validateVault',[vault,s.harvester]);
  assert.ok(await read(s.harvester,harvesterAbi,'isRegistered',[vault]),`${vault} is not registered`);
 }
 assert.equal(v.getAddress(await read(s.harvester,harvesterAbi,'executionController')),v.getAddress(control));
 const sel=v.toFunctionSelector('harvest(uint256[])');
 assert.ok(await read(control,controlAbi,'actions',[s.harvester,sel]),'the new harvester has no quote entrypoint');
 assert.ok(!await read(control,controlAbi,'actions',[before.state.harvester,sel]),'the old harvester still has one');
 const lanes={};
 for(const vault of VAULTS){
  const lane=await read(control,controlAbi,'lane',[vault,s.harvestToken,s.vaults[vault].collateral]);
  lanes[s.vaults[vault].symbol]={limits:await read(control,controlAbi,'limits',[lane]),shortfall:await read(control,controlAbi,'maxShortfallBps',[lane])};
  assert.ok(lanes[s.vaults[vault].symbol].limits[2]>0n,`${vault}: no HOLLAR lane`);
 }
 // the loop's own storage: only the harvester moved (slot 355, forge inspect SubLoop storageLayout), behind the
 // new implementation; the vaults' storage does not move at all
 const harvesterSlot=355;
 assert.equal(v.getAddress(v.slice(await word(LOOP,v.toHex(harvesterSlot,{size:32})),12)),s.harvester,'slot 355 is not the harvester');
 assert.deepEqual(moved[LOOP].filter(x=>x!=='impl'&&x!==harvesterSlot),[],`the loop's slots moved: ${moved[LOOP]}`);
 for(const vault of VAULTS)assert.deepEqual(moved[vault].filter(x=>x!=='impl'),[],`${vault}'s slots moved: ${moved[vault]}`);
 report.check={moved,lanes,harvester:s.harvester,previousHarvester:before.state.harvester};save();
 console.log('CHECKED loop impl',u.subLoop.impl,'vault impl',u.impl,'harvester',before.state.harvester,'→',s.harvester,
  'slots moved',json(moved).replace(/\s+/g,' '),'lanes',json(lanes).replace(/\s+/g,' '));
}

try{
 assert.equal(Number(await send('eth_chainId',[])),222222);
 if(cmd==='snapshot')await snapshot();
 else if(cmd==='check')await check(arg);
 else if(cmd==='harvest')await harvest(arg);
 else if(cmd==='compare')compare();
 else throw Error(`unknown command ${cmd}`);
}finally{await api.disconnect();}
