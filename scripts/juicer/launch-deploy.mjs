// Deployer-only Juicer launch. Deploys every contract with governance as admin from construction; its one
// call after is handing the adapter (HydraAugustus owns itself to its creator) to governance. The wiring
// is the one launch referendum (tasks/proposals/juicer.ts, which reads JUICER_MANIFEST). Resumes from the
// manifest; rerun with JUICER_LAUNCH_VAULTS=ETH,TBTC to add a vault. --adopt=<manifest> starts this chain's
// manifest from a system another one recorded (a fork carrying a live deployment), checked against this chain's code.
//   JUICER_ARTIFACT_DIR (reviewed london build), JUICER_ADAPTER_ARTIFACT (HydraAugustus), RPC (eth http), WS (default from RPC)
//   mainnet: JUICER_DEPLOYER_KEY_FILE; --fork: a public dev key, local endpoints only
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {artifact,artifactManifest,maxTransactionGas} from './native-artifacts.mjs';
import {GOV,COMMITTEE,POOL,HOLLAR,HOLLAR_DEBT,DISPATCH,token,SYNTH,LOOP,QUOTES,ROLES,roundingPolicy,launchVaults} from './launch-manifest.mjs';
const require=createRequire(import.meta.url);
const {ApiPromise,WsProvider}=require('@polkadot/api');
const v=require('viem');
const {privateKeyToAccount,mnemonicToAccount}=require('viem/accounts');
const FILE=process.argv[2],fork=process.argv.includes('--fork'),ADOPT=process.argv.find(a=>a.startsWith('--adopt='))?.slice(8);
assert.ok(FILE&&!FILE.startsWith('--'),'usage: launch-deploy.mjs <manifest.json> [--fork] [--adopt=<manifest>]');
const RPC=process.env.RPC,WS=process.env.WS||RPC?.replace(/^http/,'ws');
assert.ok(RPC,'set RPC to the eth rpc');
if(fork)for(const url of [RPC,WS])assert.match(new URL(url).hostname,/^(127\.0\.0\.1|localhost)$/,'--fork deploys with a public dev key, to a local fork only');
else assert.ok(process.env.JUICER_DEPLOYER_KEY_FILE,'set JUICER_DEPLOYER_KEY_FILE (a path, never the key), or --fork');
const account=fork?mnemonicToAccount('test test test test test test test test test test test junk',{addressIndex:Number(process.env.JUICER_DEPLOYER_INDEX??21)})
 :privateKeyToAccount(readFileSync(process.env.JUICER_DEPLOYER_KEY_FILE,'utf8').trim());
