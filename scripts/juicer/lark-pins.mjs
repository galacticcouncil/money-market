// One reviewed deployment per Lark genesis. Each chain is a profile: endpoints, pins,
// state files, the vaults' collateral and the bots' identity, selected with --profile=<name>
// or LARK_PROFILE (default lark4). A profile's open (null) pins come from the environment
// until they are pinned here; never disable the identity checks that read these.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {LARK4_IDENTITY as L4} from './lark4-identity.mjs';
const SIGNERS={markets:'//Alice//propeller-20261005-arb',pools:'//Alice//propeller-20261007-pools',replay:'//Alice//propeller-20261007-replay'};
// the next version's parameters, as the mainnet proposal sets them (next-governance.ts)
export const NEXT_PARAMS={harvestThreshold:2n*10n**14n,reserve:1000n*10n**18n,
 band:{relever:7500,target:7800,delever:9000},admissionMaxDeficitBps:250,exitHeadroom:{enabled:true,gapBps:200},
 revenue:{protocolFeeBps:6900,mainDiscountBps:4000,loopDiscountBps:9000},
 primePoolFeePpm:100};
// the loop keeps each band relative to the collateral's live max LTV, as bandGaps in next-governance.ts
export function bandGaps(maxLtv,{relever,target,delever}){
 assert.ok(target<=maxLtv&&maxLtv-target<=5000,`band target ${target} bps must sit within 50% under the max LTV ${maxLtv}`);
 return {target:maxLtv-target,relever:target-relever,delever:delever-target};
}
const BOTS={mirror:{BOT_INTERVAL_MS:'30000'},markets:{BOT_INTERVAL_MS:'5000',PEG_BAND_BPS:'0.5'},pools:{BOT_INTERVAL_MS:'30000'},replay:{BOT_INTERVAL_MS:'6000'}};
// a token collateral is minted for tests and priced by a mainnet mirror; a pool share is bought
// with buy.from instead (a minted share moves the price its oracle reads) and keeps its own source
const TOKENS={ETH:{assetId:34,symbol:'ETH'},TBTC:{assetId:1000765,symbol:'tBTC'}};
const NEXT_PEG={sellProfitBps:15,buyProfitBps:4};
// pool 4200's share, priced by ETH/USD times the pool's share rate
const GIGAETH={assetId:4200,symbol:'GIGAETH',mirror:false,buy:{from:34,route:[{pool:'Aave',assetIn:34,assetOut:1007},{pool:{Stableswap:4200},assetIn:1007,assetOut:4200}]}};
export const PROFILES={
 // the 7 october mainnet fork, #62 contracts; its operations keep running from here
 lark4:{
  legacy:true,
  chainName:'Lark 4 Hydration',
  genesis:'0x0a1fba23f7897cb5cbb3289db93ab605774565149b0c87033b4f2af817c9f96c',
  deployment:'20261007',
  commit:'db0799c2c13cfea880b089d737c02cfb2e116be6',
  rpc:'https://node4.lark.hydration.cloud',
  ws:'wss://node4.lark.hydration.cloud',
  // the saturated gateway: only the journal's identity, a keeper fallback and the readiness ws
  gateway:{rpc:'https://4.lark.hydration.cloud',ws:'wss://4.lark.hydration.cloud'},
  artifactDir:L4.artifactDir,
  adapterArtifact:'/tmp/hydra-augustus-london/HydraAugustus.sol/HydraAugustus.json',
  signers:SIGNERS,
  names:L4.names,collateral:TOKENS,
  hollarBucket:1000000,
  primeLanes:{trade:1000,capacity:10000,refill:10,pegPrime:150000,approval:'make sure the lark4 prime loop leveraging continues'},
  depositor:{durationS:259200,everyS:1800,delayS:null},
  // lark 4's real identities: its images, signers and files keep their names through the rename
  images:L4.images,statePrefix:L4.statePrefix,
  stack:{file:L4.stackFile,name:'propeller-oct2026',manifestConfig:'propeller-lark4-20261007-manifest-v3',keeperRpcUrls:['https://node4.lark.hydration.cloud','https://4.lark.hydration.cloud'],keeperEnv:{},bots:BOTS},
 },
 // the release candidate on Lark 0, reforked from mainnet: GIGAETH behind jETH, jBTC on tBTC, the
 // PRIME arb at mainnet's thresholds and pool 143 at the launch fee
 lark0:{
  // reforked 2026-10-21 23:07 UTC from mainnet #16,069,728 (0x4f15fa1e…0bee), runtime 455
  chainName:'Lark 0 Hydration',genesis:'0x516291656a078d4ebe68130aefa4019dcc20db6ecce5bc0a4978df4d995c494f',
  commit:'7774738d88c503331412a03e6778590331afc900',
  deployment:'lark0-20261022',
  // 0.lark goes through subway: scripts stay on node0, keepers fall back to it as on lark 4
  rpc:'https://node0.lark.hydration.cloud',ws:'wss://node0.lark.hydration.cloud',
  // the merged next-version london build: JUICER_ARTIFACT_DIR, JUICER_ADAPTER_ARTIFACT
  artifactDir:null,adapterArtifact:null,
  // the same public dev derivations; separate chains share no state
  signers:SIGNERS,
  // the final names, as the rename gives mainnet
  names:{
   synth:['Juicer Synthetic HOLLAR','jsHOLLAR'],asset:'Juicer Synthetic HOLLAR',
   aToken:['Juicer aSynth','aJSYNTH'],variableDebt:['Juicer Variable Debt Synth','vdJSYNTH'],stableDebt:['Juicer Stable Debt Synth','sdJSYNTH'],
   vaults:{ETH:['Juicer ETH','jETH'],TBTC:['Juicer BTC','jBTC']},
  },
  collateral:{ETH:GIGAETH,TBTC:TOKENS.TBTC},
  hollarBucket:5000000,
  // one 2,500 HOLLAR trade a minute (60 s pacing; 50/s refills a trade in 50 s) buys the
  // ~400k PRIME the $100k plan levers into in under 3 h of trading, inside its 10 h window.
  // the peg's PRIME comes from the baseline seed round (400k) and prepare (100k)
  primeLanes:{trade:2500,capacity:25000,refill:50,pegPrime:0,approval:'faster PRIME entry lane than lark 4 so the loop levers within the deposit window'},
  // the $100k depositor plan in 10 h, one deposit per vault every 10 min, an hour after the stack
  depositor:{durationS:36000,everyS:600,delayS:3600},
  images:{keeper:'galacticcouncil/juicer-lark-keeper',bots:'galacticcouncil/juicer-lark-bots'},
  primePool:{minDepthUsd:100000,targetDepthUsd:400000,feePpm:NEXT_PARAMS.primePoolFeePpm},
  // its PRIME arb trades only for profit, at mainnet's thresholds: from 8 to 16 october nobody sold
  // into pool 143 at up to 15.2 bps over the oracle, while buyers held the treasury's dump within
  // ~4 bps (p90 4.9). the pool rests up to 19 bps rich and 8 cheap, and the PRIME lanes take that
  peg:NEXT_PEG,
  primeCap:{shortfallBps:27,approval:'nerf prime arbitrager to make sure it stays profitable; as much as current mainnet state to test realistic scenario'},
  // levering a new deposit to the target costs ~50 bps, the default cap: lark 0 held deposits 6.5 h at it
  admission:{bps:NEXT_PARAMS.admissionMaxDeficitBps,approval:'lets bump it on lark 0 and set it as default for future deployments'},
  stack:{keeperRpcUrls:['https://node0.lark.hydration.cloud','https://0.lark.hydration.cloud'],keeperEnv:{QUOTE_DEPTH_BLOCKS:'3',DEFICIT_STOP_BPS:'250',DEFICIT_RESUME_BPS:'200'},
   bots:{...BOTS,markets:{BOT_INTERVAL_MS:'5000',PEG_SELL_PROFIT_BPS:String(NEXT_PEG.sellProfitBps),PEG_BUY_PROFIT_BPS:String(NEXT_PEG.buyProfitBps)}}},
 },
};
// the next testnet after lark 0: its plan on a chain to come, whose chain name, genesis, commit,
// endpoints and deployment id (LARK_DEPLOYMENT) stay open
PROFILES.next={...PROFILES.lark0,chainName:null,genesis:null,commit:null,deployment:null,rpc:null,ws:null,
 stack:{keeperEnv:PROFILES.lark0.stack.keeperEnv,bots:PROFILES.lark0.stack.bots}};
