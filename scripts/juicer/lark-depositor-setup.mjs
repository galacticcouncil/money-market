// Lark only: fund simulated depositors (public test accounts 21..28) with an uneven
// split of about $100k of test collateral and lift the vault TVL caps to fit it. a bought
// collateral (lark-collateral.mjs) is bought by each depositor with minted input.
// the deposits bot spends it; nothing here deposits. with depositor.fill a vault's plan is
// the room under its cap, less half a bp of it, and the depositors end up holding exactly the plan.
import assert from 'node:assert/strict';
import {context,v,testAccount,live} from './lark-context.mjs';
import {profile} from './lark-pins.mjs';
import {buyQuote,buyMax,fundCalls,checkBuys,assertBought} from './lark-collateral.mjs';
// the plan's dollars and caps per vault come from the profile, the two-vault split by default
const USERS=8,USD=profile.depositor?.usd??{ETH:45000,TBTC:55000},CAP=profile.depositor?.caps??{ETH:25n*10n**18n,TBTC:10n**18n},
 ORACLE='0xAD33C0F0C42C5A0EAA65b5895D2BdB20cb6E8760';
const c=await context();
try{
 const {api,r,save,readSig,govEvm,enact,nativeAccount}=c;
 // a launch profile's journal also holds the vaults it adopted; only the profile's collateral is planned
 const vaults=r.vaults.filter(x=>profile.collateral[x.name]);
 if(!r.depositor){
  // seeded log-uniform weights: a few whales, mostly small holders
  let seed=20261007;const rand=()=>((seed=Math.imul(seed^seed>>>15,seed|1)^seed+Math.imul(seed^seed>>>7,seed|61),(seed^seed>>>14)>>>0)/4294967296);
  const users=await Promise.all(Array.from({length:USERS},async(_,i)=>{const a=testAccount(21+i);return {index:21+i,address:a.address,who:await nativeAccount(a.address)};}));
  const plan=[];
  for(const vault of vaults){
   const price=await readSig(ORACLE,'function getAssetPrice(address) view returns(uint256)',[vault.asset]);
   const cap=await readSig(vault.address,'function tvlCap() view returns(uint256)');
   const total=profile.depositor?.fill?cap-await readSig(vault.address,'function totalAssets() view returns(uint256)')-cap/20000n
    :BigInt(USD[vault.name])*10n**26n/price;
   assert.ok(total>0n,`${vault.name}: no room under the cap`);
   const weights=users.map(()=>BigInt(Math.floor(1e6*20**rand())));
   const sum=weights.reduce((a,b)=>a+b,0n),shares=weights.map(w=>total*w/sum);
   shares[0]+=total-shares.reduce((a,b)=>a+b,0n);
   const col=profile.collateral[vault.name],quote=col.buy&&await buyQuote(c,col);
   plan.push({name:vault.name,vault:vault.address,assetId:vault.assetId,asset:vault.asset,total:total.toString(),usd:profile.depositor?.fill?Number(total*price/10n**26n):USD[vault.name],split:shares.map(String),
    ...(quote?{buy:{from:col.buy.from,max:shares.map(x=>buyMax(x,quote).toString())}}:{})});
  }
  r.depositor={users,plan};save();
 }
 const {users,plan}=r.depositor;
 for(const p of plan)assert.equal(p.assetId,profile.collateral[p.name].assetId,`${p.name}: the plan was made for another collateral`);
 // a bought share's issuance grows by the plan, its input's by what the buys may spend
 const minted=new Map(),mint=(id,amount)=>minted.set(id,(minted.get(id)??0n)+BigInt(amount));
 for(const p of plan){mint(p.assetId,p.total);for(const x of p.buy?.max??[])mint(p.buy.from,x);}
 mint(20,BigInt(USERS)*2n*10n**17n);
 // a mint above the fuse headroom is parked as reserved balance and locks the asset; a fresh
 // fork's window can be fuller than the plan allows, so lark raises that fuse first
 const raises=[];
 for(const [id,amount] of minted){
  const limit=(await api.query.assetRegistry.assets(id)).unwrap().xcmRateLimit.unwrapOr(null)?.toBigInt();
  const state=(await api.query.circuitBreaker.assetLockdownState(id)).unwrapOr(null);
  if(limit===undefined||!state)continue;
  assert.ok(state.isUnlocked,`${id} is in lockdown`);
  const used=(await api.query.tokens.totalIssuance(id)).toBigInt()-state.asUnlocked[1].toBigInt();
  if(amount>limit-used)raises.push(api.tx.assetRegistry.update(id,null,null,null,(used+2n*amount).toString(),null,null,null,null));
 }
 const capAbi=v.parseAbi(['function setTvlCap(uint256)']),caps=[];
 // what a depositor already holds counts toward its share (the deposits bot reads the sum as what is left to deposit)
 const held=new Map();
 for(const u of users)for(const p of plan)held.set(`${u.who}:${p.assetId}`,(await api.call.currenciesApi.account(p.assetId,u.who)).free.toBigInt());
 // a cap the deploy already set stays untouched
 for(const x of vaults)if(await readSig(x.address,'function tvlCap() view returns(uint256)')!==CAP[x.name])caps.push(govEvm(x.address,capAbi,'setTvlCap',[CAP[x.name]],500000));
 const calls=[
  ...raises,
  ...caps,
  ...users.flatMap((u,i)=>[api.tx.duster.whitelistAccount(u.who),
   api.tx.currencies.updateBalance(u.who,0,(10n*10n**12n).toString()),
   api.tx.currencies.updateBalance(u.who,20,(2n*10n**17n).toString()),
   ...plan.flatMap(p=>fundCalls(api,u.who,profile.collateral[p.name],BigInt(p.split[i])-(profile.depositor?.fill?held.get(`${u.who}:${p.assetId}`):0n),p.buy?.max[i]))]),
 ];
 // the raises above make the buys' fuse room
 const buys=plan.filter(p=>p.buy).length*users.length;
 if(buys)await checkBuys(c,'depositor-setup',calls,buys);
 await enact('depositor-setup',calls);
 if(live){
  for(const u of users)for(const p of plan)assert.equal((await api.query.tokens.accounts(u.who,p.assetId)).reserved.toBigInt(),0n,`${u.address} ${p.name} parked by the fuse`);
  if(buys)assertBought(r,'depositor-setup');
  r.checks.depositorFunded=true;save();
 }
 for(const p of plan)console.log(p.name,'total',p.total,'usd',p.usd,'split',p.split.map(x=>(Number(x)/1e18).toFixed(4)).join(' '));
 for(const x of vaults)console.log(x.name,'tvlCap',await readSig(x.address,'function tvlCap() view returns(uint256)'));
}finally{await c.api.disconnect();}
