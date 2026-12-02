// Lark only, for a launch-process profile that skips lark-launch-market.mjs: the second keeper signer funded,
// dust-protected and recorded, then, once the launch is adopted, both test keepers given the loop's KEEPER_ROLE
// (a mainnet fork's ICE wiring is the live launch's; lark-ice-wiring.mjs is for the all-lark bring-up).
// lark-deposit-guardian.mjs grants their vault role. The referendum names mainnet's keepers, whose keys a fork lacks.
//   node lark-launch-keepers.mjs [--live]
import assert from 'node:assert/strict';
import {context,testAccount,live,v,role} from './lark-context.mjs';
import {profile} from './lark-pins.mjs';
assert.ok(profile.launch,`${profile.name} is not a launch-process profile`);
const c=await context();
try{
 const {r,api,save,nativeAccount}=c,second=testAccount(20);
 const who=await nativeAccount(second.address);
 r.testSigners.keeperSecondary=second.address;save();
 await c.enact('fund-second-keeper',[api.tx.duster.whitelistAccount(who),
  api.tx.currencies.updateBalance(who,0,(100n*10n**12n).toString()),api.tx.currencies.updateBalance(who,20,(10n**18n).toString())]);
 if(live){
  assert.ok(await c.pub.getBalance({address:second.address})>0n,'the second keeper has no WETH for gas');
  r.checks.secondKeeper=second.address;save();
  console.log('SECOND KEEPER',second.address);
 }
 const source=r.addresses?.source;
 if(source){
  const abi=v.parseAbi(['function hasRole(bytes32,address) view returns (bool)','function grantRole(bytes32,address)']),keeperRole=role('KEEPER_ROLE');
  const keepers=[r.testSigners.keeper,r.testSigners.keeperSecondary];
  const missing=[];
  for(const k of keepers)if(!await c.pub.readContract({address:source,abi,functionName:'hasRole',args:[keeperRole,k]}))missing.push(k);
  if(missing.length)await c.enact('test-keepers-loop-role',missing.map(k=>c.govEvm(source,abi,'grantRole',[keeperRole,k],500000)));
  if(live){
   for(const k of keepers)assert.ok(await c.pub.readContract({address:source,abi,functionName:'hasRole',args:[keeperRole,k]}),`${k} lacks KEEPER_ROLE`);
   r.checks.testKeepersLoopRole=keepers;save();
   console.log('TEST KEEPERS',keepers.join(', '));
  }
 }
}finally{await c.api.disconnect();}
