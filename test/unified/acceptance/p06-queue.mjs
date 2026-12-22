import assert from 'node:assert/strict';
import {InputQueue} from '../../../runtime/unified/core/input-queue.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK='P06_QUEUE'; const IDS=['P06_QUEUE-01','P06_QUEUE-02','P06_QUEUE-03','P06_QUEUE-04']; const MODULE='runtime/unified/core/input-queue.mjs'; const SELF='test/unified/acceptance/p06-queue.mjs'; const SOURCE_PATHS=[MODULE,SELF]; const isolation=createIsolatedRoot('p06-queue');
const ref=(n)=>({journalId:'11111111-1111-4111-8111-111111111111',journalGenerationId:'22222222-2222-4222-8222-222222222222',seq:n});
const caseSpecs=[
 {id:'P06_QUEUE-01',expected:'future queued item is not delivered and unknown attempt is not auto-retried on replay',method:'InputQueue plan/replay/markUnknown calls',source:{},run(){
   const q=new InputQueue(); const a=q.acceptInput({inputId:'in-A',text:'active',eventRef:ref(1)}); const b=q.acceptInput({inputId:'in-B',text:'future',eventRef:ref(2)}); assert.equal(a.ok,true); assert.equal(b.ok,true);
   const p=q.planAttempt({inputId:'in-A',attemptId:'att-A',runtimeId:'rt-A',runId:'run-A',expectedCurrentAttemptId:null,expectedStateRevision:ref(1),eventRef:ref(3)}); assert.equal(p.ok,true); assert.equal(p.queueItemRef.seq,3); assert.equal(q.getItem('in-B').state,'queued');
   q.markUnknownAttempt({attemptId:'att-A',runtimeId:'rt-A',generation:1}); const replay=q.markUnknownAttempt({attemptId:'att-A',runtimeId:'rt-A',generation:1}); assert.equal(replay.replayDelivered,false);
   assert.equal(q.getItem('in-A').state,'delivery_unknown'); assert.equal(q.getItem('in-B').state,'queued');
   return {selected:'in-A',futureStillQueued:true,unknownReplayDelivered:false,queuedItems:q.list().filter(i=>i.state==='queued').length};
 }},
 {id:'P06_QUEUE-02',expected:'write/drain/unflushed receipt does not deliver; valid current native predicate changes item delivered',method:'InputQueue recordReceipt calls',source:{},run(){
   const q=new InputQueue(); q.acceptInput({inputId:'i',text:'t',eventRef:ref(1)}); q.planAttempt({inputId:'i',attemptId:'a',runtimeId:'r',generation:1,runId:'run',expectedCurrentAttemptId:null,expectedStateRevision:ref(1),eventRef:ref(2)});
   const write=q.recordReceipt({attemptId:'a',runtimeId:'r',generation:1,kind:'write',flushed:true,predicateValid:true}); assert.equal(write.changed,false); assert.equal(q.getItem('i').state,'in_flight');
   const drain=q.recordReceipt({attemptId:'a',runtimeId:'r',generation:1,kind:'drain',flushed:true,predicateValid:true}); assert.equal(drain.changed,false);
   const unflushed=q.recordReceipt({attemptId:'a',runtimeId:'r',generation:1,kind:'native_acceptance',flushed:false,predicateValid:true}); assert.equal(unflushed.changed,false);
   const valid=q.recordReceipt({attemptId:'a',runtimeId:'r',generation:1,kind:'native_acceptance',flushed:true,predicateValid:true,eventRef:ref(3)}); assert.equal(valid.changed,true); assert.equal(q.getItem('i').state,'delivered');
   return {writeChanged:false,drainChanged:false,unflushedChanged:false,validDelivered:true,itemState:q.getItem('i').state};
 }},
 {id:'P06_QUEUE-03',expected:'retry creates new attempt/runtime identity for one user message with separate usage',method:'InputQueue retry sequence',source:{},run(){
   const q=new InputQueue(); q.acceptInput({inputId:'i',text:'hello',eventRef:ref(1)}); q.planAttempt({inputId:'i',attemptId:'a1',runtimeId:'rt1',runId:'run1',expectedCurrentAttemptId:null,expectedStateRevision:ref(1),eventRef:ref(2)}); q.markUnknownAttempt({attemptId:'a1',runtimeId:'rt1',generation:1});
   const r=q.retry({inputId:'i',expectedCurrentAttemptId:'a1',expectedStateRevision:ref(2),newAttemptId:'a2',newRuntimeId:'rt2',eventRef:ref(3)}); assert.equal(r.ok,true); assert.equal(r.inputId,'i'); assert.equal(r.attempt.attemptId,'a2'); assert.notEqual(r.attempt.runtimeId,'rt1'); assert.equal(r.attempt.retryOfAttemptId,'a1'); assert.equal(r.oldAttemptSuperseded,true); assert.equal(r.singleCanonicalUserMessage,true); assert.notEqual(q.getAttempt('a1').observedUsage,q.getAttempt('a2').observedUsage);
   return {sameInput:'i',newAttempt:'a2',newRuntime:'rt2',retryOf:'a1',singleMessage:true,usageSeparate:true,inputState:q.getItem('i').state};
 }},
 {id:'P06_QUEUE-04',expected:'bulk decline/CAS/caps work; cancel-input before dispatch differs from delivered-abandoned',method:'InputQueue caps/bulkDecline/cancel/deliveredAbandoned calls',source:{},run(){
   const q=new InputQueue({maxEntries:2,maxBytes:10000}); q.acceptInput({inputId:'a',text:'1',eventRef:ref(1)}); q.acceptInput({inputId:'b',text:'2',eventRef:ref(2)}); const full=q.acceptInput({inputId:'c',text:'3',eventRef:ref(3)}); assert.equal(full.code,'QUEUE_FULL');
   const bulk=q.bulkDecline({targets:[{inputId:'a',expectedCurrentAttemptId:null,expectedStateRevision:ref(1)},{inputId:'b',expectedCurrentAttemptId:null,expectedStateRevision:ref(999)}],operationId:'op1',eventRef:ref(4)}); assert.deepEqual(bulk.applied,['a']); assert.equal(bulk.skipped[0].reason,'CAS_CONFLICT'); assert.equal(q.getItem('a').state,'user_declined'); assert.equal(q.getItem('b').state,'queued');
   const cancel=q.cancelInputBeforeDispatch({inputId:'b',expectedStateRevision:ref(2),eventRef:ref(5)}); assert.equal(cancel.outcome,'cancelled_input'); assert.equal(q.getItem('b').state,'user_declined');
   q.acceptInput({inputId:'d',text:'4',eventRef:ref(6)}); q.planAttempt({inputId:'d',attemptId:'ad',runtimeId:'rd',runId:'rund',expectedCurrentAttemptId:null,expectedStateRevision:ref(6),eventRef:ref(7)}); q.recordReceipt({attemptId:'ad',runtimeId:'rd',generation:1,kind:'native_acceptance',flushed:true,predicateValid:true});
   const abandoned=q.markDeliveredAbandoned({inputId:'d',attemptId:'ad'}); assert.equal(abandoned.outcome,'delivered_abandoned'); assert.equal(abandoned.retryEligible,false); assert.notEqual(abandoned.outcome,cancel.outcome);
   return {queueFull:full.code,bulkApplied:['a'],bulkSkipped:bulk.skipped[0].reason,cancelOutcome:cancel.outcome,deliveredAbandoned:abandoned.outcome,abandonedRetryEligible:false};
 }},
];
for(const s of caseSpecs) s.source={id:s.id,...sourceOf([MODULE])};
if(process.argv.includes('--verify')){try{const r=verifyEvidence({task:TASK,ids:IDS,sources:SOURCE_PATHS});console.log(JSON.stringify({task:r.task,conclusion:r.conclusion}));}catch(e){console.error(e.message);process.exit(1);}}else{for(const s of caseSpecs)s.method='InputQueue API probe';await runAcceptance({task:TASK,caseSpecs,identity:identitySources(SOURCE_PATHS),isolationFactory(){return{root:isolation.root,before:{},cleanup(){return isolation.cleanup();},after(){return{};}};}});}
