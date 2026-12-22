import assert from 'node:assert/strict';
import {getP09Task} from '../helpers/p09-fixtures.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const isolation=createIsolatedRoot('p09-continuation'), UI=getP09Task('continuation', isolation.root), TASK=UI.task, IDS=UI.cases.map((_,i)=>`${TASK}-${String(i+1).padStart(2,'0')}`), MODULE='runtime/unified/services/legacy-history/index.mjs', HELPER='test/unified/helpers/p09-fixtures.mjs', SELF='test/unified/acceptance/p09-continuation.mjs', SOURCE_PATHS=[MODULE,HELPER,SELF];
const caseSpecs=UI.cases.map((c,i)=>({id:IDS[i],expected:c.expected,method:c.method,source:{id:IDS[i],...sourceOf([MODULE,HELPER])},run:c.run}));
if(process.argv.includes('--verify')){try{const r=verifyEvidence({task:TASK,ids:IDS,sources:SOURCE_PATHS});console.log(JSON.stringify({task:r.task,conclusion:r.conclusion}));}catch(e){console.error(e.message);process.exit(1);}}else{await runAcceptance({task:TASK,caseSpecs,identity:identitySources(SOURCE_PATHS),isolationFactory(){return{root:isolation.root,before:{},cleanup(){return isolation.cleanup();},after(){return{};}};}});}
