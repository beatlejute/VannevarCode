import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {openSessionStore} from '../../../runtime/unified/core/store.mjs';
import {SwitchTransaction} from '../../../runtime/unified/core/switch-transaction.mjs';
import {InputQueue} from '../../../runtime/unified/core/input-queue.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK='P06_SWITCH'; const IDS=['P06_SWITCH-01','P06_SWITCH-02','P06_SWITCH-03','P06_SWITCH-04']; const MODULE='runtime/unified/core/switch-transaction.mjs'; const STORE='runtime/unified/core/store.mjs'; const QUEUE='runtime/unified/core/input-queue.mjs'; const SELF='test/unified/acceptance/p06-switch.mjs'; const SOURCE_PATHS=[MODULE,STORE,QUEUE,SELF]; const isolation=createIsolatedRoot('p06-switch');
const ref=(n)=>({journalId:'11111111-1111-4111-8111-111111111111',journalGenerationId:'22222222-2222-4222-8222-222222222222',seq:n});
const caseSpecs=[
 {id:'P06_SWITCH-01',expected:'Claude→Pi→Claude keeps logical session/tab and complete canonical history',method:'SwitchTransaction with real Store across three segments',async run(){
   const root=path.join(isolation.root,'s-01'); mkdirSync(root,{recursive:true}); const o=await openSessionStore({root,workspaceScopeId:'scope',logicalSessionId:'sess',writable:true}); assert.equal(o.ok,true); const t=new SwitchTransaction({store:o.store,logicalSessionId:'sess',logicalTabId:'tab-1',selection:{engineId:'anthropic/claude',providerProfileId:'p1',modelId:'m1'}});
   await t.commitSelection(); await t.activate({runtimeId:'rt-claude-1',generation:1}); await o.store.append([{type:'message',purpose:'user',visibility:'conversation',correlationId:'c1',contentPolicy:'original',payload:{text:'turn-1'}}]);
   await t.commitSelection({selection:{engineId:'earendil/pi',providerProfileId:'p1',modelId:'m1'}}); await t.activate({runtimeId:'rt-pi-1',generation:2}); await o.store.append([{type:'message',purpose:'user',visibility:'conversation',correlationId:'c2',contentPolicy:'original',payload:{text:'turn-2'}}]);
   await t.commitSelection({selection:{engineId:'anthropic/claude',providerProfileId:'p1',modelId:'m1'}}); await t.activate({runtimeId:'rt-claude-2',generation:3}); await o.store.append([{type:'message',purpose:'user',visibility:'conversation',correlationId:'c3',contentPolicy:'original',payload:{text:'turn-3'}}]);
   const events=o.store.allEvents().filter(e=>e.event.type==='message').map(e=>e.event.payload.text); assert.deepEqual(events,['turn-1','turn-2','turn-3']); assert.equal(t.selection.engineId,'anthropic/claude'); assert.equal(t.state,'activated'); await o.store.close();
   return {messageHistory:events,finalEngine:t.selection.engineId,logicalSessionId:'sess',logicalTabId:'tab-1',state:t.state};
 }},
 {id:'P06_SWITCH-02',expected:'no tool-capable target before commit; failure before/after commit has distinct recovery paths',method:'SwitchTransaction hooks failing before commit and after commit before activation',async run(){
   let rejectBefore=true; const t=new SwitchTransaction({selection:{engineId:'anthropic/claude',providerProfileId:'p1',modelId:'m1'},hooks:{beforeCommit(){if(rejectBefore){const e=new Error('precommit');e.code='PRECOMMIT_FAIL';throw e;}}}});
   assert.equal(t.toolCapableTargetActive(),false);
   const failed=await t.commitSelection({selection:{engineId:'earendil/pi',providerProfileId:'p1',modelId:'m1'}}); assert.equal(failed.ok,false); assert.equal(failed.state,'failed_before_commit'); assert.equal(failed.selection.engineId,'anthropic/claude'); assert.equal(failed.recoveryPath,'selection_uncommitted_target_inactive'); assert.equal(t.toolCapableTargetActive(),false);
   rejectBefore=false; let rejectAfter=true; const t2=new SwitchTransaction({selection:{engineId:'anthropic/claude',providerProfileId:'p1',modelId:'m1'},hooks:{afterCommitBeforeActivation(){if(rejectAfter){const e=new Error('postcommit');e.code='POSTCOMMIT_FAIL';throw e;}}}});
   await t2.commitSelection({selection:{engineId:'earendil/pi',providerProfileId:'p1',modelId:'m1'}}); assert.equal(t2.state,'committed'); assert.equal(t2.toolCapableTargetActive(),false);
   const activateFail=await t2.activate({runtimeId:'rt1',toolCapable:true}); assert.equal(activateFail.ok,false); assert.equal(activateFail.state,'committed_activation_pending'); assert.equal(activateFail.recoveryPath,'committed_selection_retry_activation'); assert.equal(t2.selection.engineId,'earendil/pi'); assert.equal(t2.toolCapableTargetActive(),false);
   rejectAfter=false; const retried=await t2.retryActivation({runtimeId:'rt1',toolCapable:true}); assert.equal(retried.ok,true); assert.equal(retried.state,'activated'); assert.equal(t2.toolCapableTargetActive(),true);
   return {beforeCommitRecovery:failed.recoveryPath,afterCommitRecovery:activateFail.recoveryPath,distinct:true,targetBeforeCommit:false,retriedState:retried.state};
 }},
 {id:'P06_SWITCH-03',expected:'new runtime rejects old receipt and unknown source effect is not automatically repeated',method:'SwitchTransaction bindReceipt/registerToolIntent/unknownSourceEffects calls',async run(){
   const t=new SwitchTransaction({selection:{engineId:'anthropic/claude',providerProfileId:'p1',modelId:'m1'}}); await t.commitSelection(); await t.activate({runtimeId:'rt-1',generation:1});
   const oldReceipt=t.bindReceipt({attemptId:'att-old',runtimeId:'rt-1',generation:1,receiptRef:ref(1)}); assert.equal(oldReceipt.accepted,true);
   await t.commitSelection({selection:{engineId:'earendil/pi',providerProfileId:'p1',modelId:'m1'}}); await t.activate({runtimeId:'rt-2',generation:2});
   const stale=t.bindReceipt({attemptId:'att-old',runtimeId:'rt-1',generation:1,receiptRef:ref(1)}); assert.equal(stale.ok,false); assert.equal(stale.code,'STALE_RECEIPT'); assert.equal(stale.accepted,false);
   t.registerToolIntent({operationId:'op-unknown',runtimeId:'rt-2',generation:2}); const unknown=t.unknownSourceEffects(); assert.equal(unknown.length,1); assert.equal(unknown[0].autoRetry,false);
   return {oldReceiptAcceptedOnNewRuntime:false,staleCode:stale.code,unknownEffects:unknown.length,autoRetry:false};
 }},
 {id:'P06_SWITCH-04',expected:'Reload restores committed selection, queue and pending without silent fallback',method:'real Store reload plus InputQueue snapshot/restore',async run(){
   const root=path.join(isolation.root,'s-04'); mkdirSync(root,{recursive:true}); const o=await openSessionStore({root,workspaceScopeId:'scope',logicalSessionId:'sess',writable:true}); const t=new SwitchTransaction({store:o.store,logicalSessionId:'sess',logicalTabId:'tab-r',selection:{engineId:'anthropic/claude',providerProfileId:'p1',modelId:'m1'}});
   await t.commitSelection({selection:{engineId:'earendil/pi',providerProfileId:'p-i',modelId:'m-i'}}); await t.activate({runtimeId:'rt-pi',generation:1});
   const q=new InputQueue(); q.acceptInput({inputId:'queued-1',text:'queued text',eventRef:ref(1)}); q.acceptInput({inputId:'queued-2',text:'queued second',eventRef:ref(2)}); const queuedItems=q.list(); const pending=[{requestId:'perm-1',state:'pending',plannedAttemptRef:ref(3)}];
   await o.store.close(); const ro=await openSessionStore({root,workspaceScopeId:'scope',logicalSessionId:'sess',writable:false}); assert.equal(ro.ok,true);
   const reloaded=await SwitchTransaction.reload({store:ro.store,logicalSessionId:'sess',logicalTabId:'tab-r',queuedItems,pending});
   assert.equal(reloaded.ok,true); assert.equal(reloaded.selection.engineId,'earendil/pi'); assert.equal(reloaded.selection.providerProfileId,'p-i'); assert.equal(reloaded.state,'activated'); assert.equal(reloaded.queueItems,2); assert.equal(reloaded.pendingCount,1); assert.equal(reloaded.silentFallbackEngine,false); assert.equal(reloaded.restoredQueue[0].inputId,'queued-1'); assert.equal(reloaded.restoredPending[0].requestId,'perm-1');
   return {selectionEngine:reloaded.selection.engineId,state:reloaded.state,queueItems:reloaded.queueItems,pending:reloaded.pendingCount,silentFallbackEngine:false,logicalTabId:reloaded.logicalTabId};
 }},
];
for(const s of caseSpecs){s.source={id:s.id,...sourceOf([MODULE,STORE,QUEUE])};s.method='SwitchTransaction/Store API probe';}
if(process.argv.includes('--verify')){try{const r=verifyEvidence({task:TASK,ids:IDS,sources:SOURCE_PATHS});console.log(JSON.stringify({task:r.task,conclusion:r.conclusion}));}catch(e){console.error(e.message);process.exit(1);}}else{await runAcceptance({task:TASK,caseSpecs,identity:identitySources(SOURCE_PATHS),isolationFactory(){return{root:isolation.root,before:{},cleanup(){return isolation.cleanup();},after(){return{};}};}});}
