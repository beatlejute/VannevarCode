import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {PermissionBroker, executePiToolGate} from '../../../runtime/unified/core/permissions.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK = 'P05_PI_GATES';
const IDS = ['P05_PI_GATES-01', 'P05_PI_GATES-02', 'P05_PI_GATES-03', 'P05_PI_GATES-04'];
const MODULE = 'runtime/unified/core/permissions.mjs';
const SELF = 'test/unified/acceptance/p05-pi-gates.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const isolation = createIsolatedRoot('p05-pi-gates');
const planned = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 1};
const launch = {admitted: true, textOnly: false};
const caseSpecs = [
 {id: 'P05_PI_GATES-01', expected: 'hook blocks native effect until decision; deny/timeout/hook failure execute nothing', method: 'executePiToolGate deny/timeout/hook failure probes', async run() {
   const dir = path.join(isolation.root, 'deny'); mkdirSync(dir, {recursive: true}); const target = path.join(dir, 'p.txt'); const b = new PermissionBroker(); let effects = 0;
   const deny = await executePiToolGate({broker: b, launchConfig: launch, request: {requestId: 'pi-deny', tool: 'write', capability: 'file.write', plannedAttemptRef: planned, input: {path: target, content: 'X'}}, decision: 'deny', perform: () => { effects += 1; }});
   const timeout = await executePiToolGate({broker: b, launchConfig: launch, request: {requestId: 'pi-timeout', tool: 'write', capability: 'file.write', plannedAttemptRef: planned, input: {path: target, content: 'X'}}, decision: 'allow', timeout: true, perform: () => { effects += 1; }});
   const hookFail = await executePiToolGate({broker: b, launchConfig: launch, request: {requestId: 'pi-fail', tool: 'write', capability: 'file.write', plannedAttemptRef: planned, input: {path: target, content: 'X'}}, decision: 'allow', hookDecision: 'fail', perform: () => { effects += 1; }});
   assert.equal(deny.executed, false); assert.equal(timeout.executed, false); assert.equal(hookFail.executed, false); assert.equal(effects, 0); assert.equal(existsSync(target), false);
   return {deny: false, timeout: false, hookFailure: false, effects: 0, targetAbsent: true};
 }},
 {id: 'P05_PI_GATES-02', expected: 'immutable args and one-time request identity prevent edited/repeated execution', method: 'executePiToolGate mutated args and replay probes', async run() {
   const dir = path.join(isolation.root, 'mut'); mkdirSync(dir, {recursive: true}); const target = path.join(dir, 'm.txt'); const b = new PermissionBroker(); let effects = 0;
   const mutated = await executePiToolGate({broker: b, launchConfig: launch, request: {requestId: 'pi-mut', tool: 'write', capability: 'file.write', plannedAttemptRef: planned, input: {path: target, content: 'ORIG'}, mutableArgs: {path: target, content: 'EDIT'}}, decision: 'allow', perform: () => { effects += 1; }});
   assert.equal(mutated.executed, false); assert.equal(mutated.code, 'ARGS_MUTATED');
   const allowReq = {requestId: 'pi-once', tool: 'write', capability: 'file.write', plannedAttemptRef: planned, input: {path: target, content: 'ONCE'}};
   const first = await executePiToolGate({broker: b, launchConfig: launch, request: allowReq, decision: 'allow', perform: () => { effects += 1; return {ok: true}; }});
   const replay = await executePiToolGate({broker: b, launchConfig: launch, request: allowReq, decision: 'allow', perform: () => { effects += 1; return {ok: true}; }});
   assert.equal(first.executed, true); assert.equal(replay.executed, false); assert.equal(replay.code, 'REPEAT_TERMINAL'); assert.equal(effects, 1);
   return {mutated: mutated.code, firstExecuted: true, replayCode: replay.code, effects: 1};
 }},
 {id: 'P05_PI_GATES-03', expected: 'Allow yields one measured effect/result and observed process completion', method: 'executePiToolGate allow perform callback', async run() {
   const dir = path.join(isolation.root, 'allow'); mkdirSync(dir, {recursive: true}); const target = path.join(dir, 'a.txt'); const b = new PermissionBroker(); let calls = 0;
   const res = await executePiToolGate({broker: b, launchConfig: launch, request: {requestId: 'pi-allow', tool: 'write', capability: 'file.write', plannedAttemptRef: planned, input: {path: target, content: 'PI-CONTENT'}}, decision: 'allow', perform: ({input}) => { calls += 1; writeFileSync(input.path, input.content); return {ok: true, exitCode: 0, bytesWritten: Buffer.byteLength(input.content)}; }});
   assert.equal(res.executed, true); assert.equal(calls, 1); assert.equal(readFileSync(target, 'utf8'), 'PI-CONTENT'); assert.equal(res.effectCount, 1); assert.equal(res.processCompletionObserved, true); assert.equal(res.measuredResult.bytesWritten, Buffer.byteLength('PI-CONTENT'));
   return {executed: true, calls: 1, content: 'PI-CONTENT', effectCount: 1, processCompletionObserved: true};
 }},
 {id: 'P05_PI_GATES-04', expected: 'text-only config excludes tools/extensions/MCP and gate is not an OS sandbox', method: 'executePiToolGate textOnly launch config and capability fields', async run() {
   const b = new PermissionBroker();
   const res = await executePiToolGate({broker: b, launchConfig: {textOnly: true, admitted: true}, request: {requestId: 'pi-text', plannedAttemptRef: planned}, decision: 'allow'});
   assert.equal(res.executed, false); assert.equal(res.code, 'TEXT_ONLY_TOOLS_EXCLUDED'); assert.deepEqual(res.excluded, ['tools', 'extensions', 'mcp']); assert.equal(res.gateIsOsSandbox, false);
   const allowed = await executePiToolGate({broker: b, launchConfig: launch, request: {requestId: 'pi-sandbox', tool: 'write', capability: 'file.write', plannedAttemptRef: planned, input: {path: 'x'}}, decision: 'allow', perform: () => ({ok: true})});
   assert.equal(allowed.gateIsOsSandbox, false);
   return {excluded: res.excluded, textCode: res.code, gateIsOsSandbox: false, processIsolationClaimed: false};
 }},
];
for (const s of caseSpecs) s.source = {...sourceOf([MODULE]), id: s.id};
if (process.argv.includes('--verify')) { try { const r = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS}); console.log(JSON.stringify({task: r.task, conclusion: r.conclusion})); } catch (e) { console.error(e.message); process.exit(1); } } else { for (const s of caseSpecs) s.method = 'Pi tool gate API/filesystem probe'; await runAcceptance({task: TASK, caseSpecs, identity: identitySources(SOURCE_PATHS), isolationFactory() { return {root: isolation.root, before: {}, cleanup() { return isolation.cleanup(); }, after() { return {}; }}; }}); }