const hex=x=>x.startsWith('0x')?x:`0x${x}`;
const json=x=>JSON.stringify(x,(_,y)=>typeof y==='bigint'?y.toString():y,2)+'\n';
const api=await ApiPromise.create({provider:new WsProvider(WS,2500,{},120000),noInitWarn:true});
try{
 const genesis=(await api.rpc.chain.getBlockHash(0)).toHex();
 const chain={id:222222,name:'Hydration',nativeCurrency:{name:'WETH',symbol:'WETH',decimals:18},rpcUrls:{default:{http:[RPC]}}};
 const pub=v.createPublicClient({chain,transport:v.http(RPC,{timeout:180000}),pollingInterval:1000,cacheTime:0});
 const wallet=v.createWalletClient({account,chain,transport:v.http(RPC,{timeout:180000})});
 assert.equal(await pub.getChainId(),222222);
 // a live node maps each block to the eth rpc a moment after the substrate head, and on a fresh fork can trail it
 // for seconds: nonces and code are read only once the mapping has caught up
 const settled=async()=>{
  const head=BigInt((await api.rpc.chain.getHeader()).number.toNumber());
  for(let i=0;(await pub.getBlock({blockTag:'latest'})).number<head;i++){assert.ok(i<60,`the eth rpc trails the chain head ${head}`);await new Promise(x=>setTimeout(x,2000));}
 };
 await settled();
 const fresh={kind:'juicer-launch',chainId:222222,genesis,rpc:RPC,deployer:account.address,
  governance:GOV,committee:COMMITTEE,startedBlock:(await api.rpc.chain.getHeader()).number.toNumber(),startNonce:await pub.getTransactionCount({address:account.address}),
  deployments:[],calls:[],addresses:{},vaults:[],checks:{}};
 let m;
 if(existsSync(FILE))m=JSON.parse(readFileSync(FILE,'utf8'));
 else if(ADOPT){
  // the adopted system is the one this chain carries: same governance, every recorded runtime present
  const src=JSON.parse(readFileSync(ADOPT,'utf8'));
  assert.equal(src.governance.toLowerCase(),GOV.toLowerCase(),'the adopted manifest has another governance');
  assert.equal(src.committee.toLowerCase(),COMMITTEE.toLowerCase(),'the adopted manifest has another committee');
  for(const d of src.deployments)assert.equal(v.keccak256(await pub.getBytecode({address:d.address})??'0x'),d.codeHash,`adopted ${d.label}: code differs on this chain`);
  m={...fresh,adopted:{manifest:ADOPT,genesis:src.genesis,deployer:src.deployer,finishedBlock:src.finishedBlock},
   deployments:src.deployments.map(d=>({...d,adopted:true})),calls:src.calls.map(c=>({...c,adopted:true})),
   addresses:{...src.addresses},vaults:src.vaults.map(x=>({...x})),market:src.market,prediction:src.prediction,artifacts:src.artifacts};
 }else m=fresh;
 assert.equal(m.genesis,genesis,'the manifest belongs to another chain');
 assert.equal(m.deployer.toLowerCase(),account.address.toLowerCase(),'the manifest belongs to another deployer');
 // each run accounts for every nonce it uses; a gap before it (the deployer's other work) is reported, not hidden
 // a manifest written before runs were recorded was one run: the launch
 m.runs??=m.deployments.length&&!m.adopted?[{startNonce:m.startNonce,endNonce:m.startNonce+m.deployments.length+m.calls.length,startedBlock:m.startedBlock,
  finishedBlock:m.finishedBlock,deployments:m.deployments.map(d=>d.label),calls:m.calls.map(c=>c.label)}]:[];
 // a run that stopped early is resumed, and nothing may have been sent since what it recorded; a finished one
 // is followed by a new run, after whatever else the deployer did in between
 const nonce=await pub.getTransactionCount({address:account.address}),last=m.runs.at(-1);
 let run;
 if(last&&last.endNonce===undefined){
  const recorded=last.startNonce+last.deployments.length+last.calls.length;
  // one creation sent but not read back is recovered by deploy() from its address; anything more is unaccounted
  assert.ok(nonce===recorded||nonce===recorded+1,`the deployer is at nonce ${nonce}, its unfinished run recorded up to ${recorded}: something was sent and not recorded`);
  run=last;
 }else{run={startNonce:nonce,startedBlock:(await api.rpc.chain.getHeader()).number.toNumber(),deployments:[],calls:[]};m.runs.push(run);}
 const save=()=>{m.artifacts={...m.artifacts,...artifactManifest};writeFileSync(FILE,json(m));};
 assert.ok((await api.query.evmAccounts.contractDeployer(account.address)).isSome,`${account.address} is not a whitelisted contract deployer`);
 const readSig=(address,signature,args=[])=>{const abi=v.parseAbi([signature]);return pub.readContract({address,abi,functionName:abi[0].name,args});};
 const reserve=async asset=>pub.readContract({address:POOL,abi:v.parseAbi(['function getReserveData(address) view returns ((uint256 configuration,uint128 liquidityIndex,uint128 liquidityRate,uint128 borrowIndex,uint128 borrowRate,uint128 stableRate,uint40 updatedAt,uint16 id,address aToken,address stableDebt,address variableDebt,address strategy,uint128 accrued,uint128 unbacked,uint128 isolationDebt))']),functionName:'getReserveData',args:[asset]});
 const aPrime=(await reserve(token(43))).aToken,hollarDebt=(await reserve(HOLLAR)).variableDebt;
 assert.equal(hollarDebt.toLowerCase(),HOLLAR_DEBT.toLowerCase(),'unexpected HOLLAR debt token');
 const treasury=await readSig(aPrime,'function RESERVE_TREASURY_ADDRESS() view returns (address)');
 m.market={pool:POOL,hollar:HOLLAR,hollarDebt,prime:token(43),aPrime,treasury,dispatch:DISPATCH};save();
 const gasPrice=await pub.getGasPrice()*2n;
 // every runtime equals its artifact outside the constructor-filled immutables
 const sameCode=(a,code)=>{
  let actual=code.slice(2).toLowerCase(),expected=a.deployedBytecode.object.replace(/^0x/,'').toLowerCase();
  for(const refs of Object.values(a.deployedBytecode.immutableReferences??{}))for(const {start,length}of refs){
   const mask=s=>s.slice(0,start*2)+'0'.repeat(length*2)+s.slice((start+length)*2);actual=mask(actual);expected=mask(expected);
  }
  return actual===expected;
 };
 async function send(label,to,data){
  const ceiling=maxTransactionGas*100n/110n;
  const estimate=BigInt(await pub.request({method:'eth_estimateGas',params:[{from:account.address,...(to?{to}:{}),data,gas:v.toHex(ceiling),gasPrice:v.toHex(gasPrice)},'latest']}));
  const gas=(estimate*110n+99n)/100n;assert.ok(gas<=maxTransactionGas,`${label}: exceeds the native transaction gas cap`);
  const nonce=await pub.getTransactionCount({address:account.address,blockTag:'pending'});
  let hash;
  for(let attempt=0;;attempt++){
   // chopsticks' decoder rejects a signature whose s starts with a zero byte; a wei more re-signs it
   const serialized=await wallet.signTransaction({chainId:222222,...(to?{to}:{}),data,gas,gasPrice:gasPrice+BigInt(attempt),nonce,type:'legacy'});
   try{hash=await pub.sendRawTransaction({serializedTransaction:serialized});break;}
   catch(e){if(attempt>=3||!String(e?.cause?.message??e).includes('Expected input with 32 bytes'))throw e;}
  }
  const r=await pub.waitForTransactionReceipt({hash,timeout:240000});
  assert.equal(r.status,'success',`${label} reverted`);
  return {r,hash,nonce,gas};
 }
 // a live node's eth rpc can trail the receipt: the runtime is read until it shows
 async function codeAt(address){
  for(let i=0;;i++){const code=await pub.getBytecode({address});if(code&&code!=='0x')return code;if(i>=20)return code;await new Promise(x=>setTimeout(x,3000));}
 }
 async function deploy(label,a,args=[]){
  const prev=m.deployments.find(d=>d.label===label);
  if(prev){assert.equal(v.keccak256(await pub.getBytecode({address:prev.address})),prev.codeHash,`${label}: code changed since recorded`);return prev.address;}
  const data=v.encodeDeployData({abi:a.abi,bytecode:hex(a.bytecode.object),args});
  assert.ok((data.length-2)/2<=49152,`${label}: initcode exceeds EIP-3860`);
  // a creation this run sent but could not record (the run stopped reading it back) sits at its nonce's address;
  // the artifact's exact runtime there is that creation, recorded without sending again
  const recordedNonce=run.startNonce+run.deployments.length+run.calls.length;
  await settled();
  if(await pub.getTransactionCount({address:account.address})>recordedNonce){
   const address=v.getContractAddress({from:account.address,nonce:BigInt(recordedNonce)}),code=await codeAt(address);
   assert.ok(code&&code!=='0x'&&sameCode(a,code),`${label}: nonce ${recordedNonce} was used, and not for this creation`);
   const rec={label,name:a.contractName,address,transactionHash:null,recovered:true,nonce:recordedNonce,codeHash:v.keccak256(code),runtimeBytes:(code.length-2)/2,matchesArtifact:true};
   m.deployments.push(rec);run.deployments.push(label);save();console.log('RECOVERED',label,address,'at nonce',recordedNonce);
   return address;
  }
  const {r,hash,nonce,gas}=await send(label,undefined,data);
  const code=await codeAt(r.contractAddress);
  assert.ok(code&&code!=='0x'&&(code.length-2)/2<=24576,`${label}: no code or over EIP-170`);
  const rec={label,name:a.contractName,address:r.contractAddress,transactionHash:hash,block:Number(r.blockNumber),nonce,gasUsed:r.gasUsed,gasLimit:gas,
   codeHash:v.keccak256(code),runtimeBytes:(code.length-2)/2,matchesArtifact:sameCode(a,code)};
  assert.ok(rec.matchesArtifact,`${label}: runtime differs from its artifact outside immutables`);
  m.deployments.push(rec);run.deployments.push(label);save();console.log('DEPLOYED',label,rec.address,'gas',r.gasUsed.toString());
  return rec.address;
 }
 const A=m.addresses,art=name=>({...artifact(name),contractName:name});
 const adapterAbi=artifact('HydraAugustus').abi,has=name=>adapterAbi.some(x=>x.name===name);
 A.adapter??=await deploy('HydraAugustus',art('HydraAugustus'),[DISPATCH]);save();
 A.compoundLogic??=await deploy('CompoundLogic',art('CompoundLogic'));save();
 A.vaultImpl??=await deploy('CollateralVault',art('CollateralVault'),[A.compoundLogic]);save();
 A.synth??=await deploy('SyntheticToken',art('SyntheticToken'),[...SYNTH,GOV]);save();
 // two transactions: one would carry both bytecodes, past a hydration transaction's limit
 A.subLogic??=await deploy('SubLoopLogic',art('SubLoopLogic'));save();
 A.subImpl??=await deploy('SubLoop',art('SubLoop'),[A.subLogic]);save();
 const loopInit=v.encodeFunctionData({abi:artifact('SubLoop').abi,functionName:'initialize',args:[POOL,HOLLAR,token(43),aPrime,...LOOP,GOV]});
 A.subLoop??=await deploy('SubLoop.proxy',art('ERC1967Proxy'),[A.subImpl,loopInit]);save();
 A.harvester??=await deploy('Harvester',art('Harvester'),[A.subLoop,token(43),GOV]);save();
 A.fees??=await deploy('JuicerFeeController',art('JuicerFeeController'),[GOV,treasury]);save();
 A.controller??=await deploy('ExecutionController',art('ExecutionController'),[GOV,...QUOTES]);save();
 // initReserves creates the synthetic's aToken, stable and variable debt proxies from the configurator, in that
 // order: the aToken is its next creation as long as nothing else lists first. juicer.ts re-checks before it emits
 const configurator=await readSig(await readSig(POOL,'function ADDRESSES_PROVIDER() view returns (address)'),'function getPoolConfigurator() view returns (address)');
 const listed=(await reserve(A.synth)).aToken;
 if(listed===v.zeroAddress){
  const creatorNonce=await pub.getTransactionCount({address:configurator});
  const aSynthetic=v.getContractAddress({from:configurator,nonce:BigInt(creatorNonce)});
  // a stale prediction (another listing enacted since) gets a new discount on the next run
  if(m.prediction&&m.prediction.nonce!==creatorNonce)console.log('PREDICTION MOVED',m.prediction.nonce,'→',creatorNonce,'redeploying the discount');
  m.prediction={creator:configurator,nonce:creatorNonce,aSynthetic,block:(await api.rpc.chain.getHeader()).number.toNumber()};save();
  A.discount=await deploy(`JuicerDiscount@${creatorNonce}`,art('JuicerDiscount'),[HOLLAR_DEBT,A.synth,aSynthetic,GOV,COMMITTEE]);save();
 }
 assert.ok(A.discount,'the synthetic is listed but no discount was deployed for it');
 assert.equal((await readSig(A.discount,'function aSynthetic() view returns (address)')).toLowerCase(),(listed===v.zeroAddress?m.prediction.aSynthetic:listed).toLowerCase(),
  'the discount is bound to another aToken');
 for(const p of launchVaults(process.env.JUICER_LAUNCH_VAULTS)){
  let row=m.vaults.find(x=>x.key===p.key);
  const asset=token(p.assetId),aToken=(await reserve(asset)).aToken;
  assert.notEqual(aToken,v.zeroAddress,`${p.symbol}: collateral ${p.assetId} is not a money-market reserve`);
  const cap=BigInt(process.env[`JUICER_TVL_CAP_${p.key}`]??p.cap);
  if(!row){row={key:p.key,name:p.name,symbol:p.symbol,assetId:p.assetId,shareAssetId:p.shareAssetId,asset,aToken,cap:cap.toString()};m.vaults.push(row);save();}
  const init=v.encodeFunctionData({abi:artifact('CollateralVault').abi,functionName:'initialize',
   args:[row.name,row.symbol,asset,POOL,A.subLoop,A.adapter,HOLLAR,A.synth,aToken,HOLLAR_DEBT,BigInt(row.cap),GOV]});
  row.address??=await deploy(`CollateralVault.${p.key}.proxy`,art('ERC1967Proxy'),[A.vaultImpl,init]);save();
  row.mainDebt??=await deploy(`MainDebt.${p.key}`,art('JuicerMainDebt'),[row.address]);save();
  row.yieldAccounting??=await readSig(row.mainDebt,'function yieldAccounting() view returns (address)');
  row.rounding??=roundingPolicy(row.address,p.assetId,(await api.query.assetRegistry.assets(p.assetId)).unwrap().existentialDeposit.toString());save();
 }
 // the deployer's one call: the adapter to governance, before anything is proposed. a two-step Ownable leaves
 // acceptOwnership to the referendum
 const ownerOf=()=>readSig(A.adapter,'function owner() view returns (address)');
 if((await ownerOf()).toLowerCase()===account.address.toLowerCase()){
  const {r,hash}=await send('adapter.transferOwnership',A.adapter,v.encodeFunctionData({abi:adapterAbi,functionName:'transferOwnership',args:[GOV]}));
  m.calls.push({label:'HydraAugustus.transferOwnership',to:A.adapter,args:[GOV],transactionHash:hash,block:Number(r.blockNumber)});run.calls.push('HydraAugustus.transferOwnership');save();
  console.log('ADAPTER HANDED OVER',hash);
 }
 const twoStep=has('acceptOwnership');
 const handedTo=twoStep?await readSig(A.adapter,'function pendingOwner() view returns (address)'):await ownerOf();
 assert.equal(handedTo.toLowerCase(),GOV.toLowerCase(),`adapter ${twoStep?'pending owner':'owner'} is not governance`);
 A.adapterOwnership=twoStep?'pending':'owned';
 // nothing granted to the deployer, everything to governance, no proxy admin, implementations sealed
 const id=name=>name==='DEFAULT_ADMIN_ROLE'?v.zeroHash:v.keccak256(v.toHex(name));
 const roleAbi=v.parseAbi(['function hasRole(bytes32,address) view returns (bool)']);
 const hasRole=(address,role,who)=>pub.readContract({address,abi:roleAbi,functionName:'hasRole',args:[id(role),who]});
 const vaults=m.vaults.filter(x=>x.address);
 const controlled=[A.synth,A.subLoop,A.harvester,A.fees,A.controller,A.discount,...vaults.map(x=>x.address)];
 const held=[];
 for(const address of [...controlled,A.subImpl,A.vaultImpl])for(const role of ROLES)if(await hasRole(address,role,account.address))held.push(`${address}:${role}`);
 assert.deepEqual(held,[],`the deployer holds roles: ${held.join(', ')}`);
 const admin=[[A.synth,'DEFAULT_ADMIN_ROLE'],[A.subLoop,'ADMIN_ROLE'],[A.subLoop,'UPGRADER_ROLE'],[A.harvester,'DEFAULT_ADMIN_ROLE'],[A.fees,'DEFAULT_ADMIN_ROLE'],[A.controller,'DEFAULT_ADMIN_ROLE'],
  [A.discount,'DEFAULT_ADMIN_ROLE'],[A.discount,'RATE_ADMIN_ROLE'],...vaults.flatMap(x=>[[x.address,'ADMIN_ROLE'],[x.address,'UPGRADER_ROLE'],[x.address,'GUARDIAN_ROLE']])];
 for(const [address,role]of admin)assert.ok(await hasRole(address,role,GOV),`governance lacks ${role} on ${address}`);
 assert.ok(await hasRole(A.discount,'RATE_ADMIN_ROLE',COMMITTEE),'the committee lacks the discount rate role');
 const slot=async(address,s)=>BigInt((await api.query.evm.accountStorages(address,s)).toHex());
 const IMPL='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',ADMIN='0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
 for(const [proxy,impl]of [[A.subLoop,A.subImpl],...vaults.map(x=>[x.address,A.vaultImpl])]){
  assert.equal(await slot(proxy,IMPL),BigInt(impl),`${proxy}: implementation slot`);assert.equal(await slot(proxy,ADMIN),0n,`${proxy}: proxy admin set`);
 }
 for(const [name,impl,args]of [['SubLoop',A.subImpl,[POOL,HOLLAR,token(43),aPrime,...LOOP,account.address]],
  ['CollateralVault',A.vaultImpl,['x','x',token(1000765),POOL,A.subLoop,A.adapter,HOLLAR,A.synth,aPrime,HOLLAR_DEBT,1n,account.address]]]){
  const data=v.encodeFunctionData({abi:artifact(name).abi,functionName:'initialize',args});
  await assert.rejects(pub.call({account:account.address,to:impl,data}),`the ${name} implementation can be initialized`);
 }
 // a vault an earlier referendum opened is bound to its own ledger; every other one waits for its referendum unbound
 const enacted=[];
 for(const x of vaults){
  const bound=await readSig(x.address,'function mainDebt() view returns (address)');
  if(bound!==v.zeroAddress){
   assert.ok(!run.deployments.includes(`CollateralVault.${x.key}.proxy`),`${x.symbol}: Main ledger bound outside the referendum`);
   assert.equal(bound.toLowerCase(),x.mainDebt.toLowerCase(),`${x.symbol}: bound to another Main ledger`);
   enacted.push(x.symbol);
  }
  assert.equal((await readSig(x.mainDebt,'function vault() view returns (address)')).toLowerCase(),x.address.toLowerCase());
 }
 // every transaction the deployer sent in this run created a contract, but the adapter's handover
 const end=run.startNonce+run.deployments.length+run.calls.length;
 assert.equal(await pub.getTransactionCount({address:account.address}),end,'the deployer sent something unrecorded during this run');
 run.endNonce=end;run.finishedBlock=(await api.rpc.chain.getHeader()).number.toNumber();
 const gaps=m.runs.slice(1).map((x,i)=>x.startNonce>m.runs[i].endNonce?`${m.runs[i].endNonce}..${x.startNonce-1}`:null).filter(Boolean);
 m.checks={deployerHoldsNoRole:true,governanceAdmin:true,adapterToGovernance:A.adapterOwnership,proxiesHaveNoAdmin:true,implementationsSealed:true,
  runtimesMatchArtifacts:m.deployments.every(d=>d.matchesArtifact),enactedVaults:enacted,
  transactions:m.runs.map(x=>`${x.deployments.length} creations and ${x.calls.join(', ')||'no call'}, nonces ${x.startNonce}..${(x.endNonce??x.startNonce)-1}`).join('; ')
   +(m.adopted?`; adopted ${m.deployments.filter(d=>d.adopted).length} contracts from ${m.adopted.deployer}`:'')+(gaps.length?`; the deployer's own nonces ${gaps.join(', ')} are outside this manifest`:'')};
 m.finishedBlock=run.finishedBlock;save();
 console.log('LAUNCH DEPLOYED',FILE,JSON.stringify({...A,prediction:m.prediction}));
}finally{await api.disconnect();}
