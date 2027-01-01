import test from 'node:test';
import assert from 'node:assert/strict';
import { SettleGateStore } from '../src/core/store.js';
import { ExecutionEngine } from '../src/core/engine.js';
const config = { reconciliation: { max_attempts: 1, backoff_ms: 0 } };
const req = { opId: 'result', protocol: 'core' as const, payload: {} };
test('missing result is unknown; blocking is independent of effect', async () => {
 for (const blocking of [true,false]) {
  const store = new SettleGateStore(':memory:');
  try {
   const engine = new ExecutionEngine(store,{...config,result_blocking:blocking});
   const out = await engine.execute(req,{executeEffect:async()=>({observed_effect:'PASS'}),verifyResult:()=>({usable_result:'FAIL'})});
   assert.equal(out.record.usable_result,'INDETERMINATE'); assert.equal(out.record.observed_effect,'PASS'); assert.equal(out.http_status,blocking?202:200);
  } finally {store.close();}
 }
});
test('pending result cannot be replayed while verifier is running',async()=>{
 const store=new SettleGateStore(':memory:');
 try {
  const engine=new ExecutionEngine(store,config); let enter!:()=>void; let release!:()=>void;
  const entered=new Promise<void>(r=>enter=r); const gate=new Promise<void>(r=>release=r); let calls=0;
  const handlers={executeEffect:async()=>{calls++;return {observed_effect:'PASS' as const,result:{data:1}};},verifyResult:async()=>{enter();await gate;return {usable_result:'PASS' as const};}};
  const first=engine.execute(req,handlers); await entered;
  assert.equal(store.getRecord(req.opId)?.status,'IN_FLIGHT'); assert.equal((await engine.execute(req,handlers)).http_status,202);
  release(); assert.equal((await first).record.usable_result,'PASS'); assert.equal((await engine.execute(req,handlers)).http_status,200); assert.equal(calls,1);
 } finally {store.close();}
});
test('verifier exception is unknown and recovery does not execute payment again',async()=>{
 const store=new SettleGateStore(':memory:');
 try {const engine=new ExecutionEngine(store,config);let calls=0;const out=await engine.execute(req,{executeEffect:async()=>{calls++;return {observed_effect:'PASS',result:{bad:true}};},verifyResult:({result})=>{if (!(result as {good?:boolean}).good) throw Error('unavailable');return {usable_result:'PASS'};},recoverResult:async()=>({ok:true,result:{good:true}})});assert.equal(out.record.usable_result,'PASS');assert.equal(out.record.result_recovery_attempts,1);assert.equal(calls,1);assert.ok('replayed' in out&&!out.replayed); } finally {store.close();}
});