// lark 4 reforked for the release candidate: jBTC first, jETH added to the running deployment later.
// the refork's genesis and the built commit are pinned once known
PROFILES.lark4rc={...PROFILES.next,chainName:'Lark 4 Hydration',deployment:'lark4-20261030',
 genesis:'0x6b320d1e88d14f43170286b3b4b4ed2dedc33e35b21bc6246388fae46f8ea564',commit:'6c6c772eb9eda1ea88b72a6dd66c7985a55cc8a9',
 rpc:'https://node4.lark.hydration.cloud',ws:'wss://node4.lark.hydration.cloud',
 gateway:{rpc:'https://4.lark.hydration.cloud',ws:'wss://4.lark.hydration.cloud'},
 names:{...PROFILES.lark0.names,vaults:{TBTC:PROFILES.lark0.names.vaults.TBTC}},collateral:{TBTC:TOKENS.TBTC},
 depositor:{...PROFILES.lark0.depositor,usd:{TBTC:100000},caps:{TBTC:15n*10n**17n}},
 stack:{keeperRpcUrls:['https://node4.lark.hydration.cloud','https://4.lark.hydration.cloud'],
  keeperEnv:PROFILES.lark0.stack.keeperEnv,bots:PROFILES.lark0.stack.bots}};
// lark 0 reforked 2 nov from mainnet #16,544,945 to run the mainnet launch itself: launch-deploy.mjs, the
// one launch referendum and readiness, with only lark-only steps around them. jETH on GIGAETH alone
PROFILES.lark0eth={...PROFILES.next,chainName:'Lark 0 Hydration',deployment:'lark0-20261102',launch:true,
 genesis:'0xa637c6bb6f61286b935b883bf5c6f9dbb00aa34054d0558952f9e7284e580a2a',commit:'d91480c91a00b24b71c26396c0412a7a3af5815c',
 rpc:'https://node0.lark.hydration.cloud',ws:'wss://node0.lark.hydration.cloud',
 names:{...PROFILES.lark0.names,vaults:{ETH:PROFILES.lark0.names.vaults.ETH}},collateral:{ETH:GIGAETH},
 // the launch referendum sets pool 143's fee; no lark step may apply it first
 primePool:{...PROFILES.lark0.primePool,feePpm:null},
 depositor:{...PROFILES.lark0.depositor,usd:{ETH:100000},caps:{ETH:100n*10n**18n}},
 stack:{keeperRpcUrls:['https://node0.lark.hydration.cloud','https://0.lark.hydration.cloud'],
  keeperEnv:PROFILES.lark0.stack.keeperEnv,bots:PROFILES.lark0.stack.bots}};
