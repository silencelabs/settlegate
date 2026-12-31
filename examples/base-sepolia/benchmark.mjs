import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettleGateStore } from '../../dist/src/core/store.js';
import { ExecutionEngine } from '../../dist/src/core/engine.js';
import { X402ProxyAdapter } from '../../dist/src/adapters/x402.js';
import { computePayloadHash } from '../../dist/src/core/store.js';
const dir=mkdtempSync(join(tmpdir(),'settlegate-bench-'));const store=new SettleGateStore(join(dir,'bench.db'));let calls=0;
const upstream=createServer(async(req,res)=>{for await(const _ of req){}calls++;res.end(JSON.stringify({observed_effect:'PASS',result:{payload:'ok'}}));});
await new Promise(r=>upstream.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${upstream.address().port}`;
const adapter=new X402ProxyAdapter({store,engine:new ExecutionEngine(store,{reconciliation:{max_attempts:1,backoff_ms:0}}),upstreamUrl:url,policy:{max_payment_per_call_usd:1,rolling_60m_spend_cap_usd:1e9,quote_max_age_seconds:3600,require_signature_binding:true,signature_mode:'mock'},handlersBuilder:()=>({executeEffect:async()=>{const r=await fetch(url,{method:'POST',body:'{}'});return r.json();}})});
const port=await adapter.listen(0);const proxy=`http://127.0.0.1:${port}/paid`;const n=Number(process.env.BENCH_N||500);assert.ok(Number.isInteger(n)&&n>0&&n<=10000);const samples={direct:[],proxy:[],replay:[]};
function request(i){const opId=`bench-${i}`,body={i},digest=computePayloadHash({opId,method:'POST',url:'/paid',body,amountUsd:0.01});return {method:'POST',headers:{'x-idempotency-key':opId,'content-type':'application/json'},body:JSON.stringify({body,accepts:[{scheme:'exact',network:'base-sepolia',maxAmountUsd:0.01,payTo:'0x1111111111111111111111111111111111111111',asset:'0x2222222222222222222222222222222222222222',quoteIssuedAtMs:Date.now()}],payment:{nonce:opId,signature:`mock:${digest.slice(0,16)}`}})};}
async function measure(kind,target,options,record){const start=performance.now();const r=await fetch(target,options);const body=await r.json();assert.equal(r.status,200);if(kind!=='direct')assert.equal(r.headers.get('x-settlegate-observed-effect'),'PASS');if(kind==='replay')assert.equal(body.replayed,true);if(record)samples[kind].push(performance.now()-start);}
try{for(let i=-30;i<n;i++){const req=request(i);const record=i>=0;if(i%2===0){await measure('direct',url,req,record);await measure('proxy',proxy,req,record);}else{await measure('proxy',proxy,req,record);await measure('direct',url,req,record);}const before=calls;await measure('replay',proxy,req,record);assert.equal(calls,before);}const stats=Object.fromEntries(Object.entries(samples).map(([k,v])=>{const s=[...v].sort((a,b)=>a-b);const q=p=>s[Math.ceil(p*s.length)-1];return [k,{n:s.length,p50_ms:q(.5),p95_ms:q(.95),p99_ms:q(.99),mean_ms:s.reduce((a,b)=>a+b,0)/s.length}];}));console.log(JSON.stringify({node:process.version,platform:process.platform,mode:'sequential loopback HTTP, disk SQLite, mock signature, no independent verifier',stats,paired_overhead_ms:Object.fromEntries([.5,.95,.99].map(p=>['p'+Math.round(p*100),samples.proxy.map((v,i)=>v-samples.direct[i]).sort((a,b)=>a-b)[Math.ceil(n*p)-1]]))},null,2));}finally{await adapter.close();await new Promise(r=>upstream.close(r));store.close();rmSync(dir,{recursive:true,force:true});}
