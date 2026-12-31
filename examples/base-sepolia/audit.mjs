// Read-only audit; no wallet or signing key required.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, parseAbiItem } from 'viem';
import { baseSepolia } from 'viem/chains';
import { computePayloadHash } from "../../dist/src/core/store.js";
const dir=process.argv[2]; if(!dir) throw Error('Usage: node examples/base-sepolia/audit.mjs data/live-<id>');
const report=JSON.parse(readFileSync(join(dir,'report.json'),'utf8'));
const db=new DatabaseSync(join(dir,'state.db'),{readOnly:true});
const client=createPublicClient({chain:baseSepolia,transport:http(process.env.SETTLEGATE_RPC_URL||'https://sepolia.base.org')});
const token='0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const transfer=parseAbiItem('event Transfer(address indexed from,address indexed to,uint256 value)');
const used=parseAbiItem('event AuthorizationUsed(address indexed authorizer,bytes32 indexed nonce)');
const eq=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
const stringify=x=>JSON.stringify(x,(_,v)=>typeof v==='bigint'?v.toString():v,2);
try {
 assert.equal(await client.getChainId(),84532); assert.equal(report.reports.length,2);
 const results=[];
 for(const op of report.reports){
  const row=db.prepare('SELECT * FROM evidence_bindings WHERE op_id=?').get(op.id); assert.ok(row,'Missing persisted binding');
  const b=JSON.parse(row.binding_json); const rec=db.prepare('SELECT * FROM execution_records WHERE op_id=?').get(op.id);
  assert.equal(b.opId,op.id); assert.equal(b.chainId,84532); assert.ok(eq(b.asset,token)); assert.ok(eq(b.to,report.recipient)); assert.equal(BigInt(b.expectedAmountRaw),10000n); assert.equal(row.payload_hash,rec.payload_hash); assert.equal(rec.effect_attempts,1); assert.equal(rec.observed_effect,'PASS'); assert.ok(eq(JSON.parse(rec.receipt_json).tx_hash,op.hash));
  const reservation=db.prepare('SELECT * FROM authorization_reservations WHERE op_id=?').all(op.id); assert.equal(reservation.length,1); assert.equal(reservation[0].authorization_key,computePayloadHash(['eip3009',84532,b.asset.toLowerCase(),b.from.toLowerCase(),b.authorizationNonce.toLowerCase()]));
  const receipt=await client.getTransactionReceipt({hash:op.hash}); assert.equal(receipt.status,'success'); assert.equal(receipt.blockNumber,BigInt(op.recovered.record.receipt_json?JSON.parse(op.recovered.record.receipt_json).blockNumber:op.recovered.body.receipt.blockNumber));
  const [auth, transfers]=await Promise.all([client.getLogs({address:token,event:used,args:{authorizer:b.from,nonce:b.authorizationNonce},fromBlock:receipt.blockNumber,toBlock:receipt.blockNumber,strict:true}),client.getLogs({address:token,event:transfer,args:{from:b.from,to:b.to},fromBlock:receipt.blockNumber,toBlock:receipt.blockNumber,strict:true})]);
  const a=auth.filter(x=>eq(x.transactionHash,op.hash)); const t=transfers.filter(x=>eq(x.transactionHash,op.hash)); assert.equal(a.length,1); assert.equal(t.length,1); assert.equal(t[0].args.value,BigInt(b.expectedAmountRaw));
  results.push({opId:op.id,hash:op.hash,block:receipt.blockNumber,authorizer:b.from,recipient:b.to,nonce:b.authorizationNonce,amountRaw:t[0].args.value});
 }
 assert.notEqual(results[0].nonce.toLowerCase(),results[1].nonce.toLowerCase()); assert.notEqual(results[0].hash.toLowerCase(),results[1].hash.toLowerCase());
 const first=results.reduce((a,b)=>a.block<b.block?a:b).block; const last=results.reduce((a,b)=>a.block>b.block?a:b).block;
 const fromBlock=first>10n?first-10n:0n; const latest=await client.getBlockNumber(); const toBlock=last+10n<latest?last+10n:latest;
 const incoming=await client.getLogs({address:token,event:transfer,args:{to:report.recipient},fromBlock,toBlock,strict:true});
 assert.equal(incoming.length,2,'Unexpected incoming USDC transfers in audit window'); assert.deepEqual(incoming.map(x=>x.transactionHash.toLowerCase()).sort(),results.map(x=>x.hash.toLowerCase()).sort()); assert.equal(incoming.reduce((s,x)=>s+x.args.value,0n),20000n);
 const output={status:'PASS',chainId:84532,token,results,transferAudit:{fromBlock,toBlock,count:incoming.length,totalRaw:20000n},limitations:'Bounded recipient transfer history, not lifetime history or L1 finality; result usability not independently audited.'};
 writeFileSync(join(dir,'audit.json'),stringify(output)); console.log(stringify(output));
} finally {db.close();}
