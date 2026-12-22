import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {openSessionStore} from '../../../runtime/unified/core/store.mjs';
import {
    acceptClaudeAttemptDurably,
    classifyClaudeFailure,
    correlateRuntimeControl,
    createClaudeIdentity,
    evaluateClaudeAcceptance,
    inheritsAdmission,
    resolveNativeLoadPolicy,
} from '../../../runtime/unified/adapters/claude-service.mjs';
import {defaultCliCandidates, runNativeFixtureCase} from '../../../runtime/unified/adapters/native-http-harness.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'P04_CLAUDE';
const IDS = ['P04_CLAUDE-01', 'P04_CLAUDE-02', 'P04_CLAUDE-03', 'P04_CLAUDE-04'];
const SERVICE = 'runtime/unified/adapters/claude-service.mjs';
const ADAPTER = 'runtime/unified/adapters/claude.mjs';
const HARNESS = 'runtime/unified/adapters/native-http-harness.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const SELF = 'test/unified/acceptance/p04-claude.mjs';
const SOURCE_PATHS = [SERVICE, ADAPTER, HARNESS, STORE, SELF];
const isolation = createIsolatedRoot('p04-claude');
const claudeCli = defaultCliCandidates('claude')[0];
const nativeRun1 = await runNativeFixtureCase({engine: 'claude', fixture: 'text', claudeCliPath: claudeCli, timeoutMs: 6000});
const nativeRun2 = await runNativeFixtureCase({engine: 'claude', fixture: 'sse', claudeCliPath: claudeCli, timeoutMs: 6000});

