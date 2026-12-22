import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {openSessionStore} from '../../runtime/unified/core/store.mjs';
import {
    admitCompletionProof,
    applyLateSizeFault,
    attemptSessionDeletion,
    buildSettlementAccounting,
    settleClosureWithoutReceipt,
    settleReceipt,
} from '../../runtime/unified/core/settlement.mjs';
import {buildMaintenanceView} from '../../runtime/unified/core/maintenance.mjs';
import {openProviderControl} from '../../runtime/unified/services/provider-control.mjs';
import {CompletionStorage} from '../../runtime/unified/services/receipt-storage.mjs';
import {getWinLocksProvider} from '../../runtime/unified/services/win-locks.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'process_settlement_AUTO';
const SETTLE = 'runtime/unified/core/settlement.mjs';
const COMPLETION = 'runtime/unified/services/completion.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const STORAGE = 'runtime/unified/services/receipt-storage.mjs';
const MAINT = 'runtime/unified/core/maintenance.mjs';
const SELF = 'test/unified/process-settlement.test.mjs';
const SOURCE_PATHS = [SETTLE, COMPLETION, STORE, STORAGE, MAINT, SELF];
const source = () => sourceOf([SETTLE, COMPLETION, STORE, STORAGE, MAINT, SELF]);
const isolation = createIsolatedRoot('process-settlement-auto');
const cases = [];
let seq = 0;
const binding = {
    runtimeId: 'rt',
    launchRef: {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 1},
    ownerId: 'owner',
    hostAuthority: 'host',
    namespace: 'ns',
    launchReservationId: 'res',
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
    const root = path.join(isolation.root, `store-${++seq}`);
    mkdirSync(root, {recursive: true});
    const opened = await openSessionStore({root, workspaceScopeId: 'scope', logicalSessionId: 'session', writable: true});
    assert.equal(opened.ok, true);
    return opened.store;
}
function openStorage() {
    const root = path.join(isolation.root, `provider-${++seq}`);
    mkdirSync(root, {recursive: true});
    const control = openProviderControl({globalStorageDir: root, hostAuthority: 'h', installBinding: 'i', canonicalGuard: {status: 'fresh'}});
    assert.equal(control.ok, true);
    return new CompletionStorage({control: control.control, lockProvider: getWinLocksProvider().provider});
}

windowsTest('process_settlement_AUTO-01 EH-only crash requires durable Store proof; ledger alone insufficient', async () => {
    await recordCase(cases, {
        id: 'process_settlement_AUTO-01',
        expected: 'ledger-only proof refused; real Store acceptance releases reservation',
        method: 'admitCompletionProof with ledgerOnly false/true on real Store',
        source: source(),
        async run() {
            const store = await openStore();
            const ledger = await admitCompletionProof({store, runtime, proof, ledgerOnly: true});
            assert.equal(ledger.ok, false);
            assert.equal(ledger.reasonCode, 'FIXTURE_LEDGER_ONLY');
            assert.equal(ledger.reservationHeld, true);
            const admitted = await admitCompletionProof({store, runtime, proof});
            assert.equal(admitted.ok, true);
            assert.equal(admitted.acceptedInStore, true);
            assert.equal(admitted.reservationHeld, false);
            assert.equal(store.allEvents().filter((e) => e.event.type === 'completion_accepted').length, 1);
            await store.close();
            return {ledgerHeld: true, acceptedInStore: true, reservationHeld: false, storeEventCount: 1};
        },
    });
});