// lark 0 reforked 26 nov from mainnet, which has run jETH since 6 nov: launch-deploy.mjs adopts mainnet's
// launch manifest (the fork carries that deployment) and adds jBTC, then jBTC's own referendum, with only
// lark-only steps around them
PROFILES.lark0btc={...PROFILES.next,chainName:'Lark 0 Hydration',deployment:'lark0-20261126',launch:true,
 // reforked 27 nov 11:4x UTC from mainnet #17,500,106 (0x962dc3e1…332e), runtime 458; contracts built from 7ad5ba2
 genesis:'0x904fd5d4572735385e747bddc03f6b5f56bd5deb50a389dac6a3f6c004bd6b24',commit:'7ad5ba234191fcade6bdada7beb36147027076c9',
 rpc:'https://node0.lark.hydration.cloud',ws:'wss://node0.lark.hydration.cloud',
 names:{...PROFILES.lark0.names,vaults:{TBTC:PROFILES.lark0.names.vaults.TBTC}},collateral:{TBTC:TOKENS.TBTC},
 // pool 143's fee is mainnet's already; the referendum leaves it
 primePool:{...PROFILES.lark0.primePool,feePpm:null},
 // the user's fill (27 nov): the depositors take jBTC to its cap over 10 h
 depositor:{...PROFILES.lark0.depositor,usd:{TBTC:100000},caps:{TBTC:222n*10n**16n},fill:true},
 // mainnet's keeper build and entry limit: the fork carries mainnet's pools and prices
 images:{keeper:'galacticcouncil/juicer-keeper',bots:'galacticcouncil/juicer-lark-bots'},
 // no arbitrageur on a fork: the loop's entries left PRIME 41 bps rich, past the keepers' 40.
 // the arb sells it back to 35 bps (lark-launch-arb.mjs), so entries pay 37-38
 stack:{keeperRpcUrls:['https://node0.lark.hydration.cloud','https://0.lark.hydration.cloud'],manifestConfig:'juicer-lark0-20261126-manifest-v2',
  keeperEnv:{...PROFILES.lark0.stack.keeperEnv,ENTRY_MAX_COST_BPS:'40'},
  bots:{markets:{BOT_INTERVAL_MS:'5000',PEG_SELL_PROFIT_BPS:'35',PEG_BUY_PROFIT_BPS:'4'}}}};
