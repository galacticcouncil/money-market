// Governance's half of a CollateralVault implementation upgrade:
//   dispatcher.dispatchAsAaveManager(evm.call(governance → vault proxy, upgradeTo(impl)))
// upgradeTo, not upgradeToAndCall(impl, 0x): OpenZeppelin 4.9 forces the delegatecall even for empty data, and the
// vault has no fallback, so that call reverts, which the dispatcher only reports as an event.
//   node scripts/juicer/vault-upgrade-proposal.mjs <impl | impl manifest.json | --placeholder> <dir> [vault ...]
//     writes <dir>/plan.json and <dir>/proposal.hex; then whitelist-proposal.mjs <dir>/plan.json <dir>/whitelist.json
//   node scripts/juicer/vault-upgrade-proposal.mjs --decode <dir>   writes <dir>/decoded.txt from both
// WS (default the mainnet archive), RPC (default from WS), JUICER_ARTIFACT_DIR (the impl's build, checked against its code)
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const require=createRequire(import.meta.url);
const {ApiPromise,WsProvider}=require('@polkadot/api');
const v=require('viem');
const GOV='0xAa7e0000000000000000000000000000000Aa7e0',COMMITTEE='0xAA7e0000000000000000000000000000000AA7E1';
const VAULTS={'0x98db179d65b8abc53946bd89b3433a4fd3bfb60c':'jETH vault','0x507b64e0f1b2044be9971bb3112349f79e796ee9':'jBTC vault'};
const IMPL_SLOT='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const GAS=500_000n,MAX_FEE=600_000_000n;
const VAULT_ABI=v.parseAbi(['function upgradeTo(address newImplementation)','function upgradeToAndCall(address newImplementation, bytes data) payable',
 'function proxiableUUID() view returns (bytes32)','function compoundLogic() view returns (address)','function hasRole(bytes32,address) view returns (bool)',
 'function UPGRADER_ROLE() view returns (bytes32)','function symbol() view returns (string)']);
const args=process.argv.slice(2),decode=args[0]==='--decode';
const WS=process.env.WS||'wss://hdx.tarn.hydration.cloud',RPC=process.env.RPC||WS.replace(/^ws/,'http');
const api=await ApiPromise.create({provider:new WsProvider(WS,2500,{},120000),noInitWarn:true});
const pub=v.createPublicClient({transport:v.http(RPC,{timeout:120000})});
const name=a=>VAULTS[a.toLowerCase()]??(a.toLowerCase()===GOV.toLowerCase()?'governance (AaveManager)':a.toLowerCase()===COMMITTEE.toLowerCase()?'TC emergency admin':null);

// a polkadot-js call as an indented tree, evm inputs decoded with the vault abi
function tree(call,placeholder){
 const lines=[];
 const leaf=(k,x,pad)=>{
  if(k==='input'){
   const {functionName,args:inner}=v.decodeFunctionData({abi:VAULT_ABI,data:x});
   const shown=inner.map(a=>`${a}${a.toLowerCase?.()===v.zeroAddress&&placeholder?' (placeholder: the deployed implementation)':''}`);
   return `${pad}${k}: ${functionName}(${shown.join(', ')})`;
  }
  const label=typeof x==='string'&&/^0x[0-9a-fA-F]{40}$/.test(x)&&name(x)?` (${name(x)})`:'';
  return `${pad}${k}: ${x}${label}`;
 };
 const walk=(node,pad)=>{
  if(node&&typeof node==='object'&&'section' in node&&'method' in node){
   lines.push(`${pad}${node.section}.${node.method}`);
   for(const [k,x]of Object.entries(node.args??{}))
    if(x&&typeof x==='object'&&!Array.isArray(x)&&'section' in x){lines.push(`${pad}  ${k}:`);walk(x,pad+'    ');}
    else if(Array.isArray(x)&&x.length&&typeof x[0]==='object'&&'section' in x[0])x.forEach((c,i)=>{lines.push(`${pad}  ${k}[${i}]:`);walk(c,pad+'    ');});
    else lines.push(leaf(k,typeof x==='object'?JSON.stringify(x):x,pad+'  '));
  }
 };
 walk(call.toHuman(),'');
 return lines.join('\n');
}

