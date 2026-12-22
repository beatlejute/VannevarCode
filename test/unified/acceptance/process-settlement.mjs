import assert from 'node:assert/strict';
import {existsSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import path from 'node:path';
import {openSessionStore} from '../../../runtime/unified/core/store.mjs';
import {
    admitCompletionProof,
    applyLateSizeFault,
    attemptSessionDeletion,
    buildSettlementAccounting,
    settleClosureWithoutReceipt,
    settleReceipt,
} from '../../../runtime/unified/core/settlement.mjs';
import {buildMaintenanceView} from '../../../runtime/unified/core/maintenance.mjs';
import {openProviderControl} from '../../../runtime/unified/services/provider-control.mjs';
import {CompletionStorage} from '../../../runtime/unified/services/receipt-storage.mjs';
import {getWinLocksProvider} from '../../../runtime/unified/services/win-locks.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'process_settlement';
const IDS = Array.from({length: 7}, (_, i) => `process_settlement-0${i + 1}`);
const SETTLE = 'runtime/unified/core/settlement.mjs';
const COMPLETION = 'runtime/unified/services/completion.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const STORAGE = 'runtime/unified/services/receipt-storage.mjs';
const MAINT = 'runtime/unified/core/maintenance.mjs';
const SELF = 'test/unified/acceptance/process-settlement.mjs';
const SOURCE_PATHS = [SETTLE, COMPLETION, STORE, STORAGE, MAINT, SELF];
const sourceFor = (id, method) => ({...sourceOf([SETTLE, COMPLETION, STORE, STORAGE, MAINT]), id, method});
const isolation = createIsolatedRoot('process-settlement');
let seq = 0;
function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}
const binding = {
    runtimeId: 'runtime-1',
    launchRef: {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 7},
    ownerId: 'owner-1',
    hostAuthority: 'host-1',
    namespace: 'session-1',
    launchReservationId: 'reservation-1',
};
const runtime = {binding};
const proof = {
    proofClass: 'retained_original_job_handle',
    predicateId: 'ActiveProcessesZero',
    predicateVersion: 1,
    fenceAssignments: true,
    activeProcesses: 0,
    coverage: {scope: 'managed_job_tree', coveredNestedChildren: 0},
    receivedVia: 'authenticated_ipc',
    binding,
};
async function openStore() {
    const root = freshDir('store');
    const opened = await openSessionStore({root, workspaceScopeId: 'scope', logicalSessionId: 'session', writable: true});
    assert.equal(opened.ok, true);
    return {root, store: opened.store};
}
function openStorage() {
    const root = freshDir('provider');
    const control = openProviderControl({globalStorageDir: root, hostAuthority: 'h', installBinding: 'i', canonicalGuard: {status: 'fresh'}});
    assert.equal(control.ok, true);
    const loaded = getWinLocksProvider();
    assert.equal(loaded.ok, true);
    return new CompletionStorage({control: control.control, lockProvider: loaded.provider});
}