// lark 0 reset 14 dec from mainnet, which carries jETH live and jBTC deployed: the release proposal (the loop and vault
// upgrades, the 78/75/90 band with an 88% exit cap, the jETH cover, the jBTC launch) through its real governance, with only
// lark-only steps around it. both vaults, mainnet's keeper build and entry limit, the arb at 35/4 on treasury PRIME
PROFILES.lark0rel={...PROFILES.next,chainName:'Lark 0 Hydration',deployment:'lark0-20261214',launch:true,
 // reset ~11:20 UTC 14 dec to mainnet finalized #18,134,021 (0x0456dc62…565f), runtime 465; contracts built from f8bfdd6
 genesis:'0x781592e5a5fb24aa0662137f3675d78f6d214580c751f1ec02d0816ed0288269',commit:'f8bfdd6ef989aa308fd1a6652d98ffe5dc592726',
 rpc:'https://node0.lark.hydration.cloud',ws:'wss://node0.lark.hydration.cloud',
 names:PROFILES.lark0.names,collateral:{ETH:GIGAETH,TBTC:TOKENS.TBTC},
 primePool:{...PROFILES.lark0.primePool,feePpm:null},
 images:PROFILES.lark0btc.images,
 stack:{keeperRpcUrls:PROFILES.lark0btc.stack.keeperRpcUrls,keeperEnv:PROFILES.lark0btc.stack.keeperEnv,bots:PROFILES.lark0btc.stack.bots}};
