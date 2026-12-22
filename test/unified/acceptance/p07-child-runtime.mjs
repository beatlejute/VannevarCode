import assert from 'node:assert/strict';
import {ChildSupervisor} from '../../../runtime/unified/core/delegation.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK='P07_CHILD_RUNTIME'; const IDS=['P07_CHILD_RUNTIME-01','P07_CHILD_RUNTIME-02','P07_CHILD_RUNTIME-03','P07_CHILD_RUNTIME-04']; const MODULE='runtime/unified/core/delegation.mjs'; const SELF='test/unified/acceptance/p07-child-runtime.mjs'; const SOURCE_PATHS=[MODULE,SELF]; const isolation=createIsolatedRoot('p07-child-runtime');
const caseSpecs=[
 {id:'P07_CHILD_RUNTIME-01',expected:'Stop selected child leaves sibling and root running',method:'ChildSupervisor stopChild calls',source:{},run(){
   const s=new ChildSupervisor(); s.setRoot({agentId:'root',runtimeId:'rt-root'}); s.spawnChild({agentId:'c1',parentAgentId:'root',pid:111}); s.spawnChild({agentId:'c2',parentAgentId:'root',pid:222});
   const stopped=s.stopChild('c1'); assert.equal(stopped.ok,true); assert.equal(stopped.state,'stopped'); assert.equal(stopped.siblingsRunning,1); assert.equal(stopped.rootRunning,true); assert.equal(s.getChild('c2').state,'running'); assert.equal(s.getChild('c1').state,'stopped');
   return {stopped:'c1',siblingsRunning:1,rootRunning:true,siblingState:'running'};
 }},
 {id:'P07_CHILD_RUNTIME-02',expected:'Parent switch keeps allowed child alive under Supervisor',method:'ChildSupervisor onParentSwitch calls',source:{},run(){
   const s=new ChildSupervisor(); s.setRoot({agentId:'root',runtimeId:'rt1'}); s.spawnChild({agentId:'c1',parentAgentId:'root'}); s.spawnChild({agentId:'c2',parentAgentId:'root'}); const sw=s.onParentSwitch({newRuntimeId:'rt2'}); assert.equal(sw.childrenContinue,true); assert.deepEqual(sw.runningChildren.sort(),['c1','c2']); assert.equal(sw.supervisorOwned,true); assert.equal(s.getChild('c1').state,'running'); assert.equal(s.getChild('c2').supervisorOwned,true);
   return {childrenContinue:true,runningChildren:sw.runningChildren,supervisorOwned:true};
 }},
 {id:'P07_CHILD_RUNTIME-03',expected:'EH crash is observed cleanup or UNKNOWN; Reload does not declare old PIDs live',method:'ChildSupervisor onEHCrash/reloadTree calls',source:{},run(){
   const s=new ChildSupervisor(); s.setRoot({agentId:'root',runtimeId:'rt',pid:10}); s.spawnChild({agentId:'c1',parentAgentId:'root',pid:20}); const unknown=s.onEHCrash({observedCleanup:false}); assert.equal(unknown.cleanupUnknown,true); assert.equal(s.getChild('c1').state,'cleanup_unknown'); const tree=s.reloadTree(); assert.equal(tree.children[0].processAlive,false); assert.equal(tree.children[0].previousPidDeclaredAlive,false); assert.equal(tree.inventedLiveProcesses,false); assert.equal(tree.root.processAlive,false);
   const s2=new ChildSupervisor(); s2.setRoot({agentId:'root',runtimeId:'rt'}); s2.spawnChild({agentId:'c2',parentAgentId:'root',pid:30}); const clean=s2.onEHCrash({observedCleanup:true}); assert.equal(clean.cleanupUnknown,false); assert.equal(s2.getChild('c2').state,'terminated'); assert.equal(s2.getChild('c2').cleanupUnknown,false);
   return {unknownState:'cleanup_unknown',reloadProcessAlive:false,observedCleanupState:'terminated',inventedLiveProcesses:false};
 }},
 {id:'P07_CHILD_RUNTIME-04',expected:'Pending child permission keeps request identity and constraints across parent switch',method:'ChildSupervisor recordPendingPermission/onParentSwitch calls',source:{},run(){
   const s=new ChildSupervisor(); s.setRoot({agentId:'root'}); s.spawnChild({agentId:'c1',parentAgentId:'root'}); const permission={requestId:'req-1',plannedAttemptRef:{journalId:'j',journalGenerationId:'g',seq:5},constraints:{path:'scratch/a',capability:'file.write'}}; const rec=s.recordPendingPermission('c1',permission); assert.equal(rec.ok,true); s.onParentSwitch({newRuntimeId:'rt-new'}); const pending=s.getChild('c1').pendingPermission; assert.equal(pending.requestId,'req-1'); assert.deepEqual(pending.constraints,permission.constraints); assert.deepEqual(pending.plannedAttemptRef,permission.plannedAttemptRef); assert.equal(pending.agentId,'c1');
   return {requestId:pending.requestId,constraintsIntact:true,agentId:'c1',preservedDuringSwitch:true};
 }},
];
for(const s of caseSpecs){s.source={id:s.id,...sourceOf([MODULE])};s.method='ChildSupervisor API probe';}
if(process.argv.includes('--verify')){try{const r=verifyEvidence({task:TASK,ids:IDS,sources:SOURCE_PATHS});console.log(JSON.stringify({task:r.task,conclusion:r.conclusion}));}catch(e){console.error(e.message);process.exit(1);}}else{await runAcceptance({task:TASK,caseSpecs,identity:identitySources(SOURCE_PATHS),isolationFactory(){return{root:isolation.root,before:{},cleanup(){return isolation.cleanup();},after(){return{};}};}});}
