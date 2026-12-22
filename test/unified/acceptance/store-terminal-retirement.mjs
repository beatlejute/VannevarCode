import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {validateTerminalProof} from '../../../runtime/unified/contracts/index.mjs';
import {
    RetirementError,
    buildRetirementEnvelope,
    collectReachableTerminalProofs,
    evaluateRetirementProof,
    executeTerminalRetirement,
    reAdmitRetirement,
} from '../../../runtime/unified/core/retirement.mjs';
import {exportCanonicalBundle, importCanonicalBundle} from '../../../runtime/unified/core/bundle.mjs';
import {openSessionStore} from '../../../runtime/unified/core/store.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_terminal_retirement';
const IDS = ['store_terminal_retirement-01', 'store_terminal_retirement-02', 'store_terminal_retirement-03', 'store_terminal_retirement-04', 'store_terminal_retirement-05', 'store_terminal_retirement-06'];
const RETIRE = 'runtime/unified/core/retirement.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const BUNDLE = 'runtime/unified/core/bundle.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const SELF = 'test/unified/acceptance/store-terminal-retirement.mjs';
const SOURCE_PATHS = [RETIRE, CONTRACTS, BUNDLE, STORE, SELF];
const sourceFor = (id, method) => ({...sourceOf([RETIRE, CONTRACTS, BUNDLE]), id, method});
const isolation = createIsolatedRoot('store-terminal-retirement');
let seq = 0;

function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}
function baseEnvelope(overrides = {}) {
    return {
        schemaVersion: 1,
        retirementId: 'retirement-1',
        deletionMarker: 'marker-1',
        workspaceScopeId: 'scope-1',
        logicalSessionId: 'session-1',
        runtimeId: 'runtime-1',
        launchRef: {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 7},
        proofClass: 'retained_original_job_handle',
        predicateId: 'ActiveProcessesZero',
        predicateVersion: 1,
        observedOutcome: 'clean',
        ...overrides,
    };
}
const largeFacts = () => ({coveredRanges: Array.from({length: 120}, (_, i) => ({runtimeId: `rt-${i}`, range: `range-${i}-${'x'.repeat(80)}`})), tail: 'final-fact-not-truncated'});