windowsTest('process_settlement_AUTO-02 receipt commit/ACK loss and replay are idempotent', async () => {
    await recordCase(cases, {
        id: 'process_settlement_AUTO-02',
        expected: 'flush loss holds; ACK loss commits acceptance; replay publishes ACK without second acceptance',
        method: 'settleReceipt with beforeCommit/beforeAck faults and replay',
        source: source(),
        async run() {
            const store = await openStore();
            const storage = openStorage();
            const receipt = {schemaVersion: 1, receiptId: 'r1', ...proof};
            const flushLost = await settleReceipt({store, storage, runtime, guardianInstanceId: 'g', runtimeId: 'rt', receipt, hooks: {beforeCommit() {
                throw Object.assign(new Error('lost'), {code: 'FLUSH_LOST'});
            }}});
            assert.equal(flushLost.ok, false);
            assert.equal(flushLost.reservationHeld, true);
            const ackLost = await settleReceipt({store, storage, runtime, guardianInstanceId: 'g', runtimeId: 'rt', receipt, hooks: {beforeAck() {
                throw Object.assign(new Error('ack'), {code: 'ACK_LOST'});
            }}});
            assert.equal(ackLost.ok, true);
            assert.equal(ackLost.state, 'committed_ack_pending');
            assert.equal(ackLost.ackPublished, false);
            const replay = await settleReceipt({store, storage, runtime, guardianInstanceId: 'g', runtimeId: 'rt', receipt});
            assert.equal(replay.alreadyAccepted, true);
            assert.equal(replay.ackPublished, true);
            assert.equal(store.allEvents().filter((e) => e.event.type === 'receipt_accepted').length, 1);
            const missing = await settleReceipt({store, storage, runtime, guardianInstanceId: 'g', runtimeId: 'rt', receipt: null});
            assert.equal(missing.fabricatedProof, false);
            await store.close();
            return {flushLostHeld: true, ackPending: true, replayAck: true, oneAcceptance: true};
        },
    });
});

windowsTest('process_settlement_AUTO-03 closure proofs release claims; existing receipt still needs ACK', async () => {
    await recordCase(cases, {
        id: 'process_settlement_AUTO-03',
        expected: 'surviving handle/full-boot closure requires no receipt; receipt presence sets ackRequired',
        method: 'settleClosureWithoutReceipt and CompletionStorage claim settlement',
        source: source(),
        run() {
            const handle = settleClosureWithoutReceipt({runtime, proof: {...proof, proofClass: 'surviving_eh_handle', receivedVia: 'local_observation'}});
            assert.equal(handle.ok, true);
            assert.equal(handle.receiptRequired, false);
            const boot = settleClosureWithoutReceipt({runtime, proof: {proofClass: 'full_boot_changed', trusted: true, boot: {oldBootId: 'a', currentBootId: 'b', hostAuthority: 'host', namespace: 'ns'}, coverage: {scope: 'full_host_boot'}, receivedVia: 'local_observation', binding}});
            assert.equal(boot.ok, true);
            const withReceipt = settleClosureWithoutReceipt({runtime, proof: {...proof, proofClass: 'surviving_eh_handle'}, receiptExists: true});
            assert.equal(withReceipt.ackRequired, true);
            const storage = openStorage();
            storage.writeClaim({schemaVersion: 1, runtimeId: 'rt', stage: 'active'});
            storage.settleClaim('rt', {proofClass: 'surviving_eh_handle'});
            assert.equal(storage.usage().pendingClaimBytes, 0);
            return {handleOk: true, bootOk: true, receiptRequired: false, ackRequired: true, claimClosed: true};
        },
    });
});

windowsTest('process_settlement_AUTO-04 both-holder loss/Fast Startup remain cleanup_unknown with held reservation', async () => {
    await recordCase(cases, {
        id: 'process_settlement_AUTO-04',
        expected: 'fast_startup and both-holders-lost proofs cannot admit completion or release reservation',
        method: 'admitCompletionProof denial branches on real Store',
        source: source(),
        async run() {
            const store = await openStore();
            const fast = await admitCompletionProof({store, runtime, proof, scenario: 'fast_startup'});
            assert.equal(fast.ok, false);
            assert.equal(fast.state, 'cleanup_unknown');
            assert.equal(fast.reservationHeld, true);
            const both = await admitCompletionProof({store, runtime, proof: {...proof, activeProcesses: null}});
            assert.equal(both.ok, false);
            assert.equal(both.reservationHeld, true);
            assert.equal(store.allEvents().some((e) => e.event.type === 'completion_accepted'), false);
            await store.close();
            return {fastState: fast.state, bothState: both.state, reservationHeld: true, acceptedEvents: 0};
        },
    });
});

