// The HOLLAR harvest's deployments, the deployer's only transactions; the upgrades and the rewiring are
// governance's (harvest-hollar-proposal.sh). In order: CompoundLogic, the CollateralVault implementation bound to
// it, a SubLoop implementation bound to the loop's live SubLoopLogic, the Harvester paid in HOLLAR. Resumes from
// the manifest.
//   node scripts/juicer/harvest-hollar-deploy.mjs <manifest.json> [--fork]
//   JUICER_ARTIFACT_DIR (reviewed london build), RPC (eth http), WS (default from RPC), JUICER_SUBLOOP (default mainnet)
//   mainnet: JUICER_DEPLOYER_KEY_FILE; --fork: a public dev key, local endpoints only
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {artifact,artifactManifest,maxTransactionGas} from './native-artifacts.mjs';
const require=createRequire(import.meta.url);
const {ApiPromise,WsProvider}=require('@polkadot/api');
const v=require('viem');
const {privateKeyToAccount,mnemonicToAccount}=require('viem/accounts');
const FILE=process.argv[2],fork=process.argv.includes('--fork');
assert.ok(FILE&&!FILE.startsWith('--'),'usage: harvest-hollar-deploy.mjs <manifest.json> [--fork]');
const RPC=process.env.RPC,WS=process.env.WS||RPC?.replace(/^http/,'ws');
assert.ok(RPC,'set RPC to the eth rpc');
if(fork)for(const url of [RPC,WS])assert.match(new URL(url).hostname,/^(127\.0\.0\.1|localhost)$/,'--fork deploys with a public dev key, to a local fork only');
else assert.ok(process.env.JUICER_DEPLOYER_KEY_FILE,'set JUICER_DEPLOYER_KEY_FILE (a path, never the key), or --fork');
const account=fork?mnemonicToAccount('test test test test test test test test test test test junk',{addressIndex:Number(process.env.JUICER_DEPLOYER_INDEX??21)})
 :privateKeyToAccount(readFileSync(process.env.JUICER_DEPLOYER_KEY_FILE,'utf8').trim());
