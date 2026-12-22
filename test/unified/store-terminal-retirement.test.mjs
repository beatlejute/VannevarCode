import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {validateTerminalProof} from '../../runtime/unified/contracts/index.mjs';
import {
    RetirementError,
    buildRetirementEnvelope,
    collectReachableTerminalProofs,
    evaluateRetirementProof,
    executeTerminalRetirement,
    reAdmitRetirement,
} from '../../runtime/unified/core/retirement.mjs';
import {exportCanonicalBundle, importCanonicalBundle} from '../../runtime/unified/core/bundle.mjs';
import {openSessionStore} from '../../runtime/unified/core/store.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_terminal_retirement_AUTO';
const RETIRE = 'runtime/unified/core/retirement.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const BUNDLE = 'runtime/unified/core/bundle.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const SELF = 'test/unified/store-terminal-retirement.test.mjs';
const SOURCE_PATHS = [RETIRE, CONTRACTS, BUNDLE, STORE, SELF];
const source = () => sourceOf([RETIRE, CONTRACTS, BUNDLE, STORE, SELF]);
const isolation = createIsolatedRoot('store-terminal-retirement-auto');
const cases = [];
let seq = 0;
function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}
function baseEnvelope(overrides = {}) {
    return {schemaVersion: 1, retirementId: 'ret-1', deletionMarker: 'marker-1', workspaceScopeId: 'scope-1', logicalSessionId: 'session-1', runtimeId: 'runtime-1', launchRef: {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 1}, proofClass: 'retained_original_job_handle', predicateId: 'ActiveProcessesZero', predicateVersion: 1, observedOutcome: 'clean', ...overrides};
}
const largeFacts = () => ({ranges: Array.from({length: 100}, (_, i) => `range-${i}-${'x'.repeat(90)}`), tail: 'complete'});

test('store_terminal_retirement_AUTO-01 inline overflow uses declared bounded artifact without truncation', async () => {
    await recordCase(cases, {
        id: 'store_terminal_retirement_AUTO-01',
        expected: 'small facts inline; large facts artifactRef within cap and identical parsed facts',
        method: 'buildRetirementEnvelope sizing and artifact content comparison',
        source: source(),
        run() {
            const dir = freshDir('env');
            const small = buildRetirementEnvelope({requiredFacts: {ok: true}, baseEnvelope: baseEnvelope(), artifactDir: dir});
            assert.equal(small.inline, true);
            const large = buildRetirementEnvelope({requiredFacts: largeFacts(), baseEnvelope: baseEnvelope(), artifactDir: dir});
            assert.equal(large.inline, false);
            assert.ok(large.envelopeBytes <= 8192);
            validateTerminalProof(large.envelope);
            assert.deepEqual(JSON.parse(large.artifact.bytes.toString('utf8')), largeFacts());
            assert.equal(large.envelope.evidenceRef.encodedBytes, large.artifact.bytes.length);
            return {inline: true, overflowArtifactBytes: large.artifact.encodedBytes, envelopeBytes: large.envelopeBytes, factsIntact: true};
        },
    });
});

test('store_terminal_retirement_AUTO-02 ENOSPC preserves source and typed failure', async () => {
    await recordCase(cases, {
        id: 'store_terminal_retirement_AUTO-02',
        expected: 'beforeEnvelope ENOSPC leaves source and no envelope, typed error',
        method: 'executeTerminalRetirement with ENOSPC hook and source check',
        source: source(),
        run() {
            const root = freshDir('root');
            const sourceDir = freshDir('src');
            writeFileSync(path.join(sourceDir, 'data'), 'source-data');
            let error = null;
            try {
                executeTerminalRetirement({storeRoot: root, sessionId: 'session-1', runtimeId: 'runtime-1', baseEnvelope: baseEnvelope(), requiredFacts: {ok: true}, sourceDir, hooks: {beforeEnvelope() {
                    throw Object.assign(new Error('no space'), {code: 'ENOSPC'});
                }}});
            } catch (caught) {
                error = caught;
            }
            assert.ok(error instanceof RetirementError);
            assert.equal(error.code, 'ENOSPC');
            assert.equal(error.detail.sourcePreserved, true);
            assert.equal(existsSync(path.join(sourceDir, 'data')), true);
            assert.equal(existsSync(path.join(root, 'tombstones')), false);
            return {code: error.code, sourcePreserved: true, envelopeAbsent: true};
        },
    });
});

