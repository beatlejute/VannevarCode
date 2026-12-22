import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {writeFileSync} from 'node:fs';
import {PermissionBroker, executeClaudeToolGate} from '../../../runtime/unified/core/permissions.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK = 'P05_CLAUDE_GATES';
const IDS = ['P05_CLAUDE_GATES-01', 'P05_CLAUDE_GATES-02', 'P05_CLAUDE_GATES-03', 'P05_CLAUDE_GATES-04'];
const MODULE = 'runtime/unified/core/permissions.mjs';
const SELF = 'test/unified/acceptance/p05-claude-gates.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const isolation = createIsolatedRoot('p05-claude-gates');
const source = (id) => ({id, ...sourceOf([MODULE])});
const planned = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 1};
const launch = {admitted: true, effectiveAgentToolScope: ['file.write'], textOnly: false};
const caseSpecs = [
 {id: 'P05_CLAUDE_GATES-01', expected: 'native callback precedes scoped Write/Edit effect; Deny leaves scratch target absent', method: 'executeClaudeToolGate with real filesystem callback and deny decision', async run() {
   const dir = path.join(isolation.root, 'deny'); mkdirSync(dir, {recursive: true}); const target = path.join(dir, 'probe.txt'); const b = new PermissionBroker(); let callbackCalls = 0;
   const res = await executeClaudeToolGate({broker: b, launchConfig: launch, request: {requestId: 'r-deny', tool: 'Write', capability: 'file.write', plannedAttemptRef: planned, input: {file_path: target, content: 'DENY-CONTENT'}}, decision: 'deny', targetPath: target, nativeCallback: ({input}) => { callbackCalls += 1; writeFileSync(input.file_path, input.content); return {ok: true}; }});
   assert.equal(res.executed, false); assert.equal(res.toolResult, 'REFUSED_OR_FAILED'); assert.equal(callbackCalls, 0); assert.equal(existsSync(target), false);
   return {executed: false, callbackCalls: 0, targetExists: false, toolResult: res.toolResult};
 }},
 {id: 'P05_CLAUDE_GATES-02', expected: 'Allow executes exactly immutable request once and links measured result/exit', method: 'executeClaudeToolGate allow callback on scratch file', async run() {
   const dir = path.join(isolation.root, 'allow'); mkdirSync(dir, {recursive: true}); const target = path.join(dir, 'probe.txt'); const b = new PermissionBroker(); let callbackCalls = 0;
   const res = await executeClaudeToolGate({broker: b, launchConfig: launch, request: {requestId: 'r-allow', tool: 'Write', capability: 'file.write', plannedAttemptRef: planned, input: {file_path: target, content: 'ALLOW-CONTENT'}}, decision: 'allow', targetPath: target, nativeCallback: ({input}) => { callbackCalls += 1; writeFileSync(input.file_path, input.content); return {ok: true, exitCode: 0, bytesWritten: Buffer.byteLength(input.content)}; }});
   assert.equal(res.executed, true); assert.equal(callbackCalls, 1); assert.equal(readFileSync(target, 'utf8'), 'ALLOW-CONTENT'); assert.equal(res.permitConsumed, true); assert.equal(res.processExit, 0); assert.equal(res.measuredResult.bytesWritten, Buffer.byteLength('ALLOW-CONTENT'));
   return {executed: true, callbackCalls: 1, content: 'ALLOW-CONTENT', exit: res.processExit, permitConsumed: true};
 }},
 {id: 'P05_CLAUDE_GATES-03', expected: 'foreign tool, mutated path/content and unsupported launch/config get no scope', method: 'executeClaudeToolGate negative cases', async run() {
   const dir = path.join(isolation.root, 'neg'); mkdirSync(dir, {recursive: true}); const target = path.join(dir, 'probe.txt'); const b = new PermissionBroker();
   const mutated = await executeClaudeToolGate({broker: b, launchConfig: launch, request: {requestId: 'r-mut', tool: 'Write', capability: 'file.write', plannedAttemptRef: planned, input: {file_path: target, content: 'ORIGINAL'}}, decision: 'allow', targetPath: target, mutableArgs: {file_path: target, content: 'CHANGED'}, nativeCallback: ({input}) => { writeFileSync(input.file_path, input.content); return {ok: true}; }});
   assert.equal(mutated.executed, false); assert.equal(mutated.code, 'ARGS_MUTATED'); assert.equal(existsSync(target), false);
   const foreign = await executeClaudeToolGate({broker: b, launchConfig: launch, scopeAllows: false, request: {requestId: 'r-foreign', tool: 'Bash', capability: 'process.execute', plannedAttemptRef: planned, input: {command: 'echo x'}}, decision: 'allow', targetPath: target});
   assert.equal(foreign.code, 'TOOL_NOT_ADMITTED');
   const unsupported = await executeClaudeToolGate({broker: b, launchConfig: {admitted: false}, request: {plannedAttemptRef: planned}, decision: 'allow'});
   assert.equal(unsupported.code, 'UNSUPPORTED_LAUNCH');
   return {mutated: mutated.code, targetAbsent: true, foreign: foreign.code, unsupported: unsupported.code};
 }},
 {id: 'P05_CLAUDE_GATES-04', expected: 'text-only root has zero effective agent tool scope', method: 'executeClaudeToolGate textOnly/empty scope launch config', async run() {
   const b = new PermissionBroker();
   const text = await executeClaudeToolGate({broker: b, launchConfig: {textOnly: true, admitted: true, effectiveAgentToolScope: []}, request: {requestId: 'r-text', plannedAttemptRef: planned}, decision: 'allow'});
   assert.equal(text.executed, false); assert.equal(text.code, 'TOOL_SCOPE_EMPTY'); assert.deepEqual(text.effectiveAgentToolScope, []);
   const empty = await executeClaudeToolGate({broker: b, launchConfig: {textOnly: false, admitted: true, effectiveAgentToolScope: []}, request: {requestId: 'r-empty', plannedAttemptRef: planned}, decision: 'allow'});
   assert.equal(empty.code, 'TOOL_SCOPE_EMPTY');
   return {textOnlyCode: text.code, effectiveScope: [], hiddenUiButtonsNotProof: true};
 }},
];
for (const s of caseSpecs) s.source = {...sourceOf([MODULE]), id: s.id};
if (process.argv.includes('--verify')) { try { const r = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS}); console.log(JSON.stringify({task: r.task, conclusion: r.conclusion})); } catch (e) { console.error(e.message); process.exit(1); } } else { for (const s of caseSpecs) s.method = 'Claude tool gate API/filesystem probe'; await runAcceptance({task: TASK, caseSpecs, identity: identitySources(SOURCE_PATHS), isolationFactory() { return {root: isolation.root, before: {}, cleanup() { return isolation.cleanup(); }, after() { return {}; }}; }}); }
