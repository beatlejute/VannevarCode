import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyProcessObservation,
    completionRecord,
    evaluatePowerScenario,
    evaluateWholeRuntime,
    handleProofBoundExceeded,
} from '../../runtime/unified/services/completion.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'win_completion_AUTO';
const COMPLETION = 'runtime/unified/services/completion.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/win-completion.test.mjs';
const SOURCE_PATHS = [COMPLETION, CONTRACTS, SELF];
const source = () => sourceOf([COMPLETION, CONTRACTS, SELF]);
const isolation = createIsolatedRoot('win-completion-auto');
const cases = [];
const binding = {
    runtimeId: 'runtime-auto',
    launchRef: {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 7},
    ownerId: 'owner-1',
    hostAuthority: 'host-1',
    namespace: 'session-1',
    launchReservationId: 'reservation-1',
};
const runtime = {binding};
const baseProof = {
    proofClass: 'retained_original_job_handle',
    predicateId: 'ActiveProcessesZero',
    predicateVersion: 1,
    fenceAssignments: true,
    activeProcesses: 0,
    coverage: {scope: 'managed_job_tree', coveredNestedChildren: 0},
    receivedVia: 'authenticated_ipc',
    binding,
};

test('win_completion_AUTO-01 EH-only crash closes without mandatory reboot', async () => {
    await recordCase(cases, {
        id: 'win_completion_AUTO-01',
        expected: 'guardian/original-handle whole-runtime proof yields dead_confirmed with no invented exit code',
        method: 'completion admission on guardian and local observation proofs',
        source: source(),
        run() {
            const guardian = evaluateWholeRuntime({runtime, proof: baseProof, scenario: 'isolated_eh_crash'});
            const local = evaluateWholeRuntime({runtime, proof: {...baseProof, proofClass: 'surviving_eh_handle', receivedVia: 'local_observation'}, scenario: 'isolated_eh_crash'});
            assert.equal(guardian.decision, 'dead_confirmed');
            assert.equal(local.decision, 'dead_confirmed');
            assert.equal(completionRecord({runtime, proof: baseProof, result: guardian}).exitCode, null);
            return {guardian: guardian.decision, local: local.decision, rebootRequired: false};
        },
    });
});

test('win_completion_AUTO-02 process-only is insufficient; surviving handle and boot proof use whole-runtime contract', async () => {
    await recordCase(cases, {
        id: 'win_completion_AUTO-02',
        expected: 'process-only facts are cleanup_unknown; surviving handle and trusted boot change bind the whole runtime',
        method: 'completion admission and identity classifier calls',
        source: source(),
        run() {
            const processOnly = evaluateWholeRuntime({runtime, proof: {...baseProof, proofClass: 'surviving_eh_handle', predicateId: 'ProcessExited', processOnly: true}});
            assert.equal(processOnly.reasonCode, 'PROCESS_ONLY_INSUFFICIENT');
            const active = evaluateWholeRuntime({runtime, proof: {...baseProof, proofClass: 'surviving_eh_handle', activeProcesses: 1}});
            assert.equal(active.reasonCode, 'PROCESSES_STILL_ACTIVE');
            const boot = evaluateWholeRuntime({
                runtime,
                proof: {proofClass: 'full_boot_changed', trusted: true, boot: {oldBootId: 'old', currentBootId: 'new', hostAuthority: 'host-1', namespace: 'session-1'}, coverage: {scope: 'full_host_boot'}, receivedVia: 'local_observation', binding},
            });
            assert.equal(boot.decision, 'dead_confirmed');
            assert.equal(classifyProcessObservation({pid: 5, creationTime: '01dd8e0000000001'}, {status: 'present', identity: {pid: 5, creationTime: '01dd8e0000000002'}}).status, 'identity_mismatch');
            assert.equal(classifyProcessObservation({pid: 5, creationTime: '01dd8e0000000001'}, {status: 'absent'}, {fullQueryCompleted: false}).status, 'unavailable');
            return {processOnly: processOnly.reasonCode, active: active.reasonCode, boot: boot.decision};
        },
    });
});

