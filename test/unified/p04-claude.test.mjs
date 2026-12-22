import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {openSessionStore} from '../../runtime/unified/core/store.mjs';
import {
    acceptClaudeAttemptDurably,
    classifyClaudeFailure,
    correlateRuntimeControl,
    createClaudeIdentity,
    evaluateClaudeAcceptance,
    inheritsAdmission,
    resolveNativeLoadPolicy,
} from '../../runtime/unified/adapters/claude-service.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'P04_CLAUDE_AUTO';
const SERVICE = 'runtime/unified/adapters/claude-service.mjs';
const ADAPTER = 'runtime/unified/adapters/claude.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const SELF = 'test/unified/p04-claude.test.mjs';
const SOURCE_PATHS = [SERVICE, ADAPTER, STORE, SELF];
const source = () => sourceOf([SERVICE, ADAPTER, STORE, SELF]);
const isolation = createIsolatedRoot('p04-claude-auto');
const cases = [];

test('P04_CLAUDE_AUTO-01 nonfatal stderr vs typed fatal/parse/stdin failures', async () => {
    await recordCase(cases, {
        id: 'P04_CLAUDE_AUTO-01',
        expected: 'stderr diagnostic is nonfatal/retryable; parse/stdin/spawn are typed fatal failures',
        method: 'classifyClaudeFailure calls for diagnostic and fatal kinds',
        source: source(),
        run() {
            const stderr = classifyClaudeFailure('stderr', {message: 'unrecognized_model noise'});
            const parse = classifyClaudeFailure('parse');
            const stdin = classifyClaudeFailure('stdin');
            const spawn = classifyClaudeFailure('spawn');
            assert.equal(stderr.fatal, false);
            assert.equal(stderr.retryableRun, true);
            assert.equal(parse.fatal, true);
            assert.equal(parse.code, 'FRAME_PARSE_FAILED');
            assert.equal(stdin.code, 'STDIN_WRITE_FAILED');
            assert.equal(spawn.code, 'SPAWN_FAILED');
            return {stderrFatal: false, parse: parse.code, stdin: stdin.code, spawn: spawn.code};
        },
    });
});

windowsTest('P04_CLAUDE_AUTO-02 only current-attempt native acceptance persists durable delivered', async () => {
    await recordCase(cases, {
        id: 'P04_CLAUDE_AUTO-02',
        expected: 'write/drain/init/foreign attempt frames do not accept or persist; matching run_finished does',
        method: 'evaluateClaudeAcceptance/acceptClaudeAttemptDurably on real Store',
        source: source(),
        async run() {
            const root = path.join(isolation.root, `s-${Date.now()}-${Math.random()}`);
            mkdirSync(root, {recursive: true});
            const opened = await openSessionStore({root, workspaceScopeId: 'scope', logicalSessionId: 'session', writable: true});
            assert.equal(opened.ok, true);
            const attempt = {attemptId: 'a1', runtimeId: 'r1', generation: 1};
            const nonAccepting = [{type: 'init', attemptId: 'a1', runtimeId: 'r1', ok: true}, {type: 'write', attemptId: 'a1', runtimeId: 'r1'}, {type: 'drain', attemptId: 'a1', runtimeId: 'r1'}, {type: 'run_finished', payload: {attemptId: 'other', runtimeId: 'r1', ok: true}}];
            const rejected = evaluateClaudeAcceptance({attempt, frames: nonAccepting});
            assert.equal(rejected.accepted, false);
            const accepted = await acceptClaudeAttemptDurably({store: opened.store, attempt, frames: [...nonAccepting, {type: 'run_finished', payload: {attemptId: 'a1', runtimeId: 'r1', generation: 1, ok: true}}]});
            assert.equal(accepted.durableRecorded, true);
            assert.equal(opened.store.allEvents().filter((e) => e.event.type === 'delivery_receipt').length, 1);
            await opened.store.close();
            return {nonAcceptingAccepted: false, durableReceipts: 1, predicate: accepted.predicateId};
        },
    });
});

test('P04_CLAUDE_AUTO-03 identity/control correlation and build/config drift', async () => {
    await recordCase(cases, {
        id: 'P04_CLAUDE_AUTO-03',
        expected: 'matching identity inherits; binary/config drift does not; cancel/exit match runtime and generation',
        method: 'createClaudeIdentity/inheritsAdmission/correlateRuntimeControl calls',
        source: source(),
        run() {
            const recorded = createClaudeIdentity({runtimeId: 'rt', engineVersion: '2.1.288', binaryDigest: 'a', configDigest: 'a', launchPolicyDigest: 'l'});
            const same = createClaudeIdentity({runtimeId: 'rt', engineVersion: '2.1.288', binaryDigest: 'a', configDigest: 'a', launchPolicyDigest: 'l'});
            const drifted = createClaudeIdentity({runtimeId: 'rt', engineVersion: '2.1.288', binaryDigest: 'b', configDigest: 'b', launchPolicyDigest: 'l'});
            assert.equal(inheritsAdmission(recorded, same).inherits, true);
            const drift = inheritsAdmission(recorded, drifted);
            assert.equal(drift.inherits, false);
            assert.deepEqual(drift.drift.sort(), ['binaryDigest', 'configDigest']);
            const corr = correlateRuntimeControl({runtimeId: 'rt', generation: 1, frames: [{type: 'cancel_requested', runtimeId: 'rt', generation: 1}, {type: 'run_finished', runtimeId: 'rt', generation: 1}]});
            assert.equal(corr.cancelCorrelated, true);
            assert.equal(corr.exitCorrelated, true);
            const foreign = correlateRuntimeControl({runtimeId: 'rt', generation: 2, frames: [{type: 'cancel_requested', runtimeId: 'rt', generation: 1}]});
            assert.equal(foreign.cancelCorrelated, false);
            return {drift: drift.drift, cancelCorrelated: true, foreignCancel: false};
        },
    });
});

test('P04_CLAUDE_AUTO-04 NativeLoadRef separate/combined policy and passive attach tool block', async () => {
    await recordCase(cases, {
        id: 'P04_CLAUDE_AUTO-04',
        expected: 'passive attach never allows tools; unverified policy and unsafe combined tools rejected',
        method: 'resolveNativeLoadPolicy matrix calls',
        source: source(),
        run() {
            const separate = resolveNativeLoadPolicy({form: 'separate', verifiedLaunchPolicy: true});
            const combined = resolveNativeLoadPolicy({form: 'combined', verifiedLaunchPolicy: true});
            const passive = resolveNativeLoadPolicy({form: 'separate', verifiedLaunchPolicy: true, passiveAttach: true, toolCapable: true});
            const unverified = resolveNativeLoadPolicy({form: 'separate', verifiedLaunchPolicy: false});
            const unsafe = resolveNativeLoadPolicy({form: 'combined', verifiedLaunchPolicy: true, toolCapable: true});
            assert.equal(separate.ok, true);
            assert.equal(separate.toolsAllowed, false);
            assert.equal(combined.ok, true);
            assert.equal(passive.toolsAllowed, false);
            assert.equal(passive.toolExecutionBlocked, true);
            assert.equal(unverified.code, 'VERIFIED_LAUNCH_POLICY_REQUIRED');
            assert.equal(unsafe.code, 'COMBINED_LOAD_TOOLS_UNSAFE');
            return {separateTools: false, combinedRun: true, passiveTools: false, unverified: unverified.code, unsafe: unsafe.code};
        },
    });
});

after(() => {
    let cleanup = true;
    try {
        cleanup = isolation.cleanup();
    } catch {
        cleanup = false;
    }
    if (process.platform !== 'win32') return;
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