const caseSpecs = [
    {
        id: 'store_terminal_retirement-01',
        expected: 'inline overflow uses declared bounded artifact and keeps required facts untruncated',
        method: 'buildRetirementEnvelope inline/overflow sizing and artifact byte preservation',
        source: sourceFor('store_terminal_retirement-01'),
        async run() {
            const dir = freshDir('envelope');
            const small = buildRetirementEnvelope({requiredFacts: {ok: true}, baseEnvelope: baseEnvelope(), artifactDir: dir});
            assert.equal(small.inline, true);
            assert.ok(small.envelopeBytes <= 8192);
            validateTerminalProof(small.envelope);
            const facts = largeFacts();
            const large = buildRetirementEnvelope({requiredFacts: facts, baseEnvelope: baseEnvelope(), artifactDir: dir});
            assert.equal(large.inline, false);
            assert.ok(large.envelopeBytes <= 8192);
            assert.ok(large.artifact.encodedBytes <= 64 * 1024 * 1024);
            validateTerminalProof(large.envelope);
            assert.equal(large.envelope.evidenceRef.encodedBytes, large.artifact.bytes.length);
            assert.equal(large.envelope.evidenceRef.sha256.length, 64);
            const parsedArtifact = JSON.parse(large.artifact.bytes.toString('utf8'));
            assert.deepEqual(parsedArtifact, facts);
            assert.equal(parsedArtifact.tail, 'final-fact-not-truncated');
            return {inlineBytes: small.envelopeBytes, overflowEnvelopeBytes: large.envelopeBytes, artifactBytes: large.artifact.encodedBytes, factsPreserved: true, declaredCap: 64 * 1024 * 1024};
        },
    },
    {
        id: 'store_terminal_retirement-02',
        expected: 'ENOSPC preserves source and yields typed failure without promising retirement',
        method: 'executeTerminalRetirement ENOSPC fault before envelope, source snapshot check',
        source: sourceFor('store_terminal_retirement-02'),
        async run() {
            const root = freshDir('store');
            const sourceDir = freshDir('source');
            writeFileSync(path.join(sourceDir, 'journal.vcj'), 'source-bytes');
            let error = null;
            try {
                executeTerminalRetirement({
                    storeRoot: root,
                    sessionId: 'session-1',
                    runtimeId: 'runtime-1',
                    baseEnvelope: baseEnvelope(),
                    requiredFacts: {done: true},
                    sourceDir,
                    hooks: {beforeEnvelope() {
                        const err = new Error('no space for envelope');
                        err.code = 'ENOSPC';
                        throw err;
                    }},
                });
            } catch (caught) {
                error = caught;
            }
            assert.ok(error instanceof RetirementError);
            assert.equal(error.code, 'ENOSPC');
            assert.equal(error.detail.sourcePreserved, true);
            assert.equal(readFileSync(path.join(sourceDir, 'journal.vcj'), 'utf8'), 'source-bytes');
            assert.equal(existsSync(path.join(root, 'tombstones', 'session-1', 'cleanup', 'runtime-1.json')), false);
            return {typedCode: error.code, sourcePreserved: true, envelopeCreated: false, retirementPromised: false};
        },
    },
    {
        id: 'store_terminal_retirement-03',
        expected: 'artifact→envelope→provider GC→physical deletion ordering survives crash and resume',
        method: 'crash at afterArtifact/afterEnvelope/afterProviderGc then resume ordering and provider GC observation',
        source: sourceFor('store_terminal_retirement-03'),
        async run() {
            const results = [];
            for (const phase of ['afterArtifact', 'afterEnvelope', 'afterProviderGc']) {
                const root = freshDir(`ret-${phase}`);
                const sourceDir = freshDir(`src-${phase}`);
                writeFileSync(path.join(sourceDir, 'data'), 'keep-until-retired');
                let gcCalled = 0;
                let sourceAliveAtGc = null;
                const providerGc = () => {
                    gcCalled += 1;
                    sourceAliveAtGc = existsSync(sourceDir);
                };
                const args = {
                    storeRoot: root,
                    sessionId: 'session-1',
                    runtimeId: 'runtime-1',
                    baseEnvelope: baseEnvelope(),
                    requiredFacts: largeFacts(),
                    sourceDir,
                    providerGc,
                };
                let crash = null;
                try {
                    executeTerminalRetirement({...args, hooks: {[phase]() {
                        const err = new Error(`crash at ${phase}`);
                        err.code = 'CRASH';
                        throw err;
                    }}});
                } catch (caught) {
                    crash = caught;
                }
                assert.ok(crash);
                const envPath = path.join(root, 'tombstones', 'session-1', 'cleanup', 'runtime-1.json');
                if (phase === 'afterArtifact') {
                    assert.equal(existsSync(envPath), false);
                    assert.equal(existsSync(sourceDir), true);
                    assert.equal(gcCalled, 0);
                } else if (phase === 'afterEnvelope') {
                    assert.equal(existsSync(envPath), true);
                    assert.equal(existsSync(sourceDir), true);
                    assert.equal(gcCalled, 0);
                } else {
                    assert.equal(existsSync(envPath), true);
                    assert.equal(sourceAliveAtGc, true);
                    assert.equal(existsSync(sourceDir), true);
                }
                const resumed = executeTerminalRetirement(args);
                assert.equal(resumed.ok, true);
                assert.equal(resumed.state, 'retired');
                assert.equal(existsSync(envPath), true);
                assert.equal(existsSync(sourceDir), false);
                assert.equal(gcCalled >= 1, true);
                assert.equal(sourceAliveAtGc, true, 'provider GC must run before physical source deletion');
                results.push({crashPhase: phase, envelopeAfterCrash: phase !== 'afterArtifact', resumedState: resumed.state, gcCalledBeforeDelete: sourceAliveAtGc, sourceRemoved: true, ordering: resumed.ordering});
            }
            return {phases: results};
        },
    },
    {
        id: 'store_terminal_retirement-04',
        expected: 'PROOF_BOUND_EXCEEDED/COVERAGE_MISMATCH are distinct from runtimeCleanupStatus and preserve valid completion',
        method: 'evaluateRetirementProof with oversized/invalid envelope and coverage-mismatch completion; cleanup status separation',
        source: sourceFor('store_terminal_retirement-04'),
        async run() {
            const completion = {decision: 'dead_confirmed', deadConfirmed: true, proofClass: 'retained_original_job_handle', predicateId: 'ActiveProcessesZero'};
            const valid = buildRetirementEnvelope({requiredFacts: {ok: true}, baseEnvelope: baseEnvelope(), artifactDir: freshDir('env')}).envelope;
            const oversized = {...valid, declaredBounds: {maxEncodedBytes: 100, artifactCapBytes: 64 * 1024 * 1024}, closure: {padding: 'x'.repeat(200)}};
            const bound = evaluateRetirementProof({completion, envelope: oversized, runtimeCleanupStatus: 'clean'});
            assert.equal(bound.retirementState, 'review_required');
            assert.equal(bound.reasonCode, 'PROOF_BOUND_EXCEEDED');
            assert.equal(bound.durableCompletionPreserved, true);
            assert.equal(bound.runtimeCleanupStatus, 'clean');
            const mismatch = evaluateRetirementProof({completion: {...completion, coverageMismatch: true}, envelope: valid, runtimeCleanupStatus: 'cleanup_unknown'});
            assert.equal(mismatch.reasonCode, 'COVERAGE_MISMATCH');
            assert.equal(mismatch.durableCompletionPreserved, true);
            assert.equal(mismatch.runtimeCleanupStatus, 'cleanup_unknown');
            assert.notEqual(bound.reasonCode, mismatch.reasonCode);
            const noCompletion = evaluateRetirementProof({completion: null, envelope: valid, runtimeCleanupStatus: 'cleanup_unknown'});
            assert.equal(noCompletion.retirementState, 'pending');
            assert.equal(noCompletion.durableCompletionPreserved, false);
            return {boundReason: bound.reasonCode, boundCompletionPreserved: true, boundCleanupStatus: bound.runtimeCleanupStatus, mismatchReason: mismatch.reasonCode, mismatchCleanupStatus: mismatch.runtimeCleanupStatus, noCompletionState: noCompletion.retirementState};
        },
    },
    {
        id: 'store_terminal_retirement-05',
        expected: 'review_required clears only via sufficient re-admitted evidence, not Recheck click',
        method: 'reAdmitRetirement transition matrix with Recheck-only and partial/full new evidence',
        source: sourceFor('store_terminal_retirement-05'),
        async run() {
            const state = {retirementState: 'review_required', reasonCode: 'PROOF_BOUND_EXCEEDED'};
            const recheck = reAdmitRetirement({state, recheckOnly: true});
            assert.equal(recheck.retirementState, 'review_required');
            assert.equal(recheck.cleared, false);
            const badSchema = reAdmitRetirement({state, evidence: {schemaVersion: 1, schemaValid: false, withinBounds: true, coverageComplete: true, admitted: true}});
            assert.equal(badSchema.cleared, false);
            const bound = reAdmitRetirement({state, evidence: {schemaVersion: 1, schemaValid: true, withinBounds: false, coverageComplete: true, admitted: true}});
            assert.equal(bound.reason, 'PROOF_BOUND_EXCEEDED');
            const coverage = reAdmitRetirement({state, evidence: {schemaVersion: 1, schemaValid: true, withinBounds: true, coverageComplete: false, admitted: true}});
            assert.equal(coverage.reason, 'COVERAGE_MISMATCH');
            const admitted = reAdmitRetirement({state, evidence: {schemaVersion: 1, schemaValid: true, withinBounds: true, coverageComplete: true, admitted: true, evidenceId: 'ev-2'}});
            assert.equal(admitted.retirementState, 'ready');
            assert.equal(admitted.cleared, true);
            return {recheckCleared: false, badSchemaCleared: false, boundReason: bound.reason, coverageReason: coverage.reason, admittedState: admitted.retirementState, clearedBy: admitted.evidenceId};
        },
    },
    {
        id: 'store_terminal_retirement-06',
        expected: 'reachable terminalProof inventory imports/re-exports without original Store; missing required not writable-ready',
        method: 'real exported/imported/re-exported bundle terminalProof closure without original Store and missing-member partial',
        source: sourceFor('store_terminal_retirement-06'),
        async run() {
            const root = freshDir('storeA');
            const scope = 'scope-1';
            const opened = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'session-A', writable: true});
            await opened.store.append([{type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text: 'msg'}, correlationId: 'c1'}]);
            await opened.store.append([{type: 'terminal_retirement_ref', purpose: 'system', visibility: 'internal', contentPolicy: 'reference', payload: {retirementId: 'retirement-1', sessionId: 'session-1', runtimeId: 'runtime-1'}, correlationId: 'c2'}]);
            await opened.store.close();
            executeTerminalRetirement({storeRoot: root, sessionId: 'session-1', runtimeId: 'runtime-1', baseEnvelope: baseEnvelope(), requiredFacts: largeFacts()});
            executeTerminalRetirement({storeRoot: root, sessionId: 'session-1', runtimeId: 'runtime-2', baseEnvelope: baseEnvelope({retirementId: 'retirement-2', runtimeId: 'runtime-2'}), requiredFacts: largeFacts()});
            const read = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'session-A', writable: false});
            const proofs = collectReachableTerminalProofs({events: read.store.allEvents(), storeRoot: root});
            assert.equal(proofs.length, 1);
            assert.ok(proofs[0].artifact && proofs[0].artifact.length > 0);
            const bundle = freshDir('bundle');
            const exported = await exportCanonicalBundle({sourceRoot: root, workspaceScopeId: scope, logicalSessionId: 'session-A', targetDir: bundle, terminalProofs: proofs});
            assert.equal(exported.manifest.terminalProofs.length, 1);
            const envSha = exported.manifest.terminalProofs[0].envelope.sha256;
            const target = freshDir('target');
            rmSync(root, {recursive: true, force: true});
            const imported = await importCanonicalBundle({bundleDir: bundle, targetRootDir: target, workspaceScopeId: scope, targetLogicalSessionId: 'session-B'});
            assert.equal(imported.ok, true);
            const importedRead = await openSessionStore({root: target, workspaceScopeId: scope, logicalSessionId: 'session-B', writable: false});
            const prov = importedRead.store.allEvents().find((e) => e.event.type === 'import_provenance').event.payload;
            assert.equal(prov.terminalProofsProvenanceOnly.length, 1);
            assert.equal(prov.terminalProofsProvenanceOnly[0].role, 'provenance-only');
            const bundle2 = freshDir('bundle2');
            const reexported = await exportCanonicalBundle({sourceRoot: target, workspaceScopeId: scope, logicalSessionId: 'session-B', targetDir: bundle2});
            const closureManifest = JSON.parse(readFileSync(path.join(bundle2, 'imports', imported.manifestDigest, 'manifest.json'), 'utf8'));
            assert.equal(closureManifest.terminalProofs[0].envelope.sha256, envSha);
            assert.ok(existsSync(path.join(bundle2, 'imports', imported.manifestDigest, 'blobs', envSha)));
            const broken = freshDir('broken');
            cpSync(bundle, broken, {recursive: true});
            const manifest = JSON.parse(readFileSync(path.join(broken, 'manifest.json'), 'utf8'));
            unlinkSync(path.join(broken, manifest.terminalProofs[0].artifact.memberRef));
            const target2 = freshDir('target2');
            const partial = await importCanonicalBundle({bundleDir: broken, targetRootDir: target2, workspaceScopeId: scope});
            assert.equal(partial.ok, false);
            assert.equal(partial.status, 'partial');
            assert.equal(partial.writableReady, false);
            return {reachableProofs: proofs.length, envelopeSha: envSha, importWritableReady: true, provenanceOnly: true, reexportClosureBytesPreserved: true, missingProofStatus: partial.status, missingProofWritableReady: partial.writableReady};
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`store-terminal-retirement --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    for (const spec of caseSpecs) spec.source = sourceFor(spec.id, spec.method);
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