// the least PRIME lane cap (bps) inside a profit-seeking arb's band: the pool rests up to its fee
// plus the arb's profit off the oracle, the loop pays the fee again, and a bp each goes to its own
// impact and an unmatched intent's solver haircut
export function primeCapNeed(feePpm,{sellProfitBps,buyProfitBps}){
 return Math.ceil(2*Number(feePpm)/100+Math.max(sellProfitBps,buyProfitBps)+2);
}
// lark 0's 6 bps approval and referendum keep their names, so a resumed run never re-enacts them
export function primeCapIds(bps){
 const tag=bps===6?'six':String(bps);
 return {approval:`prime-${tag}-bps`,label:`approved-lark-only-prime-${tag}-bps`};
}
export function resolveProfile(name='lark4',env={}){
 const p=PROFILES[name];
 assert.ok(p,`unknown lark profile ${name} (${Object.keys(PROFILES).join(', ')})`);
 const open=(value,key)=>value??(env[key]||null);
 const chainName=open(p.chainName,'LARK_CHAIN_NAME'),rpc=open(p.rpc,'LARK_RPC'),ws=open(p.ws,'LARK_WS')??rpc?.replace(/^http/,'ws')??null;
 if(chainName)assert.match(chainName,/lark/i,'lark tooling never targets a non-lark chain');
 const d=open(p.deployment,'LARK_DEPLOYMENT');
 // it names every state file, stack and config: new names only, never another profile's
 if(!p.deployment){
  assert.match(d??'',/^[a-z0-9][a-z0-9-]*$/,`profile ${name} has no deployment id: set LARK_DEPLOYMENT (lowercase letters, digits and dashes)`);
  assert.ok(!Object.values(PROFILES).some(q=>q.deployment===d),`deployment ${d} belongs to another profile`);
 }
 assert.deepEqual(Object.keys(p.collateral),Object.keys(p.names.vaults),'one collateral per vault');
 const dir=env.LARK_STATE_DIR||'/tmp',s=p.stack;
 const gateway=p.gateway??{rpc,ws};
 // lark 4's state files predate the rename and keep their names
 const prefix=p.statePrefix??'juicer';
 return Object.freeze({
  name,legacy:!!p.legacy,launch:!!p.launch,chainName,genesis:open(p.genesis,'LARK_GENESIS'),deployment:d,commit:open(p.commit,'LARK_COMMIT'),
  rpc,ws,gateway,
  journal:join(dir,`${prefix}-lark-${d}.json`),prices:join(dir,`${prefix}-lark-prices-${d}.json`),
  manifest:join(dir,`${prefix}-lark-manifest-${d}.json`),bringUp:join(dir,`${prefix}-lark-bringup-${d}.json`),
  artifactDir:p.artifactDir,adapterArtifact:p.adapterArtifact,
  signers:p.signers,names:p.names,collateral:p.collateral,hollarBucket:BigInt(p.hollarBucket)*10n**18n,
  // feePpm null keeps pool 143's forked fee; peg null is lark 0's peg, which pays the fee
  primePool:p.primePool??{minDepthUsd:100000,targetDepthUsd:400000,feePpm:null},primeLanes:p.primeLanes,depositor:p.depositor,images:p.images,
  peg:p.peg??null,primeCap:p.primeCap??{shortfallBps:6,approval:'Use 6 bps on Lark only (Recommended)'},admission:p.admission??null,
  stack:{
   file:join(dir,s.file??`juicer-lark-stack-${d}.json`),name:s.name??`juicer-${d}`,manifestConfig:s.manifestConfig??`juicer-${d}-manifest-v1`,
   keeperRpcUrls:s.keeperRpcUrls??[...new Set([rpc,gateway.rpc])].filter(Boolean),keeperEnv:s.keeperEnv,bots:s.bots,
   // lark 4's bots default to node4; any other chain hands them its endpoints
   botEnv:p.legacy?{}:{LARK_RPC:rpc,LARK_WS:ws},
  },
 });
}
// the chain-facing pins a script needs before it connects
export function requirePins(p=profile){
 const missing=[['chainName','LARK_CHAIN_NAME'],['genesis','LARK_GENESIS'],['rpc','LARK_RPC']].filter(([k])=>!p[k]).map(([,e])=>e);
 assert.equal(missing.length,0,`profile ${p.name} is not pinned: set ${missing.join(', ')} or pin them in lark-pins.mjs`);
 return p;
}
export const profile=resolveProfile(process.argv.find(a=>a.startsWith('--profile='))?.split('=')[1]??process.env.LARK_PROFILE??'lark4',process.env);
// native-artifacts reads these at import, so importers load this module first; the environment still wins
if(profile.artifactDir&&!process.env.JUICER_ARTIFACT_DIR)process.env.JUICER_ARTIFACT_DIR=profile.artifactDir;
if(profile.adapterArtifact&&!process.env.JUICER_ADAPTER_ARTIFACT)process.env.JUICER_ADAPTER_ARTIFACT=profile.adapterArtifact;
export const GENESIS=profile.genesis;
export const DEPLOYMENT=profile.deployment;
export const COMMIT=profile.commit;
export const CORE_FILE=profile.journal;
// price mirrors and the discount adapter journal separately (JUICER_LARK_RESULT=PRICES_FILE)
export const FILE=process.env.JUICER_LARK_RESULT||CORE_FILE;
export const PRICES_FILE=process.env.JUICER_LARK_PRICES||profile.prices;
export const MANIFEST_CONFIG=profile.stack.manifestConfig;
