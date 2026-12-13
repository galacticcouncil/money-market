// Lark only, for a launch-process profile: the markets bot's PRIME arb on pool 143. A mainnet fork has no
// arbitrageur, so the loop's entries push PRIME's premium past the keepers' limit and stay there. The arb
// signer gets PRIME, HDX and test HOLLAR, binds its EVM address, and its manifest keeps mainnet's oracles
// (every row mirror:false, nothing mirrors a forked feed); it tops up below half and carries the depositor plan.
//   node lark-launch-arb.mjs [--live]
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {context,live,v} from './lark-context.mjs';
import {profile} from './lark-pins.mjs';
assert.ok(profile.launch,`${profile.name} is not a launch-process profile`);
const PRIME=43,HOLLAR='0x531a654d1696ED52e7275A8cede955E82620f99a',ORACLE='0xAD33C0F0C42C5A0EAA65b5895D2BdB20cb6E8760';
const token=id=>`0x${(0x100000000n+BigInt(id)).toString(16).padStart(40,'0')}`;
const prime=BigInt(process.env.ARB_PRIME??String(1_000_000n*10n**6n)),hollar=BigInt(process.env.ARB_HOLLAR??String(10_000n*10n**18n));
const hdx=10_000n*10n**12n;
const erc20=v.parseAbi(['function balanceOf(address) view returns (uint256)']);
const c=await context();
try{
 const {r,api,save,pub,arb}=c,who=arb.address,evm='0x'+Buffer.from(arb.publicKey.slice(0,20)).toString('hex');
 const free=async id=>(await api.call.currenciesApi.account(id,who)).free.toBigInt();
 const [heldPrime,heldHdx]=[await free(PRIME),await free(0)];
 const top=[...(heldPrime<prime/2n?[[PRIME,prime-heldPrime]]:[]),...(heldHdx<hdx/2n?[[0,hdx-heldHdx]]:[])];
 if(top.length)await c.enact(`fund-arb-${top.map(([id,a])=>`${id}-${a}`).join('-')}`,[api.tx.duster.whitelistAccount(who),
  ...top.map(([id,amount])=>api.tx.currencies.updateBalance(who,id,amount.toString()))]);
 // a mint above PRIME's deposit limit is parked by the circuit breaker: lift the lockdown, release it
 const parked=(await api.query.tokens.reserves(who,PRIME)).find(x=>x.id.toUtf8()==='depositc')?.amount.toBigInt()??0n;
 if(parked>0n){
  const locked=(await api.query.circuitBreaker.assetLockdownState(PRIME)).unwrapOr(null)?.isLocked;
  await c.enact(`release-arb-${PRIME}`,[...(locked?[api.tx.circuitBreaker.forceLiftLockdown(PRIME)]:[]),api.tx.circuitBreaker.releaseDeposit(who,PRIME)]);
 }
 if(live&&(await api.query.evmAccounts.accountExtension(evm)).isNone)await c.sign(api.tx.evmAccounts.bindEvmAddress(),'arb.bind-evm',arb);
 const heldHollar=await pub.readContract({address:HOLLAR,abi:erc20,functionName:'balanceOf',args:[evm]});
 if(heldHollar<hollar/2n)await c.mintTestHollar(`arb.mint-test-hollar-${hollar-heldHollar}`,evm,hollar-heldHollar);
 const source=await pub.readContract({address:ORACLE,abi:v.parseAbi(['function getSourceOfAsset(address) view returns (address)']),functionName:'getSourceOfAsset',args:[token(PRIME)]});
 // markets reads collateral from the vaults; none keeps it to pool 143
 const manifest={rpc:profile.rpc,genesis:r.genesis,chainName:profile.chainName,signers:profile.signers,runtime:r.runtime,
  oracles:[{assetId:PRIME,asset:token(PRIME),name:'PRIME',address:source,mirror:false}],addresses:r.addresses,vaults:[],
  ...(r.depositor?{depositor:r.depositor}:{})};
 writeFileSync(profile.manifest,JSON.stringify(manifest,null,2)+'\n');
 console.log('MANIFEST',profile.manifest);
 if(live){
  assert.ok((await api.query.evmAccounts.accountExtension(evm)).isSome,'the arb has no EVM binding');
  assert.ok(await free(PRIME)>=prime/2n,'the arb holds too little PRIME');
  assert.ok(await pub.readContract({address:HOLLAR,abi:erc20,functionName:'balanceOf',args:[evm]})>=hollar/2n,'the arb holds too little HOLLAR');
  r.testSigners.arb=evm;r.checks.arbFunded={who,evm,prime:String(await free(PRIME)),hdx:String(await free(0))};save();
  console.log('ARB',who,evm);
 }
}finally{await c.api.disconnect();}