const caseSpecs = [
    {
        id: 'P04_CLAUDE-01',
        expected: 'nonfatal stderr allows subsequent successful run; fatal/parse/stdin failures are typed',
        method: 'real local fixture runs plus failure classifier calls',
        source: {id: 'P04_CLAUDE-01', ...sourceOf([SERVICE, ADAPTER, HARNESS])},
        run() {
            const stderrFrame = nativeRun1.errorFrames.find((e) => e.kind === 'stderr');
            assert.ok(stderrFrame);
            assert.equal(stderrFrame.fatal, false);
            assert.equal(nativeRun1.events.some((e) => e.type === 'run_finished' && e.payload?.ok === true), true);
            assert.equal(nativeRun2.events.some((e) => e.type === 'run_finished' && e.payload?.ok === true), true);
            const classified = {
                stderr: classifyClaudeFailure('stderr', {message: 'noise'}),
                parse: classifyClaudeFailure('parse'),
                stdin: classifyClaudeFailure('stdin'),
                spawn: classifyClaudeFailure('spawn'),
            };
            assert.equal(classified.stderr.fatal, false);
            assert.equal(classified.stderr.retryableRun, true);
            assert.equal(classified.parse.fatal, true);
            assert.equal(classified.parse.code, 'FRAME_PARSE_FAILED');
            assert.equal(classified.stdin.fatal, true);
            assert.equal(classified.stdin.code, 'STDIN_WRITE_FAILED');
            assert.equal(classified.spawn.code, 'SPAWN_FAILED');
            return {stderrFatal: false, run1Ok: true, run2Ok: true, parseCode: classified.parse.code, stdinCode: classified.stdin.code, spawnCode: classified.spawn.code};
        },
    },
    {
        id: 'P04_CLAUDE-02',
        expected: 'only matching native acceptance produces durable delivered; write/drain/init/foreign attempt do not',
        method: 'evaluateClaudeAcceptance and acceptClaudeAttemptDurably on real Store',
        source: {id: 'P04_CLAUDE-02', ...sourceOf([SERVICE, STORE])},
        async run() {
            const root = path.join(isolation.root, 'store-02');
            mkdirSync(root, {recursive: true});
            const opened = await openSessionStore({root, workspaceScopeId: 'scope', logicalSessionId: 'session', writable: true});
            assert.equal(opened.ok, true);
            const store = opened.store;
            const attempt = {attemptId: 'attempt-1', runtimeId: 'runtime-1', generation: 2, nativeSessionRef: 'native-session-1'};
            const nonAccepting = [
                {type: 'init', attemptId: 'attempt-1', runtimeId: 'runtime-1', ok: true},
                {type: 'write', attemptId: 'attempt-1', runtimeId: 'runtime-1', ok: true},
                {type: 'drain', attemptId: 'attempt-1', runtimeId: 'runtime-1', ok: true},
                {type: 'run_finished', payload: {attemptId: 'attempt-other', runtimeId: 'runtime-1', generation: 2, ok: true}},
            ];
            const rejected = evaluateClaudeAcceptance({attempt, frames: nonAccepting});
            assert.equal(rejected.accepted, false);
            assert.equal(rejected.delivered, false);
            assert.ok(rejected.foreignFrames >= 1);
            const accepted = await acceptClaudeAttemptDurably({
                store,
                attempt,
                frames: [...nonAccepting, {type: 'run_finished', payload: {attemptId: 'attempt-1', runtimeId: 'runtime-1', generation: 2, sessionId: 'native-session-1', ok: true}}],
            });
            assert.equal(accepted.accepted, true);
            assert.equal(accepted.delivered, true);
            assert.equal(accepted.durableRecorded, true);
            const receipts = store.allEvents().filter((e) => e.event.type === 'delivery_receipt');
            assert.equal(receipts.length, 1);
            assert.equal(receipts[0].event.payload.attemptId, 'attempt-1');
            assert.equal(receipts[0].event.payload.delivered, true);
            await store.close();
            return {nonAcceptingDelivered: false, foreignFrames: rejected.foreignFrames, durableReceipts: receipts.length, acceptedPredicate: accepted.predicateId};
        },
    },
    {
        id: 'P04_CLAUDE-03',
        expected: 'native session/config identity and cancel/exit correlate with runtime; build/config drift does not inherit admission',
        method: 'identity/inheritsAdmission/correlateRuntimeControl calls',
        source: {id: 'P04_CLAUDE-03', ...sourceOf([SERVICE])},
        run() {
            const recorded = createClaudeIdentity({runtimeId: 'rt-1', engineVersion: '2.1.288', binaryDigest: 'bin-a', configDigest: 'cfg-a', nativeSessionRef: 'ns-1', launchPolicyDigest: 'lp-a'});
            const same = createClaudeIdentity({runtimeId: 'rt-1', engineVersion: '2.1.288', binaryDigest: 'bin-a', configDigest: 'cfg-a', nativeSessionRef: 'ns-1', launchPolicyDigest: 'lp-a'});
            const drifted = createClaudeIdentity({runtimeId: 'rt-1', engineVersion: '2.1.288', binaryDigest: 'bin-b', configDigest: 'cfg-b', nativeSessionRef: 'ns-1', launchPolicyDigest: 'lp-a'});
            assert.equal(inheritsAdmission(recorded, same).inherits, true);
            const driftResult = inheritsAdmission(recorded, drifted);
            assert.equal(driftResult.inherits, false);
            assert.deepEqual(driftResult.drift.sort(), ['binaryDigest', 'configDigest']);
            const correlated = correlateRuntimeControl({
                runtimeId: 'rt-1',
                generation: 1,
                frames: [
                    {type: 'cancel_requested', runtimeId: 'rt-1', generation: 1},
                    {type: 'run_finished', runtimeId: 'rt-1', generation: 1},
                    {type: 'cancel_requested', runtimeId: 'rt-other', generation: 1},
                ],
            });
            assert.equal(correlated.cancelCorrelated, true);
            assert.equal(correlated.exitCorrelated, true);
            assert.equal(correlated.foreignCancelFrames, 1);
            const foreignCancel = correlateRuntimeControl({runtimeId: 'rt-1', generation: 2, frames: [{type: 'cancel_requested', runtimeId: 'rt-1', generation: 1}]});
            assert.equal(foreignCancel.cancelCorrelated, false);
            return {sameInherits: true, driftRejected: true, driftFields: driftResult.drift, cancelCorrelated: true, exitCorrelated: true, foreignCancelCorrelated: false};
        },
    },
    {
        id: 'P04_CLAUDE-04',
        expected: 'NativeLoadRef accepts only verified separate/combined forms; passive attach never allows tools',
        method: 'resolveNativeLoadPolicy matrix',
        source: {id: 'P04_CLAUDE-04', ...sourceOf([SERVICE])},
        run() {
            const separate = resolveNativeLoadPolicy({form: 'separate', verifiedLaunchPolicy: true, nativeLoadRef: 'ref-1'});
            const combined = resolveNativeLoadPolicy({form: 'combined', verifiedLaunchPolicy: true, nativeLoadRef: 'ref-1'});
            const passive = resolveNativeLoadPolicy({form: 'separate', verifiedLaunchPolicy: true, passiveAttach: true, toolCapable: true, nativeLoadRef: 'ref-1'});
            const unverified = resolveNativeLoadPolicy({form: 'separate', verifiedLaunchPolicy: false});
            const unsafeCombined = resolveNativeLoadPolicy({form: 'combined', verifiedLaunchPolicy: true, toolCapable: true});
            const badForm = resolveNativeLoadPolicy({form: 'passive_guess', verifiedLaunchPolicy: true});
            assert.equal(separate.ok, true);
            assert.equal(separate.toolsAllowed, false);
            assert.equal(combined.ok, true);
            assert.equal(combined.runCreated, true);
            assert.equal(passive.ok, true);
            assert.equal(passive.toolsAllowed, false);
            assert.equal(passive.toolExecutionBlocked, true);
            assert.equal(passive.runCreated, false);
            assert.equal(unverified.ok, false);
            assert.equal(unverified.code, 'VERIFIED_LAUNCH_POLICY_REQUIRED');
            assert.equal(unsafeCombined.ok, false);
            assert.equal(unsafeCombined.code, 'COMBINED_LOAD_TOOLS_UNSAFE');
            assert.equal(badForm.ok, false);
            return {separateAccepted: true, separateToolsAllowed: false, combinedRunCreated: true, passiveToolsAllowed: false, unverifiedCode: unverified.code, unsafeCombinedCode: unsafeCombined.code, badFormCode: badForm.code};
        },
    },
];
if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`p04-claude --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    await runAcceptance({
        task: TASK,
        caseSpecs,
        identity: identitySources(SOURCE_PATHS),
        isolationFactory() {
            return {
                root: isolation.root,
                before: {platform: process.platform, arch: process.arch},
                cleanup() {
                    return isolation.cleanup();
                },
                after() {
                    return {};
                },
            };
        },
    });
}
