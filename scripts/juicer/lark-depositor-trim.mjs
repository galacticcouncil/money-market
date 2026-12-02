// Lark only: leave `room` (base units, default 0.01 of an 18-decimal collateral) under a filling vault's cap.
// what the depositors hold beyond cap − totalAssets − room is burnt from the biggest holders; the deposits bot
// reads their sum as what is left, so it just deposits that much less.   node lark-depositor-trim.mjs [room] [--live]
import assert from 'node:assert/strict';
import {context,live} from './lark-context.mjs';
const room=BigInt(process.argv.slice(2).find(a=>/^\d+$/.test(a))??String(10n**16n));
const c=await context();
try{
 const {api,r,save,readSig,enact}=c;
 assert.ok(r.depositor,'run lark-depositor-setup.mjs first');
 for(const p of r.depositor.plan){
  const cap=await readSig(p.vault,'function tvlCap() view returns(uint256)'),assets=await readSig(p.vault,'function totalAssets() view returns(uint256)');
  const held=[];
  for(const u of r.depositor.users)held.push([u,(await api.call.currenciesApi.account(p.assetId,u.who)).free.toBigInt()]);
  const sum=held.reduce((a,[,b])=>a+b,0n),excess=sum-(cap-assets-room);
  console.log(p.name,'room after the plan',String(cap-assets-sum),'wanted',String(room),'trim',String(excess));
  if(excess<=0n)continue;
  held.sort((a,b)=>b[1]>a[1]?1:b[1]<a[1]?-1:0);
  const calls=[];let left=excess;
  for(const [u,b] of held){
   if(left===0n)break;
   const cut=b<left?b:left;
   calls.push(api.tx.currencies.updateBalance(u.who,p.assetId,(-cut).toString()));left-=cut;
  }
  await enact(`depositor-trim-${p.name}-${excess}`,calls);
  if(live){r.depositor.trims=[...(r.depositor.trims??[]),{name:p.name,room:String(room),trimmed:String(excess),at:new Date().toISOString()}];save();}
 }
}finally{await c.api.disconnect();}