test('process_settlement_AUTO-05 late size fault preserves durable completion; uncovered scope needs independent proof', async () => {
    await recordCase(cases, {
        id: 'process_settlement_AUTO-05',
        expected: 'PROOF_BOUND_EXCEEDED keeps dead_confirmed; uncovered scope returns COVERAGE_MISMATCH until independent proof',
        method: 'applyLateSizeFault matrix',
        source: source(),
        run() {
            const durable = {decision: 'dead_confirmed', deadConfirmed: true};
            const bound = applyLateSizeFault({durableCompletion: durable, envelope: {declaredBounds: {maxEncodedBytes: 10, artifactCapBytes: 100}, padding: 'x'.repeat(50)}});
            assert.equal(bound.durableCompletionPreserved, true);
            assert.equal(bound.reasonCode, 'PROOF_BOUND_EXCEEDED');
            const uncovered = applyLateSizeFault({durableCompletion: durable, envelope: {declaredBounds: {maxEncodedBytes: 8192, artifactCapBytes: 100}}, uncoveredScope: true});
            assert.equal(uncovered.reasonCode, 'COVERAGE_MISMATCH');
            assert.equal(uncovered.requiresIndependentProof, true);
            const independent = applyLateSizeFault({durableCompletion: durable, envelope: {declaredBounds: {maxEncodedBytes: 8192, artifactCapBytes: 100}}, uncoveredScope: true, independentProof: true});
            assert.equal(independent.retirementState, 'ready');
            return {boundPreserved: true, boundReason: bound.reasonCode, uncoveredReason: uncovered.reasonCode, independentState: independent.retirementState};
        },
    });
});

test('process_settlement_AUTO-06 delete/quarantine/ENOSPC/slow storage keep source/obligations and no new root', async () => {
    await recordCase(cases, {
        id: 'process_settlement_AUTO-06',
        expected: 'non-admitted settlement and provider storage faults preserve source, create no root; only admitted clean delete removes source',
        method: 'attemptSessionDeletion across no-proof/ENOSPC/SLOW_PROVIDER/admitted cases',
        source: source(),
        run() {
            const base = path.join(isolation.root, `del-${++seq}`);
            mkdirSync(base, {recursive: true});
            const out = [];
            for (const fault of [null, {code: 'ENOSPC'}, {code: 'SLOW_PROVIDER'}]) {
                const sessionDir = path.join(base, `s-${fault?.code ?? 'ok'}`);
                mkdirSync(sessionDir, {recursive: true});
                writeFileSync(path.join(sessionDir, 'meta.json'), '{}');
                const providerRoot = path.join(base, `p-${fault?.code ?? 'ok'}`, 'v1');
                const unknown = attemptSessionDeletion({sessionDir, settlement: {deadConfirmed: false}, fault, providerRootDir: providerRoot});
                assert.equal(unknown.sourcePreserved, true);
                assert.equal(unknown.obligationsPreserved, true);
                assert.equal(unknown.newProviderRootCreated, false);
                const deleted = attemptSessionDeletion({sessionDir, settlement: {deadConfirmed: true}, providerRootDir: providerRoot});
                assert.equal(deleted.sourceDeleted, true);
                assert.equal(existsSync(providerRoot), false);
                out.push({fault: fault?.code ?? null, sourcePreserved: true, rootCreated: false, deletedOnAdmitted: true});
            }
            return {cases: out};
        },
    });
});

test('process_settlement_AUTO-07 slot/obligation/deleted bytes separate and maintenance shows unresolved', async () => {
    await recordCase(cases, {
        id: 'process_settlement_AUTO-07',
        expected: 'partial settlement is unresolved with separate flags; maintenance view exposes unresolved settlement',
        method: 'buildSettlementAccounting and buildMaintenanceView',
        source: source(),
        run() {
            const partial = buildSettlementAccounting({canonicalSlotReleased: true, lifecycleObligationClosed: false, bytesDeleted: 0, cleanupStatus: 'clean'});
            assert.equal(partial.canonicalSlotReleased, true);
            assert.equal(partial.lifecycleObligationClosed, false);
            assert.equal(partial.unresolved, true);
            const view = buildMaintenanceView({sessionRows: [], aggregateBytes: 0, settlement: partial});
            assert.equal(view.settlement.unresolved, true);
            assert.equal(view.unresolvedSettlementVisible, true);
            const complete = buildSettlementAccounting({canonicalSlotReleased: true, lifecycleObligationClosed: true, bytesDeleted: 77, cleanupStatus: 'clean'});
            assert.equal(complete.unresolved, false);
            assert.equal(complete.bytesActuallyDeleted, 77);
            return {partialUnresolved: true, flagsSeparate: true, maintenanceVisible: true, completeBytesDeleted: 77};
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
        conclusion: cases.length === 7 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
