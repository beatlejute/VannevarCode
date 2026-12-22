import assert from 'node:assert/strict';
import {getUiTask} from '../helpers/ui-fixtures.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const UI=getUiTask('accessibility'), TASK=UI.task, IDS=UI.cases.map((_,i)=>`${TASK}-${String(i+1).padStart(2,'0')}`), MODULE='runtime/unified/core/ui-model.mjs', HELPER='test/unified/helpers/ui-fixtures.mjs', SELF='test/unified/acceptance/p08-accessibility.mjs', SOURCE_PATHS=[MODULE,HELPER,SELF], isolation=createIsolatedRoot('p08-accessibility');
const caseSpecs=UI.cases.map((c,i)=>({id:IDS[i],expected:c.expected,method:c.method,source:{id:IDS[i],...sourceOf([MODULE,HELPER])},run:c.run}));
if(process.argv.includes('--verify')){try{const r=verifyEvidence({task:TASK,ids:IDS,sources:SOURCE_PATHS});console.log(JSON.stringify({task:r.task,conclusion:r.conclusion}));}catch(e){console.error(e.message);process.exit(1);}}else{await runAcceptance({task:TASK,caseSpecs,identity:identitySources(SOURCE_PATHS),isolationFactory(){return{root:isolation.root,before:{},cleanup(){return isolation.cleanup();},after(){return{};}};}});}
