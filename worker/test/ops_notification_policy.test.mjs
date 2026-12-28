import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { opsNotificationDecision } from '../src/lib/ops_notification_policy.mjs';
import { claimEmergencyDelivery } from '../src/lib/emergency_outbox.mjs';
import { sendOpsAlert } from '../src/alerts.mjs';
const now = new Date('2026-09-16T12:00:00Z');
const emergency = { confirmed:true, impact:'service-unavailable', human_action_required:true, automatic_remedy:'exhausted', action:'Restore the production service', verified_at:now.toISOString(), evidence_url:'https://example.com/incident' };
const input = { guard:'production-emergency', stage:'outage', fingerprint:'incident-123', findings:['Production service is unavailable'], emergency, now };
function kv(){const data=new Map();return {get:async k=>data.get(k)||null,put:async(k,v)=>data.set(k,v)};}
const emergencyMigration=readFileSync(new URL('../migrations/0033_ops_emergency_outbox.sql',import.meta.url),'utf8');
function d1(){
 const sqlite=new DatabaseSync(':memory:');sqlite.exec(emergencyMigration);let queryCount=0;
 return {sqlite,getQueryCount:()=>queryCount,DB:{prepare(sql){queryCount+=1;const statement=sqlite.prepare(sql);return {bind(...params){return {
  run(){const result=statement.run(...params);return {meta:{changes:Number(result.changes||0)}}},
  first(){return statement.get(...params)||null},
  all(){return {results:statement.all(...params)}},
 }}}}}};
}
test('severity, age, and repair exhaustion alone cannot turn routine noise into emergency mail',()=>{
 for(const guard of ['served-artifact-freshness','ops-repair-judgment','digest-dead-mans-switch']) assert.equal(opsNotificationDecision({...input,guard,severity:'critical'},now).email,false);
 for(const patch of [{confirmed:false},{human_action_required:false},{automatic_remedy:'pending'},{action:''},{impact:'stale-data'},{verified_at:'2026-09-15T12:00:00Z'},{verified_at:'2026-09-16T12:01:00Z'},{evidence_url:'javascript:alert(1)'},{evidence_url:'https://example.com/?token=secret'}]) assert.equal(opsNotificationDecision({...input,emergency:{...emergency,...patch}},now).email,false);
 assert.equal(opsNotificationDecision(input,now).email,true);
});
test('direct sender cannot bypass the emergency policy',async()=>{
 const previous=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw new Error('unexpected send')};
 try{assert.equal((await sendOpsAlert({RESEND_API_KEY:'test'},{guard:'ops-repair-judgment'})).reason,'desk-only');assert.equal(calls,0)}finally{globalThis.fetch=previous}
});
test('uncertain retry cutoff preserves a safety margin for new and existing rows',async()=>{
 const first='2026-09-16T12:00:00.000Z';const providerExpiry='2026-09-17T12:00:00.000Z';const cutoff='2026-09-17T11:45:00.000Z';
 const payload={subject:'Emergency',text:'Restore service',evidence:{impact:'service-unavailable',action:'Restore service',evidence_url:'https://example.com/incident',verified_at:first}};
 const created=d1();const fresh=await claimEmergencyDelivery(created.DB,{signature:'new-window',payload,now:new Date(first)});
 assert.equal(fresh.owned,true);assert.equal(fresh.row.retry_until,cutoff);
 const migrated=d1();const expiredMigration=await claimEmergencyDelivery(migrated.DB,{signature:'migrated-at-cutoff',payload,now:new Date(cutoff),attemptedAt:first,retryUntil:providerExpiry});
 assert.equal(expiredMigration.owned,false);assert.equal(expiredMigration.row.state,'indeterminate');assert.equal(expiredMigration.row.retry_until,cutoff);
 for(const [label,stamp,owned] of [['before','2026-09-17T11:44:59.999Z',true],['at',cutoff,false],['after','2026-09-17T11:45:00.001Z',false]]){
  const current=d1();current.sqlite.prepare(`INSERT INTO ops_emergency_deliveries
   (signature,payload_json,state,first_attempted_at,last_attempted_at,retry_until,attempt_count,error_reason)
   VALUES (?,?,\'indeterminate\',?,?,?,?,?)`).run(`existing-${label}`,JSON.stringify(payload),first,first,providerExpiry,1,'delivery-indeterminate');
  const claim=await claimEmergencyDelivery(current.DB,{signature:`existing-${label}`,payload,now:new Date(stamp)});
  assert.equal(claim.owned,owned,label);assert.equal(claim.row.retry_until,cutoff,label);
  assert.equal(Number(claim.row.attempt_count),owned?2:1,label);
 }
});
test('emergency provider requests time out as indeterminate',async()=>{
 const previous=globalThis.fetch;let calls=0;
 globalThis.fetch=async(_url,{signal})=>{calls+=1;return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))};
 try{
  const result=await sendOpsAlert({RESEND_API_KEY:'test',ALERT_STATE:kv(),OPS_EMERGENCY_SEND_TIMEOUT_MS:5},{...input,signature:'incident-timeout'});
  assert.equal(calls,1);assert.equal(result.accepted,false);assert.equal(result.reason,'delivery-indeterminate');assert.match(result.error,/timed out/i);
 }finally{globalThis.fetch=previous}
});
