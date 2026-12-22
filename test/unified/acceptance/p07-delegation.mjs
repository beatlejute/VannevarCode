import assert from 'node:assert/strict';
import {EngineRegistry} from '../../../runtime/unified/core/registry.mjs';
import {DelegationAdmission} from '../../../runtime/unified/core/delegation.mjs';
import {makeFixtureAdapter} from '../helpers/registry-fixture.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK='P07_DELEGATION'; const IDS=['P07_DELEGATION-01','P07_DELEGATION-02','P07_DELEGATION-03','P07_DELEGATION-04']; const MODULE='runtime/unified/core/delegation.mjs'; const REG='runtime/unified/core/registry.mjs'; const FIX='test/unified/helpers/registry-fixture.mjs'; const SELF='test/unified/acceptance/p07-delegation.mjs'; const SOURCE_PATHS=[MODULE,REG,FIX,SELF]; const isolation=createIsolatedRoot('p07-delegation');
const parent={agentId:'root-1',depth:0,engineId:'test/alpha',providerProfileId:'p1',modelId:'m1'};
function setup(){const r=new EngineRegistry();r.registerAdapter(makeFixtureAdapter({engineId:'test/alpha'}));r.registerAdapter(makeFixtureAdapter({engineId:'test/beta'}));return new DelegationAdmission({registry:r});}
const caseSpecs=[
 {id:'P07_DELEGATION-01',expected:'cross-engine and same-engine child selections use shared Registry without engine-name branch',method:'DelegationAdmission admit with alpha/beta Registry fixtures',source:{},run(){
   const d=setup(); const cross=d.admit({parent,payload:{engineId:'test/beta',providerProfileId:'p2',modelId:'m2',tool:'run_agent'},availableProfiles:['p2'],models:{'test/beta':['m2']}}); assert.equal(cross.ok,true); assert.equal(cross.child.selection.engineId,'test/beta'); assert.equal(cross.child.resolvedRole,'child');
   const same=d.admit({parent,payload:{engineId:'test/alpha',providerProfileId:'p1',modelId:'m1',tool:'delegate'},availableProfiles:['p1'],models:{'test/alpha':['m1']}}); assert.equal(same.ok,true); assert.equal(same.child.selection.engineId,'test/alpha'); assert.equal(cross.child.registryBranchesByEngineName,false);
   return {crossEngine:'test/beta',sameEngine:'test/alpha',sharedRegistry:true,engineNameBranches:false};
 }},
 {id:'P07_DELEGATION-02',expected:'forged parent/depth/agent/scope rejected; repeated invocation launches no second child',method:'DelegationAdmission negative and idempotency calls',source:{},run(){
   const d=setup(); const base={engineId:'test/alpha',providerProfileId:'p1',modelId:'m1',tool:'run_agent'};
   assert.equal(d.admit({parent,payload:{...base,parentAgentId:'evil'}}).code,'FORGED_PARENT');
   assert.equal(d.admit({parent,payload:{...base,depth:5}}).code,'FORGED_DEPTH');
   assert.equal(d.admit({parent,payload:{...base,agentId:'evil'}}).code,'FORGED_AGENT');
   assert.equal(d.admit({parent,payload:{...base,scope:'all'}}).code,'FORGED_SCOPE');
   const first=d.admit({parent,payload:base,invocationId:'inv-1'}); const second=d.admit({parent,payload:base,invocationId:'inv-1'});
   assert.equal(first.ok,true); assert.equal(second.ok,true); assert.equal(second.duplicate,true); assert.equal(second.launchedSecondChild,false); assert.equal(second.existing.agentId,first.child.agentId);
   return {forgedParent:'FORGED_PARENT',forgedDepth:'FORGED_DEPTH',forgedAgent:'FORGED_AGENT',forgedScope:'FORGED_SCOPE',duplicate:true,secondChildLaunched:false};
 }},
 {id:'P07_DELEGATION-03',expected:'PERM-TEXT-01/delegate admits exactly one controlled parent tool and empty external child scope',method:'DelegationAdmission tool/scope calls',source:{},run(){
   const d=setup(); const ok=d.admit({parent,payload:{engineId:'test/alpha',providerProfileId:'p1',modelId:'m1',tool:'delegate'}}); assert.equal(ok.ok,true); assert.equal(ok.child.controlledParentTool,'delegate'); assert.deepEqual(ok.child.externalToolScope,[]); assert.equal(ok.childExternalScopeEmpty,true);
   const other=d.admit({parent,payload:{engineId:'test/alpha',providerProfileId:'p1',modelId:'m1',tool:'Bash'}}); assert.equal(other.code,'PARENT_TOOL_NOT_ALLOWED');
   return {controlledTool:'delegate',childExternalScopeEmpty:true,otherToolRejected:'PARENT_TOOL_NOT_ALLOWED'};
 }},
 {id:'P07_DELEGATION-04',expected:'child receives task/attachments by default; parent history only with explicit projection policy',method:'DelegationAdmission task/attachment/history policy calls',source:{},run(){
   const d=setup(); const base={engineId:'test/alpha',providerProfileId:'p1',modelId:'m1',tool:'run_agent'}; const defaultAdmit=d.admit({parent,payload:{...base,task:'do task',attachments:['att-1']}}); assert.equal(defaultAdmit.ok,true); assert.equal(defaultAdmit.child.task,'do task'); assert.deepEqual(defaultAdmit.child.attachments,['att-1']); assert.equal(defaultAdmit.child.parentHistoryIncluded,false);
   const explicit=d.admit({parent,payload:{...base,parentHistoryPolicy:'explicit'}}); assert.equal(explicit.child.parentHistoryIncluded,true); const viaProjection=d.admit({parent,payload:{...base,projectionPolicy:'explicit'}}); assert.equal(viaProjection.child.parentHistoryIncluded,true); const none=d.admit({parent,payload:{...base,parentHistoryPolicy:'none'}}); assert.equal(none.child.parentHistoryIncluded,false);
   return {defaultTask:true,defaultAttachments:1,defaultHistory:false,explicitHistory:true,projectionExplicit:true,noneHistory:false};
 }},
];
for(const s of caseSpecs){s.source={id:s.id,...sourceOf([MODULE,REG,FIX])};s.method='DelegationAdmission API probe';}
if(process.argv.includes('--verify')){try{const r=verifyEvidence({task:TASK,ids:IDS,sources:SOURCE_PATHS});console.log(JSON.stringify({task:r.task,conclusion:r.conclusion}));}catch(e){console.error(e.message);process.exit(1);}}else{await runAcceptance({task:TASK,caseSpecs,identity:identitySources(SOURCE_PATHS),isolationFactory(){return{root:isolation.root,before:{},cleanup(){return isolation.cleanup();},after(){return{};}};}});}