test('store_terminal_retirement_AUTO-03 crash ordering artifact→envelope→GC→deletion resumes', async () => {
    await recordCase(cases, {
        id: 'store_terminal_retirement_AUTO-03',
        expected: 'crashes at each phase leave prior steps durable and resume deletes source only after GC',
        method: 'fault hooks per phase then resume with providerGc observation',
        source: source(),
        run() {
            const out = [];
            for (const phase of ['afterArtifact', 'afterEnvelope', 'afterProviderGc']) {
                const root = freshDir(`r-${phase}`);
                const sourceDir = freshDir(`s-${phase}`);
                writeFileSync(path.join(sourceDir, 'f'), 'x');
                let sourceAliveAtGc = null;
                const args = {storeRoot: root, sessionId: 'session-1', runtimeId: 'runtime-1', baseEnvelope: baseEnvelope(), requiredFacts: largeFacts(), sourceDir, providerGc() {
                    sourceAliveAtGc = existsSync(sourceDir);
                }};
                let crash = null;
                try {
                    executeTerminalRetirement({...args, hooks: {[phase]() {
                        throw Object.assign(new Error('crash'), {code: 'CRASH'});
                    }}});
                } catch (caught) {
                    crash = caught;
                }
                assert.ok(crash);
                assert.equal(existsSync(sourceDir), true);
                const resumed = executeTerminalRetirement(args);
                assert.equal(resumed.state, 'retired');
                assert.equal(existsSync(sourceDir), false);
                assert.equal(sourceAliveAtGc, true);
                out.push({phase, resumed: resumed.state, sourceRemoved: true, gcBeforeDelete: true});
            }
            return {phases: out};
        },
    });
});

test('store_terminal_retirement_AUTO-04 PROOF_BOUND_EXCEEDED/COVERAGE_MISMATCH separate from cleanup status', async () => {
    await recordCase(cases, {
        id: 'store_terminal_retirement_AUTO-04',
        expected: 'review reasons differ; valid completion preserved; runtimeCleanupStatus not overwritten',
        method: 'evaluateRetirementProof oversized envelope and coverage mismatch completion',
        source: source(),
        run() {
            const completion = {decision: 'dead_confirmed', deadConfirmed: true};
            const valid = buildRetirementEnvelope({requiredFacts: {ok: true}, baseEnvelope: baseEnvelope(), artifactDir: freshDir('e')}).envelope;
            const oversized = {...valid, declaredBounds: {maxEncodedBytes: 50, artifactCapBytes: 67108864}, closure: {x: 'y'.repeat(200)}};
            const bound = evaluateRetirementProof({completion, envelope: oversized, runtimeCleanupStatus: 'clean'});
            const coverage = evaluateRetirementProof({completion: {...completion, coverageMismatch: true}, envelope: valid, runtimeCleanupStatus: 'cleanup_unknown'});
            assert.equal(bound.reasonCode, 'PROOF_BOUND_EXCEEDED');
            assert.equal(coverage.reasonCode, 'COVERAGE_MISMATCH');
            assert.equal(bound.durableCompletionPreserved, true);
            assert.equal(bound.runtimeCleanupStatus, 'clean');
            assert.equal(coverage.runtimeCleanupStatus, 'cleanup_unknown');
            return {bound: bound.reasonCode, coverage: coverage.reasonCode, completionPreserved: true, cleanupStatusSeparate: true};
        },
    });
});

