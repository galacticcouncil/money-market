// Lark only: a public test depositor (mnemonic index 23) with collateral, HDX and WETH, through one referendum,
// to exercise a launched vault the way a user does.   node lark-launch-user.mjs <assetId> <amount> [--live]
import assert from 'node:assert/strict';
import {context,testAccount,live} from './lark-context.mjs';
const [assetId,amount]=process.argv.slice(2).filter(a=>!a.startsWith('--'));
assert.ok(assetId&&/^\d+$/.test(amount??''),'usage: lark-launch-user.mjs <assetId> <amount in base units> [--live]');
const c=await context();
try{
 const {r,api,save,nativeAccount}=c,user=testAccount(23),who=await nativeAccount(user.address);
 await c.enact(`fund-test-user-${assetId}-${amount}`,[api.tx.duster.whitelistAccount(who),
  api.tx.currencies.updateBalance(who,0,(100n*10n**12n).toString()),api.tx.currencies.updateBalance(who,20,(10n**18n).toString()),
  api.tx.currencies.updateBalance(who,Number(assetId),amount)]);
 // a mint above the asset's deposit limit is parked by the circuit breaker: lift the lockdown, release it
 const parked=(await api.query.tokens.reserves(who,Number(assetId))).find(x=>x.id.toUtf8()==='depositc')?.amount.toBigInt()??0n;
 if(parked>0n){
  const locked=(await api.query.circuitBreaker.assetLockdownState(Number(assetId))).unwrapOr(null)?.isLocked;
  await c.enact(`release-test-user-${assetId}`,[...(locked?[api.tx.circuitBreaker.forceLiftLockdown(Number(assetId))]:[]),api.tx.circuitBreaker.releaseDeposit(who,Number(assetId))]);
 }
 if(live){
  const free=(await api.call.currenciesApi.account(Number(assetId),who)).free.toBigInt();
  assert.ok(free>=BigInt(amount),`the test user holds ${free} of asset ${assetId}`);
  r.testSigners.user=user.address;save();console.log('TEST USER',user.address,'asset',assetId,free.toString());
 }
}finally{await c.api.disconnect();}