const SUBLOOP=v.getAddress(process.env.JUICER_SUBLOOP??'0x2df1d70f413b5edd16bb794791117948a7436a45');
const GOVERNANCE='0xAa7e0000000000000000000000000000000Aa7e0';
const IMPL_SLOT='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const MAINNET_GENESIS='0xafdc188f45c71dacbaa0b62e16a91f726c7b8699a9748cdf715459de6b7f366d';
const json=x=>JSON.stringify(x,(_,y)=>typeof y==='bigint'?y.toString():y,2)+'\n';
const api=await ApiPromise.create({provider:new WsProvider(WS,2500,{},120000),noInitWarn:true});
try{
 const genesis=(await api.rpc.chain.getBlockHash(0)).toHex();
 assert.equal(genesis,MAINNET_GENESIS,'not hydration mainnet or a fork of it');
 const chain={id:222222,name:'Hydration',nativeCurrency:{name:'WETH',symbol:'WETH',decimals:18},rpcUrls:{default:{http:[RPC]}}};
 const pub=v.createPublicClient({chain,transport:v.http(RPC,{timeout:180000}),pollingInterval:1000,cacheTime:0});
 const wallet=v.createWalletClient({account,chain,transport:v.http(RPC,{timeout:180000})});
 assert.equal(await pub.getChainId(),222222);
 const loopAbi=artifact('SubLoop').abi;
 const loop=name=>pub.readContract({address:SUBLOOP,abi:loopAbi,functionName:name});
 const [logic,prime,hollar]=(await Promise.all(['logic','prime','hollar'].map(loop))).map(a=>v.getAddress(a));
 const m=existsSync(FILE)?JSON.parse(readFileSync(FILE,'utf8')):{kind:'juicer-harvest-hollar',chainId:222222,genesis,rpc:RPC,fork,
  deployer:account.address,subLoop:SUBLOOP,subLoopLogic:logic,prime,hollar,governance:GOVERNANCE,deployments:{}};
 assert.equal(m.deployer.toLowerCase(),account.address.toLowerCase(),'the manifest belongs to another deployer');
 assert.equal(m.subLoopLogic.toLowerCase(),logic.toLowerCase(),'the loop delegates to another SubLoopLogic now');
 const save=()=>{m.artifacts={...m.artifacts,...artifactManifest};writeFileSync(FILE,json(m));};
 // the runtime equals the artifact outside its immutables, which hold exactly `filled`
 const check=async(name,address,filled)=>{
  const a=artifact(name),code=(await pub.getBytecode({address})).slice(2).toLowerCase();
  let actual=code,expected=a.deployedBytecode.object.replace(/^0x/,'').toLowerCase();
  const seen=new Set();
  for(const refs of Object.values(a.deployedBytecode.immutableReferences??{}))for(const {start,length}of refs){
   seen.add(v.getAddress(`0x${code.slice((start+length)*2-40,(start+length)*2)}`));
   const mask=s=>s.slice(0,start*2)+'0'.repeat(length*2)+s.slice((start+length)*2);actual=mask(actual);expected=mask(expected);
  }
  assert.equal(actual,expected,`${name}: runtime differs from the artifact outside immutables`);
  assert.deepEqual([...seen].sort(),[...new Set(filled.map(x=>v.getAddress(x)))].sort(),`${name}: unexpected immutables`);
  return {codeHash:v.keccak256(`0x${code}`),runtimeBytes:code.length/2};
 };
 const deploy=async(label,name,args,filled)=>{
  if(m.deployments[label]){
   const c=await check(name,m.deployments[label].address,filled(m.deployments[label].address));
   assert.equal(c.codeHash,m.deployments[label].codeHash,`${label}: code changed since recorded`);
   console.log('ALREADY DEPLOYED',label,m.deployments[label].address);
   return m.deployments[label].address;
  }
  assert.ok((await api.query.evmAccounts.contractDeployer(account.address)).isSome,`${account.address} is not a whitelisted contract deployer`);
  const a=artifact(name),data=v.encodeDeployData({abi:a.abi,bytecode:a.bytecode.object,args});
  assert.ok((data.length-2)/2<=49152,`${label}: initcode exceeds EIP-3860`);
  const gasPrice=await pub.getGasPrice()*2n,ceiling=maxTransactionGas*100n/110n;
  const estimate=BigInt(await pub.request({method:'eth_estimateGas',params:[{from:account.address,data,gas:v.toHex(ceiling),gasPrice:v.toHex(gasPrice)},'latest']}));
  const gas=(estimate*110n+99n)/100n;assert.ok(gas<=maxTransactionGas,`${label}: exceeds the native transaction gas cap`);
  const nonce=await pub.getTransactionCount({address:account.address,blockTag:'pending'});
  const predicted=v.getContractAddress({from:account.address,nonce:BigInt(nonce)});
  m.pending={label,nonce,predicted,gas};save();
  let hash;
  for(let attempt=0;;attempt++){
   // chopsticks' decoder rejects a signature whose s starts with a zero byte; a wei more re-signs it
   const serialized=await wallet.signTransaction({chainId:222222,data,gas,gasPrice:gasPrice+BigInt(attempt),nonce,type:'legacy'});
   try{hash=await pub.sendRawTransaction({serializedTransaction:serialized});break;}
   catch(e){if(attempt>=3||!String(e?.cause?.message??e).includes('Expected input with 32 bytes'))throw e;}
  }
  console.log('SENT',label,hash,'nonce',nonce,'predicted',predicted);
  const r=await pub.waitForTransactionReceipt({hash,timeout:240000});
  assert.equal(r.status,'success',`${label}: the deploy reverted`);
  assert.equal(r.contractAddress.toLowerCase(),predicted.toLowerCase());
  const c=await check(name,r.contractAddress,filled(r.contractAddress));
  m.deployments[label]={name,address:v.getAddress(r.contractAddress),args,transactionHash:hash,block:Number(r.blockNumber),nonce,gasUsed:r.gasUsed,gasLimit:gas,...c};
  delete m.pending;save();
  console.log('DEPLOYED',label,m.deployments[label].address,'gas',r.gasUsed.toString());
  return m.deployments[label].address;
 };
 const compoundLogic=await deploy('compoundLogic','CompoundLogic',[],()=>[]);
 const vaultImpl=await deploy('vaultImpl','CollateralVault',[compoundLogic],self=>[self,compoundLogic]);
 const subLoopImpl=await deploy('subLoopImpl','SubLoop',[logic],self=>[self,logic]);
 const harvester=await deploy('harvester','Harvester',[SUBLOOP,prime,hollar,GOVERNANCE],()=>[SUBLOOP,prime,hollar]);
 // bare implementations stay unclaimable; the harvester answers what the fee binding and the keeper read
 for(const [address,name] of [[vaultImpl,'CollateralVault'],[subLoopImpl,'SubLoop']]){
  assert.equal(await pub.readContract({address,abi:artifact(name).abi,functionName:'proxiableUUID'}),IMPL_SLOT,`${name}: not a UUPS implementation`);
 }
 assert.equal(v.getAddress(await pub.readContract({address:subLoopImpl,abi:loopAbi,functionName:'logic'})),logic);
 const hAbi=artifact('Harvester').abi,h=name=>pub.readContract({address:harvester,abi:hAbi,functionName:name});
 assert.deepEqual((await Promise.all(['subLoop','prime','harvestToken'].map(h))).map(a=>v.getAddress(a)),[SUBLOOP,prime,hollar]);
 assert.ok(await pub.readContract({address:harvester,abi:hAbi,functionName:'hasRole',args:['0x'+'0'.repeat(64),GOVERNANCE]}),'governance is not the harvester admin');
 const implOf=async proxy=>v.getAddress(v.slice((await api.query.evm.accountStorages(proxy,IMPL_SLOT)).toHex(),12));
 m.previous={subLoopImpl:await implOf(SUBLOOP)};save();
 console.log(json({compoundLogic,vaultImpl,subLoopImpl,harvester,logic}));
}finally{await api.disconnect();}