const caseSpecs = [
    {
        id: 'process_settlement-01',
        expected: 'ordinary EH-only crash requires durable Store proof; fixture ledger alone cannot release slot',
        method: 'real Store admitCompletionProof, ledger-only refusal and reservation accounting',
        source: sourceFor('process_settlement-01'),
        async run() {
            const {store} = await openStore();
            const ledger = await admitCompletionProof({store, runtime, proof, ledgerOnly: true});
            assert.equal(ledger.ok, false);
            assert.equal(ledger.reservationHeld, true);
            assert.equal(ledger.reasonCode, 'FIXTURE_LEDGER_ONLY');
            const admitted = await admitCompletionProof({store, runtime, proof});
            assert.equal(admitted.ok, true);
            assert.equal(admitted.denied, undefined);
            assert.equal(admitted.deadConfirmed, true);
            assert.equal(admitted.reservationHeld, false);
            assert.equal(admitted.acceptedInStore, true);
            const events = store.allEvents().filter((e) => e.event.type === 'completion_accepted');
            assert.equal(events.length, 1);
            assert.equal(events[0].event.payload.runtimeId, 'runtime-1');
            await store.close();
            return {ledgerOnlyHeld: true, admittedState: admitted.state, storeEvents: events.length, slotReleased: true, acceptanceRef: admitted.acceptanceRef};
        },
    },
    {
        id: 'process_settlement-02',
        expected: 'receipt flush/ACK loss and repeat after helper exit settle idempotently without fabricated proof',
        method: 'real Store + CompletionStorage receipt settlement with commit/ACK faults and replay',
        source: sourceFor('process_settlement-02'),
        async run() {
            const {store} = await openStore();
            const storage = openStorage();
            const receipt = {schemaVersion: 1, receiptId: 'receipt-1', ...proof};
            const failed = await settleReceipt({
                store,
                storage,
                runtime,
                guardianInstanceId: 'guardian-1',
                runtimeId: 'runtime-1',
                receipt,
                hooks: {beforeCommit() {
                    throw Object.assign(new Error('flush lost'), {code: 'FLUSH_LOST'});
                }},
            });
            assert.equal(failed.ok, false);
            assert.equal(failed.reservationHeld, true);
            assert.equal(store.allEvents().some((e) => e.event.type === 'receipt_accepted'), false);
            const ackLost = await settleReceipt({
                store,
                storage,
                runtime,
                guardianInstanceId: 'guardian-1',
                runtimeId: 'runtime-1',
                receipt,
                hooks: {beforeAck() {
                    throw Object.assign(new Error('ack lost'), {code: 'ACK_LOST'});
                }},
            });
            assert.equal(ackLost.ok, true);
            assert.equal(ackLost.state, 'committed_ack_pending');
            assert.equal(ackLost.ackPublished, false);
            assert.equal(ackLost.releaseApplied, true);
            const replay = await settleReceipt({store, storage, runtime, guardianInstanceId: 'guardian-1', runtimeId: 'runtime-1', receipt});
            assert.equal(replay.ok, true);
            assert.equal(replay.alreadyAccepted, true);
            assert.equal(replay.state, 'settled');
            assert.equal(replay.ackPublished, true);
            assert.equal(store.allEvents().filter((e) => e.event.type === 'receipt_accepted').length, 1);
            assert.ok(storage.readAck('receipt-1'));
            const missing = await settleReceipt({store, storage, runtime, guardianInstanceId: 'guardian-1', runtimeId: 'runtime-1', receipt: null});
            assert.equal(missing.ok, false);
            assert.equal(missing.reasonCode, 'RECEIPT_MISSING');
            assert.equal(missing.fabricatedProof, false);
            await store.close();
            return {flushLostHeld: true, ackPending: true, replayIdempotent: true, canonicalAcceptances: 1, ackAfterReplay: true, missingNoFabrication: true};
        },
    },
    {
        id: 'process_settlement-03',
        expected: 'surviving-handle/full-boot closure releases claim without receipt; existing receipt still needs ACK',
        method: 'settleClosureWithoutReceipt with handle/full-boot proofs and CompletionStorage claim settlement',
        source: sourceFor('process_settlement-03'),
        async run() {
            const handle = settleClosureWithoutReceipt({runtime, proof: {...proof, proofClass: 'surviving_eh_handle', receivedVia: 'local_observation'}});
            assert.equal(handle.ok, true);
            assert.equal(handle.reservationHeld, false);
            assert.equal(handle.receiptRequired, false);
            const fullBoot = settleClosureWithoutReceipt({
                runtime,
                proof: {
                    proofClass: 'full_boot_changed',
                    trusted: true,
                    boot: {oldBootId: 'old', currentBootId: 'new', hostAuthority: 'host-1', namespace: 'session-1'},
                    coverage: {scope: 'full_host_boot'},
                    receivedVia: 'local_observation',
                    binding,
                },
            });
            assert.equal(fullBoot.ok, true);
            const withReceipt = settleClosureWithoutReceipt({runtime, proof: {...proof, proofClass: 'surviving_eh_handle'}, receiptExists: true});
            assert.equal(withReceipt.ackRequired, true);
            assert.equal(withReceipt.existingReceiptStillNeedsAck, true);
            const storage = openStorage();
            storage.writeClaim({schemaVersion: 1, runtimeId: 'runtime-1', stage: 'active'});
            assert.ok(storage.usage().pendingClaimBytes > 0);
            storage.settleClaim('runtime-1', {proofClass: 'surviving_eh_handle', predicateId: 'ActiveProcessesZero'});
            assert.equal(storage.usage().pendingClaimBytes, 0);
            return {handleClosed: true, fullBootClosed: true, receiptRequired: false, receiptAckRequired: true, claimObligationClosed: true};
        },
    },
    {
        id: 'process_settlement-04',
        expected: 'both-holder loss/Fast Startup without admitted backend remain cleanup_unknown with held reservation',
        method: 'real Store admitCompletionProof with fast_startup and failed proof branches',
        source: sourceFor('process_settlement-04'),
        async run() {
            const {store} = await openStore();
            const fast = await admitCompletionProof({store, runtime, proof, scenario: 'fast_startup'});
            assert.equal(fast.ok, false);
            assert.equal(fast.state, 'cleanup_unknown');
            assert.equal(fast.reservationHeld, true);
            assert.equal(store.allEvents().some((e) => e.event.type === 'completion_accepted'), false);
            const bothLost = await admitCompletionProof({store, runtime, proof: {...proof, activeProcesses: null}});
            assert.equal(bothLost.ok, false);
            assert.equal(bothLost.reservationHeld, true);
            const fastReason = fast.reasonCode;
            await store.close();
            return {fastStartup: fastReason, bothLostReason: bothLost.reasonCode, reservationHeld: true, noCompletionAccepted: true};
        },
    },
    {
        id: 'process_settlement-05',
        expected: 'late size fault does not revoke valid durable completion; uncovered scope needs independent sufficient proof',
        method: 'applyLateSizeFault with durable completion, oversized envelope and coverage mismatch',
        source: sourceFor('process_settlement-05'),
        async run() {
            const durable = {decision: 'dead_confirmed', deadConfirmed: true};
            const sizeFault = applyLateSizeFault({
                durableCompletion: durable,
                envelope: {declaredBounds: {maxEncodedBytes: 32, artifactCapBytes: 67108864}, padding: 'x'.repeat(200)},
            });
            assert.equal(sizeFault.durableCompletionPreserved, true);
            assert.equal(sizeFault.decision, 'dead_confirmed');
            assert.equal(sizeFault.reasonCode, 'PROOF_BOUND_EXCEEDED');
            const uncovered = applyLateSizeFault({durableCompletion: durable, envelope: {declaredBounds: {maxEncodedBytes: 8192, artifactCapBytes: 67108864}}, uncoveredScope: true, independentProof: false});
            assert.equal(uncovered.durableCompletionPreserved, true);
            assert.equal(uncovered.reasonCode, 'COVERAGE_MISMATCH');
            assert.equal(uncovered.requiresIndependentProof, true);
            const independent = applyLateSizeFault({durableCompletion: durable, envelope: {declaredBounds: {maxEncodedBytes: 8192, artifactCapBytes: 67108864}}, uncoveredScope: true, independentProof: true});
            assert.equal(independent.retirementState, 'ready');
            return {sizeFaultPreserved: true, sizeCode: sizeFault.reasonCode, uncoveredCode: uncovered.reasonCode, independentState: independent.retirementState};
        },
    },
    {
        id: 'process_settlement-06',
        expected: 'delete/quarantine/ENOSPC/slow-provider faults preserve source and obligations and create no new root',
        method: 'attemptSessionDeletion with non-admitted settlement and storage faults',
        source: sourceFor('process_settlement-06'),
        async run() {
            const base = freshDir('delete');
            const results = [];
            for (const fault of [null, {code: 'ENOSPC'}, {code: 'SLOW_PROVIDER'}]) {
                const sessionDir = path.join(base, `session-${fault?.code ?? 'ok'}`);
                mkdirSync(sessionDir, {recursive: true});
                writeFileSync(path.join(sessionDir, 'meta.json'), '{}');
                const providerRoot = path.join(base, `provider-${fault?.code ?? 'ok'}`, 'v1');
                const unknown = attemptSessionDeletion({sessionDir, settlement: {deadConfirmed: false, reasonCode: 'BOTH_HOLDERS_LOST'}, fault, providerRootDir: providerRoot});
                assert.equal(unknown.ok, false);
                assert.equal(unknown.sourcePreserved, true);
                assert.equal(unknown.obligationsPreserved, true);
                assert.equal(unknown.newProviderRootCreated, false);
                assert.equal(existsSync(sessionDir), true);
                const deleted = attemptSessionDeletion({sessionDir, settlement: {deadConfirmed: true}, providerRootDir: providerRoot});
                assert.equal(deleted.ok, true);
                assert.equal(deleted.sourceDeleted, true);
                assert.equal(existsSync(providerRoot), false);
                results.push({fault: fault?.code ?? null, nonAdmittedSourcePreserved: true, nonAdmittedObligationsPreserved: true, newRootCreated: false, eventualDeleted: true});
            }
            return {cases: results};
        },
    },
    {
        id: 'process_settlement-07',
        expected: 'slot, obligation and deleted bytes are separate; maintenance reports unresolved state',
        method: 'buildSettlementAccounting combinations and buildMaintenanceView unresolved exposure',
        source: sourceFor('process_settlement-07'),
        async run() {
            const partial = buildSettlementAccounting({canonicalSlotReleased: true, lifecycleObligationClosed: false, bytesDeleted: 0, cleanupStatus: 'clean'});
            assert.equal(partial.canonicalSlotReleased, true);
            assert.equal(partial.lifecycleObligationClosed, false);
            assert.equal(partial.bytesActuallyDeleted, 0);
            assert.equal(partial.unresolved, true);
            const view = buildMaintenanceView({sessionRows: [], aggregateBytes: 0, settlement: partial});
            assert.equal(view.settlement.unresolved, true);
            assert.equal(view.unresolvedSettlementVisible, true);
            const complete = buildSettlementAccounting({canonicalSlotReleased: true, lifecycleObligationClosed: true, bytesDeleted: 1234, cleanupStatus: 'clean'});
            assert.equal(complete.unresolved, false);
            const bytesOnly = buildSettlementAccounting({canonicalSlotReleased: true, lifecycleObligationClosed: true, bytesDeleted: 1, cleanupStatus: 'cleanup_unknown', reasonCode: 'BYTES_RETAINED'});
            assert.equal(bytesOnly.unresolved, true);
            assert.equal(bytesOnly.bytesActuallyDeleted, 1);
            return {partialUnresolved: true, slotReleased: true, obligationClosed: false, maintenanceVisible: true, completeUnresolved: false, bytesReportedSeparately: 1};
        },
    },
];
for (const spec of caseSpecs) spec.source = {...sourceOf([SETTLE, COMPLETION, STORE, STORAGE, MAINT]), id: spec.id, method: spec.source.method ?? 'settlement API probe'};
if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`process-settlement --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    for (const spec of caseSpecs) if (!spec.expected) spec.expected = 'settlement case expected';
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
