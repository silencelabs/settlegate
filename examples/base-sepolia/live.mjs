import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fork } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createPublicClient, createWalletClient, http, parseAbi, parseSignature, keccak256, encodeAbiParameters, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { SettleGateStore } from '../../dist/src/core/store.js';
import { ExecutionEngine } from '../../dist/src/core/engine.js';
import { X402ProxyAdapter } from '../../dist/src/adapters/x402.js';
import { verifyEvmSettlement } from '../../dist/src/verifiers/evm-tx.js';
import { createSchemaVerifier } from '../../dist/src/verifiers/schema-verifier.js';
const token = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const rpc = process.env.SETTLEGATE_RPC_URL || 'https://sepolia.base.org';
const client = createPublicClient({chain:baseSepolia, transport:http(rpc)});
const abi = parseAbi(['function name() view returns (string)','function version() view returns (string)','function decimals() view returns (uint8)','function DOMAIN_SEPARATOR() view returns (bytes32)','function balanceOf(address) view returns (uint256)','function authorizationState(address,bytes32) view returns (bool)','function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)']);
const types = {TransferWithAuthorization:[{name:'from',type:'address'},{name:'to',type:'address'},{name:'value',type:'uint256'},{name:'validAfter',type:'uint256'},{name:'validBefore',type:'uint256'},{name:'nonce',type:'bytes32'}]};
const verifier = {client,expectedChainId:84532,requiredConfirmations:2,lookbackBlocks:200n,tokenDecimals:6};
const read = (functionName,args=[]) => client.readContract({address:token,abi,functionName,args});
const timed = async (metrics,name,fn) => {const start=performance.now(); try{return await fn();}finally{(metrics[name]??=[]).push(performance.now()-start);}};
async function worker({db,request,upstream,phase}) {
  const metrics={}; const store=new SettleGateStore(db);
  const adapter=new X402ProxyAdapter({store,engine:new ExecutionEngine(store,{reconciliation:{max_attempts:1,backoff_ms:0}}),policy:{max_payment_per_call_usd:0.01,rolling_60m_spend_cap_usd:0.02,quote_max_age_seconds:120,require_signature_binding:true,signature_mode:'eip3009'},upstreamUrl:upstream,evmVerifier:verifier,handlersBuilder:({opId})=>({
    executeEffect:async()=>timed(metrics,'upstream_ms',async()=>{const r=await fetch(upstream+'/pay',{method:'POST',body:JSON.stringify({opId})}); if(!r.ok)throw Error('upstream failed'); return r.json();}),
    verifyEffect:async ctx=>timed(metrics,'verification_ms',async()=>{if(phase==='lost')return {observed_effect:'INDETERMINATE',mutation_occurred:null,reason_code:'TEST_VERIFIER_UNAVAILABLE'}; const binding=adapter.getBinding(opId); assert.ok(binding); return verifyEvmSettlement(binding,ctx.receipt?.tx_hash,verifier);}),
    verifyResult:createSchemaVerifier({requiredKeys:['payload']}),
    recoverResult:async()=>timed(metrics,'result_recovery_ms',async()=>{const r=await fetch(upstream+'/result/'+opId);return r.ok?{ok:true,result:await r.json()}:{ok:false};})
  })});
  try {const port=await adapter.listen(0); const response=await timed(metrics,'http_total_ms',()=>fetch(`http://127.0.0.1:${port}/paid`,{method:'POST',headers:{'content-type':'application/json','x-idempotency-key':request.opId},body:JSON.stringify(request.body)})); const body=await response.json(); return {status:response.status,body,record:store.getRecord(request.opId),metrics};}finally{await adapter.close();store.close();}
}
function runWorker(input){return new Promise((resolve,reject)=>{const env={...process.env};delete env.SETTLEGATE_TEST_PRIVATE_KEY;const child=fork(new URL(import.meta.url),['worker'],{env,execArgv:[],stdio:['ignore','inherit','inherit','ipc']});let result;child.on('message',m=>{result=m;});child.on('error',reject);child.on('exit',code=>code===0&&result?.ok?resolve(result.value):reject(Error(result?.error||`worker exit ${code}`)));child.send(input);});}
async function main(){
  assert.equal(process.env.SETTLEGATE_LIVE_E2E,'1','Explicit opt-in required');
  const account=privateKeyToAccount(process.env.SETTLEGATE_TEST_PRIVATE_KEY);const wallet=createWalletClient({account,chain:baseSepolia,transport:http(rpc)});
  assert.equal(await client.getChainId(),84532);assert.equal(await wallet.getChainId(),84532);
  const [name,version,decimals,separator,balance,eth]=await Promise.all([read('name'),read('version'),read('decimals'),read('DOMAIN_SEPARATOR'),read('balanceOf',[account.address]),client.getBalance({address:account.address})]);
  assert.equal(Number(decimals),6);assert.ok(balance>=20000n);assert.ok(eth>0n);
  const domain={name,version,chainId:84532,verifyingContract:token};
  const computed=keccak256(encodeAbiParameters([{type:'bytes32'},{type:'bytes32'},{type:'bytes32'},{type:'uint256'},{type:'address'}],[keccak256(toHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),keccak256(toHex(name)),keccak256(toHex(version)),84532n,token]));assert.equal(computed.toLowerCase(),separator.toLowerCase());
  console.log('Contract preflight passed:',{name,version,decimals,chain:84532});
  const recipient=privateKeyToAccount('0x'+randomBytes(32).toString('hex')).address; // disposable test-only recipient
  const runId=randomBytes(8).toString('hex');const dir=join('data','live-'+runId);mkdirSync(dir,{recursive:true});const db=join(dir,'state.db');const metrics={};const operations=new Map();let calls=0;
  const server=createServer(async(req,res)=>{try{if(req.method==='GET'){const op=operations.get(req.url.split('/').at(-1));if(!op?.result){res.writeHead(404).end();return;}res.end(JSON.stringify(op.result));return;}let raw='';for await(const chunk of req)raw+=chunk;const op=operations.get(JSON.parse(raw).opId);assert.ok(op);calls++;assert.equal(op.calls++,0,'Duplicate execution attempted');const p=op.payment;const sig=parseSignature(p.signature);const args=[p.from,p.to,BigInt(p.value),BigInt(p.validAfter),BigInt(p.validBefore),p.nonce,Number(sig.v??BigInt(sig.yParity+27)),sig.r,sig.s];await client.simulateContract({account,address:token,abi,functionName:'transferWithAuthorization',args});const hash=await timed(metrics,'submission_ms',()=>wallet.writeContract({address:token,abi,functionName:'transferWithAuthorization',args}));console.log('Submitted:',hash);const receipt=await timed(metrics,'confirmation_ms',()=>client.waitForTransactionReceipt({hash,confirmations:2,timeout:120000}));assert.equal(receipt.status,'success');op.hash=hash;op.result={payload:'test market snapshot',opId:op.id};if(op.lost){res.destroy();return;}res.end(JSON.stringify({observed_effect:'PASS',receipt:{tx_hash:hash},result:op.result}));}catch(e){console.error('Upstream error:',e.shortMessage||e.message);res.writeHead(500).end();}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const upstream=`http://127.0.0.1:${server.address().port}`;
  try{const reports=[];const recipientBefore=await read('balanceOf',[recipient]);for(const lost of [false,true]){const id=runId+(lost?'-lost':'-normal');const now=Date.now();const nonce='0x'+randomBytes(32).toString('hex');const message={from:account.address,to:recipient,value:10000n,validAfter:BigInt(Math.floor(now/1000)-60),validBefore:BigInt(Math.floor(now/1000)+600),nonce};assert.equal(await read('authorizationState',[account.address,nonce]),false);const signature=await account.signTypedData({domain,types,primaryType:'TransferWithAuthorization',message});const payment={...message,value:'10000',validAfter:Number(message.validAfter),validBefore:Number(message.validBefore),signature};const op={id,payment,lost,calls:0};operations.set(id,op);const request={opId:id,body:{accepts:[{scheme:'exact',network:'eip155:84532',maxAmountUsd:0.01,payTo:recipient,asset:token,quoteIssuedAtMs:now,eip712Domain:domain}],payment,body:{symbol:'ETH-USD'}}};const first=await runWorker({db,request,upstream,phase:lost?'lost':'normal'});assert.equal(first.record.effect_attempts,1);assert.equal(first.record.observed_effect,lost?'INDETERMINATE':'PASS');const recovered=await runWorker({db,request,upstream,phase:'recover'});assert.equal(recovered.record.observed_effect,'PASS');assert.equal(recovered.record.mutation_occurred,true);assert.equal(recovered.record.observed_spend_usd,0.01);assert.equal(recovered.record.usable_result,'PASS');assert.equal(recovered.record.effect_attempts,1);assert.equal(op.calls,1);assert.equal(await read('authorizationState',[account.address,nonce]),true);if(lost)assert.equal(JSON.parse(recovered.record.receipt_json).source,'nonce_correlated');const replay=await runWorker({db,request,upstream,phase:'replay'});assert.equal(replay.record.observed_effect,'PASS');assert.equal(op.calls,1);reports.push({id,hash:op.hash,first,recovered,replay});}assert.equal(calls,2);assert.equal(await read('balanceOf',[recipient])-recipientBefore,20000n);writeFileSync(join(dir,'report.json'),JSON.stringify({reports,metrics,calls,recipient},null,2));console.log('PASS: two payments, recovered lost response after process restart, no duplicate payment. Report:',dir);}finally{await new Promise(r=>server.close(r));}
}
if(process.argv[2]==='worker'){process.once('message',async input=>{try{process.send({ok:true,value:await worker(input)},()=>process.disconnect());}catch(e){process.send({ok:false,error:e.message},()=>process.disconnect());process.exitCode=1;}});}else{main().catch(e=>{console.error(e.shortMessage||e.message);process.exitCode=1;});}