test('store_terminal_retirement_AUTO-05 review_required clears only on sufficient re-admitted evidence', async () => {
    await recordCase(cases, {
        id: 'store_terminal_retirement_AUTO-05',
        expected: 'Recheck alone and incomplete evidence keep review_required; full evidence clears',
        method: 'reAdmitRetirement matrix',
        source: source(),
        run() {
            const state = {retirementState: 'review_required', reasonCode: 'PROOF_BOUND_EXCEEDED'};
            assert.equal(reAdmitRetirement({state, recheckOnly: true}).cleared, false);
            assert.equal(reAdmitRetirement({state, evidence: {schemaVersion: 1, schemaValid: true, withinBounds: false, coverageComplete: true, admitted: true}}).cleared, false);
            assert.equal(reAdmitRetirement({state, evidence: {schemaVersion: 1, schemaValid: true, withinBounds: true, coverageComplete: false, admitted: true}}).cleared, false);
            const cleared = reAdmitRetirement({state, evidence: {schemaVersion: 1, schemaValid: true, withinBounds: true, coverageComplete: true, admitted: true, evidenceId: 'ev'}});
            assert.equal(cleared.cleared, true);
            assert.equal(cleared.retirementState, 'ready');
            return {recheckAloneCleared: false, partialEvidenceCleared: false, fullEvidenceState: cleared.retirementState};
        },
    });
});

windowsTest('store_terminal_retirement_AUTO-06 reachable terminalProof inventory round-trips without original Store', async () => {
    await recordCase(cases, {
        id: 'store_terminal_retirement_AUTO-06',
        expected: 'only reachable proofs exported/imported/re-exported as provenance; missing member partial',
        method: 'tombstones + session ref export/import/re-export and missing member import',
        source: source(),
        async run() {
            const root = freshDir('A');
            const scope = 'scope-1';
            const opened = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'sA', writable: true});
            await opened.store.append([{type: 'terminal_retirement_ref', purpose: 'system', visibility: 'internal', contentPolicy: 'reference', payload: {retirementId: 'ret-1', sessionId: 'session-1', runtimeId: 'runtime-1'}, correlationId: 'c'}]);
            await opened.store.close();
            executeTerminalRetirement({storeRoot: root, sessionId: 'session-1', runtimeId: 'runtime-1', baseEnvelope: baseEnvelope(), requiredFacts: largeFacts()});
            executeTerminalRetirement({storeRoot: root, sessionId: 'session-1', runtimeId: 'runtime-2', baseEnvelope: baseEnvelope({retirementId: 'ret-2', runtimeId: 'runtime-2'}), requiredFacts: largeFacts()});
            const read = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'sA', writable: false});
            const proofs = collectReachableTerminalProofs({events: read.store.allEvents(), storeRoot: root});
            assert.equal(proofs.length, 1);
            const bundle = freshDir('bundle');
            const exported = await exportCanonicalBundle({sourceRoot: root, workspaceScopeId: scope, logicalSessionId: 'sA', targetDir: bundle, terminalProofs: proofs});
            assert.equal(exported.manifest.terminalProofs.length, 1);
            const target = freshDir('B');
            rmSync(root, {recursive: true, force: true});
            const imported = await importCanonicalBundle({bundleDir: bundle, targetRootDir: target, workspaceScopeId: scope, targetLogicalSessionId: 'sB'});
            assert.equal(imported.ok, true);
            const bundle2 = freshDir('bundle2');
            await exportCanonicalBundle({sourceRoot: target, workspaceScopeId: scope, logicalSessionId: 'sB', targetDir: bundle2});
            const closureManifest = JSON.parse(readFileSync(path.join(bundle2, 'imports', imported.manifestDigest, 'manifest.json'), 'utf8'));
            assert.equal(closureManifest.terminalProofs[0].envelope.sha256, exported.manifest.terminalProofs[0].envelope.sha256);
            const broken = freshDir('broken');
            cpSync(bundle, broken, {recursive: true});
            const manifest = JSON.parse(readFileSync(path.join(broken, 'manifest.json'), 'utf8'));
            unlinkSync(path.join(broken, manifest.terminalProofs[0].artifact.memberRef));
            const partial = await importCanonicalBundle({bundleDir: broken, targetRootDir: freshDir('C'), workspaceScopeId: scope});
            assert.equal(partial.status, 'partial');
            assert.equal(partial.writableReady, false);
            return {reachable: 1, provenanceOnly: true, reexportPreserved: true, missingProof: partial.status, writableReady: false};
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
        conclusion: cases.length === 6 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