try{
 if(decode){
  const dir=args[1],plan=JSON.parse(readFileSync(join(dir,'plan.json'),'utf8')),w=JSON.parse(readFileSync(join(dir,'whitelist.json'),'utf8'));
  const c=hex=>api.createType('Call',hex),inner=c(plan.proposal.hex);
  assert.equal(inner.hash.toHex(),w.inner.hash,'whitelist.json is for another call');
  const section=(title,hex)=>`===== ${title} (${c(hex).encodedLength} bytes, hash ${c(hex).hash.toHex()}) =====\n${hex}\n${tree(c(hex),plan.placeholder)}\n`;
  const previous=[...new Set(Object.values(plan.previous))].join(', ');
  const out=[`${plan.placeholder?'PLACEHOLDER: regenerate with the deployed implementation before submitting\n\n':''}`
   +`upgrade ${plan.vaults.map(r=>`${r.address} (${r.symbol})`).join(', ')}: ${previous} → ${plan.impl}\n`
   +`checked on ${plan.checkedAt.ws} at block ${plan.checkedAt.block}, spec ${plan.checkedAt.specVersion}\n`,
   section(`1. technical committee motion, ${w.motion.threshold} of ${w.motion.members}`,w.motion.call),
   section('2. preimage to note: whitelist.dispatchWhitelistedCallWithPreimage(the upgrade call)',w.referendum.preimage.hex),
   section(`3. referenda.submit on ${w.referendum.track.name}`,w.referendum.submit),
   `===== 4. referenda.placeDecisionDeposit(<referendum index>): ${Number(BigInt(w.referendum.track.decisionDeposit)/10n**12n).toLocaleString('en-US')} HDX =====\n`];
  writeFileSync(join(dir,'decoded.txt'),out.join('\n'));
  console.log('written',join(dir,'decoded.txt'));
 }else{
  const [target,dir,...vaultArgs]=args;
  assert.ok(target&&dir,'usage: vault-upgrade-proposal.mjs <impl | impl manifest.json | --placeholder> <dir> [vault ...]');
  const placeholder=target==='--placeholder';
  const impl=placeholder?v.zeroAddress:v.getAddress(target.endsWith('.json')?JSON.parse(readFileSync(target,'utf8')).deployment.address:target);
  const vaults=(vaultArgs.length?vaultArgs:['0x98db179d65b8abc53946bd89b3433a4fd3bfb60c']).map(a=>v.getAddress(a));
  const read=(address,functionName,a=[])=>pub.readContract({address,abi:VAULT_ABI,functionName,args:a});
  const previous={},rows=[];
  if(!placeholder){
   assert.equal(await read(impl,'proxiableUUID'),IMPL_SLOT,'the implementation is not UUPS');
   if(process.env.JUICER_ARTIFACT_DIR){
    const {artifact}=await import('./native-artifacts.mjs');
    const a=artifact('CollateralVault'),code=(await pub.getBytecode({address:impl})).slice(2).toLowerCase();
    let actual=code,expected=a.deployedBytecode.object.replace(/^0x/,'').toLowerCase();
    for(const refs of Object.values(a.deployedBytecode.immutableReferences??{}))for(const {start,length}of refs){
     const mask=s=>s.slice(0,start*2)+'0'.repeat(length*2)+s.slice((start+length)*2);actual=mask(actual);expected=mask(expected);
    }
    assert.equal(actual,expected,'the implementation is not the reviewed build');
   }
  }
  for(const vault of vaults){
   previous[vault]=v.getAddress(v.slice((await api.query.evm.accountStorages(vault,IMPL_SLOT)).toHex(),12));
   assert.ok(await read(vault,'hasRole',[await read(vault,'UPGRADER_ROLE'),GOV]),`governance cannot upgrade ${vault}`);
   if(!placeholder){
    assert.notEqual(previous[vault],impl,`${vault} already runs it`);
    assert.equal((await read(impl,'compoundLogic')).toLowerCase(),(await read(vault,'compoundLogic')).toLowerCase(),`${vault} delegates to another CompoundLogic`);
    // the exact evm call, simulated as governance on live state; and the variant that would fail
    await pub.call({account:GOV,to:vault,data:v.encodeFunctionData({abi:VAULT_ABI,functionName:'upgradeTo',args:[impl]}),gas:GAS});
    await assert.rejects(pub.call({account:GOV,to:vault,data:v.encodeFunctionData({abi:VAULT_ABI,functionName:'upgradeToAndCall',args:[impl,'0x']}),gas:GAS}),
     'upgradeToAndCall(impl, 0x) unexpectedly succeeds');
   }
   rows.push({address:vault,symbol:await read(vault,'symbol'),previousImpl:previous[vault]});
  }
  const evmCall=vault=>api.tx.evm.call(GOV,vault,v.encodeFunctionData({abi:VAULT_ABI,functionName:'upgradeTo',args:[impl]}),0,GAS,MAX_FEE,null,null,[],[]);
  const calls=vaults.map(vault=>api.tx.dispatcher.dispatchAsAaveManager(evmCall(vault)));
  const proposal=(calls.length===1?calls[0]:api.tx.utility.batchAll(calls)).method;
  const plan={kind:'juicer-vault-upgrade',governance:GOV,impl,placeholder,vaults:rows,previous,
   checkedAt:{ws:WS,block:(await api.rpc.chain.getHeader()).number.toNumber(),specVersion:(await api.rpc.state.getRuntimeVersion()).specVersion.toNumber()},
   proposal:{hex:proposal.toHex(),hash:proposal.hash.toHex(),len:proposal.encodedLength},batches:[{calls:calls.length}]};
  if(!existsSync(dir))mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plan.json'),JSON.stringify(plan,null,2)+'\n');
  writeFileSync(join(dir,'proposal.hex'),plan.proposal.hex+'\n');
  console.log(`${placeholder?'PLACEHOLDER ':''}upgrade call ${plan.proposal.hash} (${plan.proposal.len} bytes): ${rows.map(r=>r.symbol).join(', ')} → ${impl}`);
  console.log(tree(api.createType('Call',plan.proposal.hex),placeholder));
 }
}finally{await api.disconnect();}