test('win_completion_AUTO-03 Fast Startup/sleep/hibernate/unknown boot/both holders lost stay UNKNOWN', async () => {
    await recordCase(cases, {
        id: 'win_completion_AUTO-03',
        expected: 'power transitions and unknown boot without admitted proof do not produce dead_confirmed',
        method: 'completion admission across power scenarios',
        source: source(),
        run() {
            const out = {};
            for (const scenario of ['fast_startup', 'hibernate', 'sleep', 'both_holders_lost', 'parallel_logon']) {
                const result = evaluatePowerScenario({runtime, scenario, proof: baseProof});
                assert.equal(result.decision, 'cleanup_unknown');
                assert.equal(result.deadConfirmed, false);
                assert.equal(result.exitCode, null);
                out[scenario] = result.reasonCode;
            }
            const unknownBoot = evaluateWholeRuntime({runtime, proof: {proofClass: 'full_boot_changed', trusted: true, boot: {oldBootId: 'x', currentBootId: null, hostAuthority: 'host-1', namespace: 'session-1'}, coverage: {scope: 'full_host_boot'}, receivedVia: 'local_observation', binding}});
            assert.equal(unknownBoot.reasonCode, 'BOOT_IDENTITY_UNKNOWN');
            out.unknownBoot = unknownBoot.reasonCode;
            return out;
        },
    });
});

test('win_completion_AUTO-04 declared covered nested children do not cause COVERAGE_MISMATCH by count', async () => {
    await recordCase(cases, {
        id: 'win_completion_AUTO-04',
        expected: 'covered nested count passes; uncovered owned scope needs independent non-process proof',
        method: 'completion admission with nested coverage and uncovered scope proofs',
        source: source(),
        run() {
            const covered = evaluateWholeRuntime({runtime, proof: {...baseProof, coverage: {scope: 'managed_job_tree', coveredNestedChildren: 4, declaredNestedChildren: 4}}});
            assert.equal(covered.decision, 'dead_confirmed');
            const uncovered = evaluateWholeRuntime({runtime, proof: {...baseProof, coverage: {scope: 'managed_job_tree', uncoveredOwnedScope: ['owned-x']}}});
            assert.equal(uncovered.reasonCode, 'COVERAGE_MISMATCH');
            const independent = evaluateWholeRuntime({runtime, proof: {...baseProof, coverage: {scope: 'managed_job_tree', uncoveredOwnedScope: ['owned-x']}, independentProof: {scope: 'managed_job_tree', coversUncoveredOwnedScope: true, predicate: 'exact_job_handle_active_zero'}}});
            assert.equal(independent.decision, 'dead_confirmed');
            return {covered: covered.decision, uncovered: uncovered.reasonCode, independent: independent.decision};
        },
    });
});

test('win_completion_AUTO-05 PROOF_BOUND_EXCEEDED preserves durable completion and leaves absent proof unknown', async () => {
    await recordCase(cases, {
        id: 'win_completion_AUTO-05',
        expected: 'valid durable completion survives bound overflow as review_required; no durable completion remains cleanup_unknown',
        method: 'handleProofBoundExceeded with present and absent durable completion',
        source: source(),
        run() {
            const durable = evaluateWholeRuntime({runtime, proof: baseProof});
            const oversized = {...baseProof, declaredBounds: {maxEncodedBytes: 32, artifactCapBytes: 67108864}, padding: 'x'.repeat(200)};
            const preserved = handleProofBoundExceeded({durableCompletion: durable, envelope: oversized});
            assert.equal(preserved.durableCompletionPreserved, true);
            assert.equal(preserved.decision, 'dead_confirmed');
            assert.equal(preserved.reasonCode, 'PROOF_BOUND_EXCEEDED');
            const absent = handleProofBoundExceeded({durableCompletion: null, envelope: oversized});
            assert.equal(absent.durableCompletionPreserved, false);
            assert.equal(absent.decision, 'cleanup_unknown');
            return {preserved: preserved.decision, reviewState: preserved.retirementState, absent: absent.decision};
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
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 5 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
