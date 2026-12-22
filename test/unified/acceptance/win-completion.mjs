import assert from 'node:assert/strict';
import {
    classifyProcessObservation,
    completionRecord,
    evaluatePowerScenario,
    evaluateWholeRuntime,
    handleProofBoundExceeded,
} from '../../../runtime/unified/services/completion.mjs';
import {getWinProcessProvider} from '../../../runtime/unified/services/win-process.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'win_completion';
const IDS = ['win_completion-01', 'win_completion-02', 'win_completion-03', 'win_completion-04', 'win_completion-05'];
const COMPLETION = 'runtime/unified/services/completion.mjs';
const PROCESS = 'runtime/unified/services/win-process.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/acceptance/win-completion.mjs';
const SOURCE_PATHS = [COMPLETION, PROCESS, CONTRACTS, SELF];
const sourceFor = (id) => ({...sourceOf([COMPLETION, CONTRACTS]), id});
const isolation = createIsolatedRoot('win-completion');

const binding = {
    runtimeId: 'runtime-1',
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

const caseSpecs = [
    {
        id: 'win_completion-01',
        source: sourceFor('win_completion-01'),
        expected: 'EH-only crash closes through guardian/original-handle whole-runtime path without mandatory reboot',
        method: 'real managed Job cleanup ActiveProcesses observation plus completion admission',
        async run() {
            const loaded = getWinProcessProvider();
            assert.equal(loaded.ok, true);
            const p = loaded.provider;
            const job = p.createJob();
            const proc = p.launch({job, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], stdio: 'ignore'});
            let cleanup;
            try {
                cleanup = proc.cleanup({timeoutMs: 3000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(cleanup.activeProcesses, 0);
            } finally {
                job.release();
            }
            const local = evaluateWholeRuntime({
                runtime,
                proof: {
                    ...baseProof,
                    proofClass: 'surviving_eh_handle',
                    receivedVia: 'local_observation',
                    activeProcesses: cleanup.activeProcesses,
                },
                scenario: 'isolated_eh_crash',
            });
            const guardian = evaluateWholeRuntime({
                runtime,
                proof: {...baseProof, receivedVia: 'authenticated_ipc'},
                scenario: 'isolated_eh_crash',
            });
            assert.equal(local.decision, 'dead_confirmed');
            assert.equal(guardian.decision, 'dead_confirmed');
            assert.equal(local.exitCode, null);
            assert.equal(guardian.exitCode, null);
            const record = completionRecord({runtime, proof: baseProof, result: guardian});
            assert.equal(record.deadConfirmed, true);
            assert.equal(record.exitCode, null);
            return {
                actualCleanupActive: cleanup.activeProcesses,
                localDecision: local.decision,
                guardianDecision: guardian.decision,
                rebootRequired: false,
                exitCodeInvented: record.exitCode !== null,
            };
        },
    },
    {
        id: 'win_completion-02',
        source: sourceFor('win_completion-02'),
        expected: 'surviving handle and full-boot proof use the same whole-runtime contract; process-only fact is insufficient',
        method: 'completion admission on process-only, surviving-handle, boot-change and binding-mismatch proofs',
        async run() {
            const processOnly = evaluateWholeRuntime({
                runtime,
                proof: {...baseProof, proofClass: 'surviving_eh_handle', predicateId: 'ProcessExited', processOnly: true},
            });
            const rootOnly = evaluateWholeRuntime({
                runtime,
                proof: {...baseProof, proofClass: 'surviving_eh_handle', rootExitedOnly: true},
            });
            assert.equal(processOnly.decision, 'cleanup_unknown');
            assert.equal(processOnly.reasonCode, 'PROCESS_ONLY_INSUFFICIENT');
            assert.equal(rootOnly.reasonCode, 'PROCESS_ONLY_INSUFFICIENT');
            const activeChild = evaluateWholeRuntime({
                runtime,
                proof: {...baseProof, proofClass: 'surviving_eh_handle', activeProcesses: 1},
            });
            assert.equal(activeChild.decision, 'cleanup_unknown');
            assert.equal(activeChild.reasonCode, 'PROCESSES_STILL_ACTIVE');
            const surviving = evaluateWholeRuntime({
                runtime,
                proof: {...baseProof, proofClass: 'surviving_eh_handle', receivedVia: 'local_observation'},
            });
            assert.equal(surviving.decision, 'dead_confirmed');
            const bootChanged = evaluateWholeRuntime({
                runtime,
                proof: {
                    proofClass: 'full_boot_changed',
                    trusted: true,
                    boot: {oldBootId: 'boot-old', currentBootId: 'boot-new', hostAuthority: 'host-1', namespace: 'session-1'},
                    coverage: {scope: 'full_host_boot'},
                    receivedVia: 'local_observation',
                    binding,
                },
            });
            assert.equal(bootChanged.decision, 'dead_confirmed');
            const bootSame = evaluateWholeRuntime({
                runtime,
                proof: {
                    proofClass: 'full_boot_changed',
                    trusted: true,
                    boot: {oldBootId: 'boot-same', currentBootId: 'boot-same', hostAuthority: 'host-1', namespace: 'session-1'},
                    coverage: {scope: 'full_host_boot'},
                    receivedVia: 'local_observation',
                    binding,
                },
            });
            assert.equal(bootSame.decision, 'cleanup_unknown');
            assert.equal(bootSame.reasonCode, 'BOOT_UNCHANGED');
            const wrongBinding = evaluateWholeRuntime({
                runtime,
                proof: {...baseProof, binding: {...binding, runtimeId: 'runtime-other'}},
            });
            assert.equal(wrongBinding.reasonCode, 'BINDING_MISMATCH');
            const class001 = classifyProcessObservation(
                {pid: 10, creationTime: '01dd8e0000000001'},
                {status: 'present', identity: {pid: 10, creationTime: '01dd8e0000000002'}},
            );
            assert.equal(class001.status, 'identity_mismatch');
            const absentUnconfirmed = classifyProcessObservation(
                {pid: 10, creationTime: '01dd8e0000000001'},
                {status: 'absent'},
                {fullQueryCompleted: false},
            );
            assert.equal(absentUnconfirmed.status, 'unavailable');
            return {
                processOnly: processOnly.reasonCode,
                rootOnly: rootOnly.reasonCode,
                activeChild: activeChild.reasonCode,
                survivingHandle: surviving.decision,
                bootChanged: bootChanged.decision,
                bootSame: bootSame.reasonCode,
                wrongBinding: wrongBinding.reasonCode,
                pidMismatch: class001.status,
                absentUnconfirmed: absentUnconfirmed.status,
            };
        },
    },
    {
        id: 'win_completion-03',
        source: sourceFor('win_completion-03'),
        expected: 'Fast Startup/sleep/hibernate/unknown boot/both holders lost preserve honest UNKNOWN without suitable proof',
        method: 'completion admission across power and unknown boot scenarios',
        async run() {
            const results = {};
            for (const scenario of ['fast_startup', 'hibernate', 'sleep', 'both_holders_lost', 'parallel_logon']) {
                const result = evaluatePowerScenario({runtime, scenario, proof: baseProof});
                assert.equal(result.decision, 'cleanup_unknown');
                assert.equal(result.deadConfirmed, false);
                assert.equal(result.exitCode, null);
                results[scenario] = result.reasonCode;
            }
            const unknownBoot = evaluateWholeRuntime({
                runtime,
                proof: {
                    proofClass: 'full_boot_changed',
                    trusted: true,
                    boot: {oldBootId: 'x', currentBootId: null, hostAuthority: 'host-1', namespace: 'session-1'},
                    coverage: {scope: 'full_host_boot'},
                    receivedVia: 'local_observation',
                    binding,
                },
            });
            assert.equal(unknownBoot.decision, 'cleanup_unknown');
            assert.equal(unknownBoot.reasonCode, 'BOOT_IDENTITY_UNKNOWN');
            results.unknownBoot = unknownBoot.reasonCode;
            const bothLostProof = evaluateWholeRuntime({
                runtime,
                proof: {...baseProof, proofClass: 'surviving_eh_handle', activeProcesses: null},
            });
            assert.equal(bothLostProof.decision, 'cleanup_unknown');
            results.nullActiveProcesses = bothLostProof.reasonCode;
            return results;
        },
    },
    {
        id: 'win_completion-04',
        source: sourceFor('win_completion-04'),
        expected: 'declared covered nested children do not cause COVERAGE_MISMATCH by count; uncovered owned scope needs independent proof',
        method: 'completion admission with nested coverage declarations and uncovered scope',
        async run() {
            const nestedCovered = evaluateWholeRuntime({
                runtime,
                proof: {
                    ...baseProof,
                    coverage: {scope: 'managed_job_tree', coveredNestedChildren: 3, declaredNestedChildren: 3},
                },
            });
            assert.equal(nestedCovered.decision, 'dead_confirmed');
            assert.equal(nestedCovered.coveredNestedChildren, 3);
            const uncovered = evaluateWholeRuntime({
                runtime,
                proof: {
                    ...baseProof,
                    coverage: {scope: 'managed_job_tree', uncoveredOwnedScope: ['broker-created-child']},
                },
            });
            assert.equal(uncovered.decision, 'cleanup_unknown');
            assert.equal(uncovered.reasonCode, 'COVERAGE_MISMATCH');
            const independent = evaluateWholeRuntime({
                runtime,
                proof: {
                    ...baseProof,
                    coverage: {scope: 'managed_job_tree', uncoveredOwnedScope: ['broker-created-child']},
                    independentProof: {scope: 'managed_job_tree', coversUncoveredOwnedScope: true, predicate: 'exact_job_handle_active_zero'},
                },
            });
            assert.equal(independent.decision, 'dead_confirmed');
            const badIndependent = evaluateWholeRuntime({
                runtime,
                proof: {
                    ...baseProof,
                    coverage: {scope: 'managed_job_tree', uncoveredOwnedScope: ['broker-created-child']},
                    independentProof: {scope: 'managed_job_tree', coversUncoveredOwnedScope: true, predicate: 'process_exited_only'},
                },
            });
            assert.equal(badIndependent.reasonCode, 'COVERAGE_MISMATCH');
            return {
                nestedCountPositive: nestedCovered.decision,
                uncoveredScope: uncovered.reasonCode,
                independentProof: independent.decision,
                processOnlyIndependent: badIndependent.reasonCode,
            };
        },
    },
    {
        id: 'win_completion-05',
        source: sourceFor('win_completion-05'),
        expected: 'PROOF_BOUND_EXCEEDED does not roll back valid durable completion; absence of sufficient proof leaves unknown',
        method: 'completion admission with oversized terminal envelope and durable completion presence/absence',
        async run() {
            const durable = evaluateWholeRuntime({runtime, proof: baseProof});
            assert.equal(durable.decision, 'dead_confirmed');
            const oversized = {
                ...baseProof,
                declaredBounds: {maxEncodedBytes: 64, artifactCapBytes: 67108864},
                padding: 'x'.repeat(200),
            };
            const preserved = handleProofBoundExceeded({durableCompletion: durable, envelope: oversized});
            assert.equal(preserved.durableCompletionPreserved, true);
            assert.equal(preserved.decision, 'dead_confirmed');
            assert.equal(preserved.retirementState, 'review_required');
            assert.equal(preserved.reasonCode, 'PROOF_BOUND_EXCEEDED');
            const withoutDurable = handleProofBoundExceeded({durableCompletion: null, envelope: oversized});
            assert.equal(withoutDurable.durableCompletionPreserved, false);
            assert.equal(withoutDurable.decision, 'cleanup_unknown');
            assert.equal(withoutDurable.reasonCode, 'PROOF_BOUND_EXCEEDED');
            const withinBounds = handleProofBoundExceeded({
                durableCompletion: durable,
                envelope: {declaredBounds: {maxEncodedBytes: 8192, artifactCapBytes: 67108864}, ok: true},
            });
            assert.equal(withinBounds.reasonCode, null);
            return {
                durableDecision: durable.decision,
                boundExceededPreserved: preserved.durableCompletionPreserved,
                boundExceededReason: preserved.reasonCode,
                noDurableDecision: withoutDurable.decision,
                withinBoundsReason: withinBounds.reasonCode,
            };
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`win-completion --verify failed: ${error.message}`);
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
