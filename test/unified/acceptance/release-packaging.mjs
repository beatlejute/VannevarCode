import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {buildVsix, shippedFiles} from '../../../scripts/build-vsix.mjs';
import {REPO_ROOT, createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK='RELEASE_PACKAGING', IDS=['RELEASE_PACKAGING-01','RELEASE_PACKAGING-02','RELEASE_PACKAGING-03','RELEASE_PACKAGING-04'], BUILD='scripts/build-vsix.mjs', INVENTORY='release-evidence/v2.1.347-unified/inventory.json', SELF='test/unified/acceptance/release-packaging.mjs', SOURCE_PATHS=[BUILD,INVENTORY,SELF], shaLIST=[BUILD,INVENTORY,SELF], sha=(b)=>createHash('sha256').update(b).digest('hex'), isolation=createIsolatedRoot('release-packaging');
const cases=[
 {id:IDS[0],expected:'VSIX contains the chat runtime without the separate verification panel',method:'inventory asset and native dependency inventory check',source:{id:IDS[0],...sourceOf(shaLIST)},run(){
   const inv=JSON.parse(readFileSync(path.join(REPO_ROOT,INVENTORY),'utf8'));
   assert.equal(existsSync(path.join(REPO_ROOT,inv.artifact.path)),true);
   const names=inv.assets.map(a=>a.name);
   for(const required of ['runtime/host.js','runtime/webview.js','runtime/proxy/pi-server.mjs','runtime/proxy/pi-guard.mjs','runtime/pi-cli.cjs']) assert.ok(names.includes(required),required);
   assert.ok(!names.some(n=>n.startsWith('runtime/unified/') || n.includes('koffi')));
   return {artifact:inv.artifact,uiAssets:['runtime/webview.js'],nativeNode:null};
 }},
 {id:IDS[1],expected:'VSIX excludes test fixtures, discovery and raw credentials/absolute checkout paths',method:'shippedFiles names and bytes scan',source:{id:IDS[1],...sourceOf(shaLIST)},run(){
   const inv=JSON.parse(readFileSync(path.join(REPO_ROOT,INVENTORY),'utf8'));
   const files=shippedFiles(REPO_ROOT);
   const names=files.map(f=>f.name);
   assert.ok(!names.some(n=>n.startsWith('test/')||n.includes('third-engine')||n.includes('test-build-registration')));
   assert.equal(inv.productionExclusions.testFixtureIncluded,false);
   const patterns=[JSON.stringify(REPO_ROOT).slice(1,-1), REPO_ROOT.split(path.sep).join('/'), 'sk-ant-', 'ghp_'];
   let textChecked=0;
   for(const f of files){if(!/\.(mjs|cjs|js|json|md|html|css|svg|txt)$/.test(f.name))continue;const text=f.data.toString('utf8');textChecked++;for(const p of patterns) assert.ok(!text.includes(p),`${f.name} contains forbidden pattern ${p}`);}
   return {filesScanned:textChecked,testFixtureIncluded:false,absoluteCheckoutPath:false,rawCredentialPatterns:0};
 }},
 {id:IDS[2],expected:'artifact digest agrees with inventory and production source revision',method:'artifact bytes/SHA-256 and shipped worktree digest recomputation',source:{id:IDS[2],...sourceOf(shaLIST)},run(){
   const inv=JSON.parse(readFileSync(path.join(REPO_ROOT,INVENTORY),'utf8'));
   const bytes=readFileSync(path.join(REPO_ROOT,inv.artifact.path));
   assert.equal(bytes.length,inv.artifact.bytes);
   assert.equal(sha(bytes),inv.artifact.sha256);
   const files=shippedFiles(REPO_ROOT).map(f=>({name:f.name,bytes:f.data.length,sha256:sha(f.data)})).sort((a,b)=>a.name.localeCompare(b.name));
   const worktreeDigest=sha(Buffer.from(files.map(f=>`${f.name}:${f.bytes}:${f.sha256}`).join('\n')));
   assert.equal(worktreeDigest,inv.sourceRevision.worktreeDigest);
   assert.equal(inv.sourceRevision.testBuildFixtureIncluded,false);
   return {bytes:bytes.length,sha256:inv.artifact.sha256,worktreeDigest,fileCount:files.length};
 }},
 {id:IDS[3],expected:'release build is reproducible from the recorded input tree',method:'deterministic buildVsix(shippedFiles) digest comparison with candidate artifact',source:{id:IDS[3],...sourceOf(shaLIST)},run(){
   const inv=JSON.parse(readFileSync(path.join(REPO_ROOT,INVENTORY),'utf8'));
   const pkg=JSON.parse(readFileSync(path.join(REPO_ROOT,'package.json'),'utf8'));
   const rebuilt=buildVsix(pkg,shippedFiles(REPO_ROOT));
   const candidate=readFileSync(path.join(REPO_ROOT,inv.artifact.path));
   assert.equal(rebuilt.length,candidate.length);
   assert.equal(sha(rebuilt),inv.artifact.sha256);
   assert.ok(rebuilt.equals(candidate));
   return {rebuiltBytes:rebuilt.length,sha256:sha(rebuilt),reproducible:true};
 }},
];
if(process.argv.includes('--verify')){try{const r=verifyEvidence({task:TASK,ids:IDS,sources:SOURCE_PATHS});console.log(JSON.stringify({task:r.task,conclusion:r.conclusion}));}catch(e){console.error(e.message);process.exit(1);}}else{await runAcceptance({task:TASK,caseSpecs:cases,identity:identitySources(SOURCE_PATHS),isolationFactory(){return{root:isolation.root,before:{},cleanup(){return isolation.cleanup();},after(){return{};}};}});}
