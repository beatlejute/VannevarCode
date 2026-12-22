import assert from 'node:assert/strict';
import {CodingAdmissionManifest} from '../../../runtime/unified/core/permissions.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK = 'P05_CODING_ADMISSION';
const IDS = ['P05_CODING_ADMISSION-01', 'P05_CODING_ADMISSION-02', 'P05_CODING_ADMISSION-03', 'P05_CODING_ADMISSION-04'];
const MODULE = 'runtime/unified/core/permissions.mjs';
const SELF = 'test/unified/acceptance/p05-coding-admission.mjs';
const SOURCE_PATHS = [MODULE, 'docs/native-enforcement-exec-mcp.md', SELF];
const isolation = createIsolatedRoot('p05-coding-admission');
const base = {engineId: 'anthropic/claude', buildDigest: 'build-1', adapterDigest: 'adapter-1', configDigest: 'config-1', mode: 'manual', hookDigest: 'hook-1', mcpIdentity: 'server-1/tool-1/schema-1'};
const scopes = {
    'file.read': {admitted: true, evidenceRef: 'native-claude-read-v1', brokerConstraints: {scopeRef: 'filesystem.read', immutableArgs: true, linkPolicy: 'reject'}, limitation: 'read only declared roots'},
    'file.write': {admitted: true, evidenceRef: 'native-claude-write-v1', brokerConstraints: {scopeRef: 'filesystem.write', actions: ['create', 'replace'], immutableArgs: true}},
    'file.edit': {admitted: true, evidenceRef: 'native-claude-edit-v1', brokerConstraints: {scopeRef: 'filesystem.edit', actions: ['edit'], immutableArgs: true}},
};
const caseSpecs = [
 {id: 'P05_CODING_ADMISSION-01', expected: 'supported Read/Write/Edit scopes carry current native evidence and Broker constraints', method: 'CodingAdmissionManifest register/checkScope calls', source: {}, async run() {
   const m = new CodingAdmissionManifest();
   m.register({...base, codingScopes: scopes, exec: {status: 'unsupported', evidenceRef: 'exec-audit-1', limitation: 'native boundary not retained'}, mcp: {status: 'unknown', evidenceRef: 'mcp-audit-1', limitation: 'not measured'}});
   for (const cap of ['file.read', 'file.write', 'file.edit']) {
     const r = m.checkScope({...base, capability: cap});
     assert.equal(r.allowed, true);
     assert.equal(r.status, 'supported');
     assert.ok(r.evidenceRef.startsWith('native-claude-'));
     assert.equal(r.brokerConstraints.immutableArgs, true);
     assert.ok(r.brokerConstraints.scopeRef.startsWith('filesystem.'));
   }
   return {read: m.checkScope({...base, capability: 'file.read'}).evidenceRef, write: m.checkScope({...base, capability: 'file.write'}).evidenceRef, edit: m.checkScope({...base, capability: 'file.edit'}).evidenceRef, brokerConstraints: true};
 }},
 {id: 'P05_CODING_ADMISSION-02', expected: 'exec/MCP supported/unsupported/unknown reflected with limitations intact', method: 'CodingAdmissionManifest checkScope for exec/MCP statuses', source: {}, async run() {
   const m = new CodingAdmissionManifest();
   m.register({...base, codingScopes: scopes, exec: {status: 'unknown', evidenceRef: 'exec-audit-1', limitation: 'no universal sandbox measured'}, mcp: {status: 'unsupported', evidenceRef: 'mcp-audit-1', limitation: 'server/tool/schema predicate not retained'}});
   const exec = m.checkScope({...base, capability: 'process.execute'});
   const mcp = m.checkScope({...base, capability: 'mcp.call'});
   assert.equal(exec.allowed, false); assert.equal(exec.status, 'unknown'); assert.equal(exec.limitation, 'no universal sandbox measured');
   assert.equal(mcp.allowed, false); assert.equal(mcp.status, 'unsupported'); assert.equal(mcp.limitation, 'server/tool/schema predicate not retained');
   m.register({...base, buildDigest: 'build-2', codingScopes: scopes, exec: {status: 'supported', evidenceRef: 'exec-ok-v1', limitation: null}});
   const supported = m.checkScope({...base, buildDigest: 'build-2', capability: 'process.execute'});
   assert.equal(supported.allowed, true); assert.equal(supported.status, 'supported');
   return {exec: exec.status, execLimitation: exec.limitation, mcp: mcp.status, mcpLimitation: mcp.limitation, supportedExec: supported.status};
 }},
 {id: 'P05_CODING_ADMISSION-03', expected: 'uncovered mandatory beta capability remains blocker with assigned ADR/delta decision', method: 'CodingAdmissionManifest blockers on betaRequired entry', source: {}, async run() {
   const m = new CodingAdmissionManifest();
   m.register({...base, codingScopes: scopes, exec: {status: 'unsupported', evidenceRef: 'exec-audit-1', limitation: 'not retained'}, mcp: {status: 'unknown', evidenceRef: 'mcp-audit-1', limitation: 'not measured'}, betaRequired: true, ownerDecision: {owner: 'architect', resolution: 'VERSIONED_SCOPE_PROPOSAL_WITH_BETA_BLOCKER'}});
   const blockers = m.blockers({...base});
   assert.equal(blockers.blocked, true);
   assert.equal(blockers.blockers.length, 2);
   assert.equal(blockers.blockers.every((b) => b.requiredAction === 'VERSIONED_SCOPE_PROPOSAL_WITH_BETA_BLOCKER'), true);
   assert.equal(blockers.ownerDecision.owner, 'architect');
   const complete = new CodingAdmissionManifest();
   complete.register({...base, codingScopes: scopes, exec: {status: 'supported', evidenceRef: 'e', limitation: null}, mcp: {status: 'supported', evidenceRef: 'm', limitation: null}, betaRequired: true});
   assert.equal(complete.blockers({...base}).blocked, false);
   return {blocked: true, blockerCount: 2, decisionOwner: 'architect', requiredAction: blockers.blockers[0].requiredAction, completeBlocked: false};
 }},
 {id: 'P05_CODING_ADMISSION-04', expected: 'server/tool/schema/mode/binary change invalidates only affected combination', method: 'CodingAdmissionManifest invalidate across mcp identities/engines', source: {}, async run() {
   const m = new CodingAdmissionManifest();
   m.register({...base, codingScopes: scopes, exec: {status: 'unsupported'}, mcp: {status: 'supported', evidenceRef: 'mcp-a', limitation: null}});
   m.register({...base, mcpIdentity: 'server-2/tool-1/schema-1', codingScopes: scopes, exec: {status: 'unsupported'}, mcp: {status: 'supported', evidenceRef: 'mcp-b', limitation: null}});
   m.register({...base, engineId: 'earendil/pi', mcpIdentity: 'pi-server/tool/schema', codingScopes: scopes, exec: {status: 'unsupported'}, mcp: {status: 'supported', evidenceRef: 'mcp-pi', limitation: null}});
   const serverChange = m.invalidate({engineId: 'anthropic/claude', change: 'server', mcpIdentity: 'server-1/tool-1/schema-1'});
   assert.equal(serverChange.affected, 1);
   const invalidated = m.checkScope({...base, capability: 'mcp.call'});
   assert.equal(invalidated.allowed, false);
   assert.equal(invalidated.status, 'unsupported');
   const unaffectedMcp = m.checkScope({...base, mcpIdentity: 'server-2/tool-1/schema-1', capability: 'mcp.call'});
   assert.equal(unaffectedMcp.allowed, true);
   const sameComboRead = m.checkScope({...base, capability: 'file.read'});
   assert.equal(sameComboRead.allowed, true);
   const binaryChange = m.invalidate({engineId: 'anthropic/claude', change: 'binary'});
   assert.equal(binaryChange.affected, 2);
   assert.equal(m.checkScope({...base, capability: 'file.read'}).allowed, false);
   const piStill = m.checkScope({...base, engineId: 'earendil/pi', mcpIdentity: 'pi-server/tool/schema', capability: 'file.read'});
   assert.equal(piStill.allowed, true);
   return {serverAffected: serverChange.affected, invalidatedMcp: invalidated.status, otherIdentityMcpAllowed: true, sameComboReadAllowed: true, binaryAffected: binaryChange.affected, piIndependent: piStill.allowed, historyPreserved: binaryChange.oldFactsPreserved};
 }},
];
for (const s of caseSpecs) s.source = {id: s.id, ...sourceOf([MODULE])};
if (process.argv.includes('--verify')) { try { const r = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS}); console.log(JSON.stringify({task: r.task, conclusion: r.conclusion})); } catch (e) { console.error(e.message); process.exit(1); } } else { for (const s of caseSpecs) s.method = 'coding admission manifest API probe'; await runAcceptance({task: TASK, caseSpecs, identity: identitySources(SOURCE_PATHS), isolationFactory() { return {root: isolation.root, before: {}, cleanup() { return isolation.cleanup(); }, after() { return {}; }}; }}); }
