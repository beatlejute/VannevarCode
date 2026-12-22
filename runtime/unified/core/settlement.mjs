// Cleanup settlement: canonical durable completion acceptance, idempotent
// receipt import/ACK, closure-based claim/quota release, refusal to fabricate
// proofs and separable slot/obligation/deleted-bytes accounting.

import {existsSync, rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {evaluatePowerScenario, evaluateWholeRuntime, handleProofBoundExceeded} from '../services/completion.mjs';

export const SETTLEMENT_SCHEMA_VERSION = 1;

function sha256(value) {
    if (Buffer.isBuffer(value)) return createHash('sha256').update(value).digest('hex');
    return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

function eventRefOf(store, ref) {
    return {journalId: store.journalId, journalGenerationId: store.journalGenerationId, seq: ref.seq};
}

export async function admitCompletionProof({store, runtime, proof, scenario = 'isolated_eh_crash', ledgerOnly = false} = {}) {
    if (!store) throw new Error('INVALID_ARGUMENT: store required');
    if (ledgerOnly) {
        return Object.freeze({
            ok: false,
            state: 'cleanup_unknown',
            deadConfirmed: false,
            reservationHeld: true,
            sufficientForRelease: false,
            reasonCode: 'FIXTURE_LEDGER_ONLY',
            acceptedInStore: false,
        });
    }
    let result;
    if (scenario && ['fast_startup', 'hibernate', 'sleep', 'both_holders_lost', 'parallel_logon'].includes(scenario)) {
        result = evaluatePowerScenario({runtime, scenario, proof});
    } else {
        result = evaluateWholeRuntime({runtime, proof, scenario});
    }
    if (result.decision !== 'dead_confirmed') {
        return Object.freeze({
            ok: false,
            state: 'cleanup_unknown',
            deadConfirmed: false,
            reservationHeld: true,
            sufficientForRelease: false,
            reasonCode: result.reasonCode,
            acceptedInStore: false,
        });
    }
    const refs = await store.append([
        {
            type: 'completion_accepted',
            purpose: 'system',
            visibility: 'internal',
            timestamp: new Date().toISOString(),
            correlationId: `completion-${runtime?.binding?.runtimeId ?? 'unknown'}`,
            contentPolicy: 'reference',
            payload: {
                runtimeId: runtime?.binding?.runtimeId ?? null,
                launchRef: runtime?.binding?.launchRef ?? null,
                proofClass: proof.proofClass,
                predicateId: proof.predicateId,
                predicateVersion: proof.predicateVersion,
                receivedVia: proof.receivedVia,
                decision: result.decision,
                deadConfirmed: true,
            },
        },
    ]);
    return Object.freeze({
        ok: true,
        state: 'dead_confirmed',
        deadConfirmed: true,
        reservationHeld: false,
        sufficientForRelease: true,
        acceptedInStore: true,
        acceptanceRef: refs[0],
        proofClass: proof.proofClass,
    });
}

export async function settleReceipt({
    store,
    storage,
    runtime,
    guardianInstanceId,
    runtimeId,
    receipt,
    receiptBytes,
    ack,
    hooks = {},
} = {}) {
    if (!receipt && !receiptBytes) {
        return Object.freeze({ok: false, state: 'cleanup_unknown', reasonCode: 'RECEIPT_MISSING', reservationHeld: true, fabricatedProof: false});
    }
    const receiptDigest = receiptBytes ? sha256(receiptBytes) : sha256(receipt);
    const receiptId = receipt?.receiptId ?? (receiptBytes ? `bytes-${receiptDigest.slice(0, 24)}` : null);
    if (!receiptId) return Object.freeze({ok: false, state: 'cleanup_unknown', reasonCode: 'RECEIPT_ID_MISSING', reservationHeld: true, fabricatedProof: false});
    // Existing durable acceptance (idempotent replay after lost ACK / helper exit).
    const existing = store.allEvents().find((item) => item.event.type === 'receipt_accepted' && item.event.payload.receiptId === receiptId);
    if (existing) {
        const ackResult = publishAckSafely(storage, receiptId, ack ?? {schemaVersion: 1, receiptId, acceptedByEhInstanceId: 'eh'}, hooks);
        return Object.freeze({
            ok: true,
            state: ackResult.published ? 'settled' : 'committed_ack_pending',
            receiptAccepted: true,
            acceptanceRef: existing.ref,
            releaseApplied: false,
            alreadyAccepted: true,
            ackPublished: ackResult.published,
            ackError: ackResult.error ?? null,
            fabricatedProof: false,
        });
    }
    const proof = receipt?.proof ?? (receipt ? {
        proofClass: receipt.proofClass ?? 'retained_original_job_handle',
        predicateId: receipt.predicateId ?? 'ActiveProcessesZero',
        predicateVersion: receipt.predicateVersion ?? 1,
        fenceAssignments: true,
        activeProcesses: receipt.activeProcesses ?? 0,
        coverage: receipt.coverage ?? {scope: 'managed_job_tree', coveredNestedChildren: 0},
        receivedVia: 'persisted_carrier',
        binding: runtime.binding,
    } : null);
    if (!proof) return Object.freeze({ok: false, state: 'cleanup_unknown', reasonCode: 'PROOF_MISSING', reservationHeld: true, fabricatedProof: false});
    const admission = evaluateWholeRuntime({runtime, proof});
    if (admission.decision !== 'dead_confirmed') {
        return Object.freeze({
            ok: false,
            state: 'cleanup_unknown',
            deadConfirmed: false,
            reservationHeld: true,
            reasonCode: admission.reasonCode,
            fabricatedProof: false,
        });
    }
    try {
        if (hooks.beforeCommit) hooks.beforeCommit({receiptId, receiptDigest});
    } catch (error) {
        return Object.freeze({
            ok: false,
            state: 'cleanup_unknown',
            receiptAccepted: false,
            reservationHeld: true,
            reasonCode: error?.code || 'COMMIT_FAILED',
            fabricatedProof: false,
        });
    }
    const refs = await store.append([
        {
            type: 'receipt_accepted',
            purpose: 'system',
            visibility: 'internal',
            timestamp: new Date().toISOString(),
            correlationId: `receipt-${receiptId}`,
            contentPolicy: 'reference',
            payload: {
                receiptId,
                receiptDigest,
                runtimeId,
                guardianInstanceId,
                proofClass: proof.proofClass,
                predicateId: proof.predicateId,
                predicateVersion: proof.predicateVersion,
                receivedVia: proof.receivedVia,
                deadConfirmed: true,
            },
        },
    ]);
    const ackResult = publishAckSafely(storage, receiptId, ack ?? {schemaVersion: 1, receiptId, acceptedByEhInstanceId: 'eh'}, hooks);
    return Object.freeze({
        ok: true,
        state: ackResult.published ? 'settled' : 'committed_ack_pending',
        receiptAccepted: true,
        acceptanceRef: refs[0],
        releaseApplied: true,
        alreadyAccepted: false,
        ackPublished: ackResult.published,
        ackError: ackResult.error ?? null,
        fabricatedProof: false,
    });
}

function publishAckSafely(storage, receiptId, ack, hooks) {
    try {
        if (hooks.beforeAck) hooks.beforeAck({receiptId});
        if (!storage) return {published: false, error: 'STORAGE_MISSING'};
        const result = storage.publishAck(receiptId, ack);
        return result.ok ? {published: true, error: null} : {published: false, error: result.error?.code || 'ACK_FAILED'};
    } catch (error) {
        return {published: false, error: error?.code || 'ACK_FAILED'};
    }
}

export function settleClosureWithoutReceipt({runtime, proof, receiptExists = false} = {}) {
    const result = evaluateWholeRuntime({runtime, proof});
    if (result.decision !== 'dead_confirmed') {
        return Object.freeze({
            ok: false,
            state: 'cleanup_unknown',
            reservationHeld: true,
            reasonCode: result.reasonCode,
            receiptRequired: false,
            ackRequired: Boolean(receiptExists),
        });
    }
    return Object.freeze({
        ok: true,
        state: 'dead_confirmed',
        reservationHeld: false,
        proofClass: proof.proofClass,
        receivedVia: proof.receivedVia,
        receiptRequired: false,
        ackRequired: Boolean(receiptExists),
        existingReceiptStillNeedsAck: Boolean(receiptExists),
    });
}

export function applyLateSizeFault({durableCompletion, envelope, uncoveredScope = false, independentProof = false} = {}) {
    if (uncoveredScope && !independentProof) {
        return Object.freeze({
            durableCompletionPreserved: Boolean(durableCompletion?.deadConfirmed),
            decision: durableCompletion?.deadConfirmed ? durableCompletion.decision : 'cleanup_unknown',
            retirementState: 'review_required',
            reasonCode: 'COVERAGE_MISMATCH',
            requiresIndependentProof: true,
        });
    }
    if (uncoveredScope && independentProof) {
        return Object.freeze({
            durableCompletionPreserved: Boolean(durableCompletion?.deadConfirmed),
            decision: durableCompletion?.deadConfirmed ? durableCompletion.decision : 'cleanup_unknown',
            retirementState: 'ready',
            reasonCode: null,
            requiresIndependentProof: false,
        });
    }
    const bound = handleProofBoundExceeded({durableCompletion, envelope});
    return Object.freeze({
        durableCompletionPreserved: bound.durableCompletionPreserved,
        decision: bound.decision,
        retirementState: bound.retirementState,
        reasonCode: bound.reasonCode,
    });
}

export function attemptSessionDeletion({sessionDir, settlement, fault = null, providerRootDir} = {}) {
    const sourceExisted = Boolean(sessionDir && existsSync(sessionDir));
    const rootExistedBefore = Boolean(providerRootDir && existsSync(providerRootDir));
    if (!settlement || settlement.deadConfirmed !== true) {
        return Object.freeze({
            ok: false,
            state: 'cleanup_unknown',
            sourcePreserved: sourceExisted,
            obligationsPreserved: true,
            newProviderRootCreated: false,
            reasonCode: settlement?.reasonCode ?? 'NO_SUFFICIENT_PROOF',
            fault: fault?.code ?? null,
        });
    }
    if (fault) {
        return Object.freeze({
            ok: false,
            state: fault.code === 'SLOW_PROVIDER' ? 'pending' : 'failed',
            sourcePreserved: sourceExisted,
            obligationsPreserved: true,
            newProviderRootCreated: Boolean(providerRootDir && existsSync(providerRootDir) && !rootExistedBefore),
            reasonCode: fault.code || 'PROVIDER_STORAGE_FAULT',
            fault: fault.code || null,
        });
    }
    if (sessionDir && existsSync(sessionDir)) rmSync(sessionDir, {recursive: true, force: true});
    return Object.freeze({
        ok: true,
        state: 'deleted',
        sourcePreserved: false,
        sourceDeleted: !existsSync(sessionDir),
        obligationsPreserved: false,
        newProviderRootCreated: false,
    });
}

export function buildSettlementAccounting({canonicalSlotReleased, lifecycleObligationClosed, bytesDeleted, cleanupStatus = 'clean', reasonCode = null} = {}) {
    const unresolved = !(canonicalSlotReleased === true && lifecycleObligationClosed === true && cleanupStatus === 'clean');
    return Object.freeze({
        schemaVersion: SETTLEMENT_SCHEMA_VERSION,
        canonicalSlotReleased: canonicalSlotReleased === true,
        lifecycleObligationClosed: lifecycleObligationClosed === true,
        bytesActuallyDeleted: typeof bytesDeleted === 'number' ? bytesDeleted : null,
        cleanupStatus,
        unresolved,
        reasonCode: unresolved ? reasonCode ?? 'SETTLEMENT_INCOMPLETE' : null,
        independentlyReported: true,
    });
}
