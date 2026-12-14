// A replacement CollateralVault implementation, constructed with the CompoundLogic the live vault already
// delegates to. The deployer's one transaction; the upgrade itself is governance's (vault-upgrade-proposal.mjs).
// Resumes from the manifest.
//   node scripts/juicer/vault-impl-deploy.mjs <manifest.json> [--fork]
//   JUICER_ARTIFACT_DIR (reviewed london build), RPC (eth http), WS (default from RPC),
//   JUICER_VAULT (the proxy whose CompoundLogic it binds, default jETH)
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
assert.ok(FILE&&!FILE.startsWith('--'),'usage: vault-impl-deploy.mjs <manifest.json> [--fork]');
const RPC=process.env.RPC,WS=process.env.WS||RPC?.replace(/^http/,'ws');
assert.ok(RPC,'set RPC to the eth rpc');
if(fork)for(const url of [RPC,WS])assert.match(new URL(url).hostname,/^(127\.0\.0\.1|localhost)$/,'--fork deploys with a public dev key, to a local fork only');
else assert.ok(process.env.JUICER_DEPLOYER_KEY_FILE,'set JUICER_DEPLOYER_KEY_FILE (a path, never the key), or --fork');
const account=fork?mnemonicToAccount('test test test test test test test test test test test junk',{addressIndex:Number(process.env.JUICER_DEPLOYER_INDEX??21)})
 :privateKeyToAccount(readFileSync(process.env.JUICER_DEPLOYER_KEY_FILE,'utf8').trim());
const VAULT=process.env.JUICER_VAULT??'0x98db179d65b8abc53946bd89b3433a4fd3bfb60c';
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
 const a=artifact('CollateralVault'),abi=a.abi;
 const read=(address,functionName,args=[])=>pub.readContract({address,abi,functionName,args});
 // substrate storage: a fork's eth_getStorageAt answers zeros
 const implOf=async proxy=>v.getAddress(v.slice((await api.query.evm.accountStorages(proxy,IMPL_SLOT)).toHex(),12));
 const compoundLogic=await read(VAULT,'compoundLogic');
 const m=existsSync(FILE)?JSON.parse(readFileSync(FILE,'utf8')):{kind:'juicer-vault-impl',chainId:222222,genesis,rpc:RPC,fork,
  deployer:account.address,vault:VAULT,previousImpl:await implOf(VAULT),compoundLogic};
 assert.equal(m.deployer.toLowerCase(),account.address.toLowerCase(),'the manifest belongs to another deployer');
 assert.equal(m.compoundLogic.toLowerCase(),compoundLogic.toLowerCase(),'the vault delegates to another CompoundLogic now');
 const save=()=>{m.artifacts={...m.artifacts,...artifactManifest};writeFileSync(FILE,json(m));};
 // the runtime equals the artifact outside its immutables, which hold the impl itself and the CompoundLogic
 const check=async address=>{
  const code=(await pub.getBytecode({address})).slice(2).toLowerCase();
  let actual=code,expected=a.deployedBytecode.object.replace(/^0x/,'').toLowerCase();
  const filled=new Set();
  for(const refs of Object.values(a.deployedBytecode.immutableReferences??{}))for(const {start,length}of refs){
   filled.add(v.getAddress(`0x${code.slice((start+length)*2-40,(start+length)*2)}`));
   const mask=s=>s.slice(0,start*2)+'0'.repeat(length*2)+s.slice((start+length)*2);actual=mask(actual);expected=mask(expected);
  }
  assert.equal(actual,expected,'runtime differs from the artifact outside immutables');
  assert.deepEqual([...filled].sort(),[v.getAddress(address),v.getAddress(compoundLogic)].sort(),'unexpected immutables');
  assert.equal(await read(address,'proxiableUUID'),IMPL_SLOT,'not a UUPS implementation');
  // the constructor disabled initializers: nobody can take the bare implementation
  await assert.rejects(pub.simulateContract({address,abi,functionName:'initialize',account:account.address,
   args:['x','x',VAULT,VAULT,VAULT,v.zeroAddress,VAULT,VAULT,VAULT,VAULT,0n,account.address]}),'the implementation can be initialized');
  return {codeHash:v.keccak256(`0x${code}`),runtimeBytes:code.length/2};
 };
 if(m.deployment){
  const c=await check(m.deployment.address);
  assert.equal(c.codeHash,m.deployment.codeHash,'code changed since recorded');
  console.log('ALREADY DEPLOYED',m.deployment.address);
 }else{
  assert.ok((await api.query.evmAccounts.contractDeployer(account.address)).isSome,`${account.address} is not a whitelisted contract deployer`);
  const data=v.encodeDeployData({abi,bytecode:a.bytecode.object,args:[compoundLogic]});
  assert.ok((data.length-2)/2<=49152,'initcode exceeds EIP-3860');
  const gasPrice=await pub.getGasPrice()*2n,ceiling=maxTransactionGas*100n/110n;
  const estimate=BigInt(await pub.request({method:'eth_estimateGas',params:[{from:account.address,data,gas:v.toHex(ceiling),gasPrice:v.toHex(gasPrice)},'latest']}));
  const gas=(estimate*110n+99n)/100n;assert.ok(gas<=maxTransactionGas,'exceeds the native transaction gas cap');
  const nonce=await pub.getTransactionCount({address:account.address,blockTag:'pending'});
  const predicted=v.getContractAddress({from:account.address,nonce:BigInt(nonce)});
  m.pending={nonce,predicted,gas};save();
  let hash;
  for(let attempt=0;;attempt++){
   // chopsticks' decoder rejects a signature whose s starts with a zero byte; a wei more re-signs it
   const serialized=await wallet.signTransaction({chainId:222222,data,gas,gasPrice:gasPrice+BigInt(attempt),nonce,type:'legacy'});
   try{hash=await pub.sendRawTransaction({serializedTransaction:serialized});break;}
   catch(e){if(attempt>=3||!String(e?.cause?.message??e).includes('Expected input with 32 bytes'))throw e;}
  }
  console.log('SENT',hash,'nonce',nonce,'predicted',predicted);
  const r=await pub.waitForTransactionReceipt({hash,timeout:240000});
  assert.equal(r.status,'success','the deploy reverted');
  assert.equal(r.contractAddress.toLowerCase(),predicted.toLowerCase());
  const c=await check(r.contractAddress);
  m.deployment={address:v.getAddress(r.contractAddress),transactionHash:hash,block:Number(r.blockNumber),nonce,gasUsed:r.gasUsed,gasLimit:gas,...c};
  delete m.pending;save();
  console.log('DEPLOYED CollateralVault',m.deployment.address,'gas',r.gasUsed.toString(),'bound to CompoundLogic',compoundLogic);
 }
}finally{await api.disconnect();}
