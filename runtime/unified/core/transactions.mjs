// Durable recovery helpers: serialized owner mutations with fencing,
// recovery classification (no automatic retry of unknown effects), verified
// prefix salvage to a separate branch and bounded Windows busy retries.

import {existsSync} from 'node:fs';
import path from 'node:path';
import {openSessionStore} from './store.mjs';

export const TRANSACTION_SCHEMA_VERSION = 1;
export const DEFAULT_WINDOWS_RETRY = Object.freeze({
    maxAttempts: 5,
    baseDelayMs: 10,
    maxDelayMs: 100,
    retryableCodes: Object.freeze([
        'EBUSY',
        'EPERM',
        'EACCES',
        'EIO',
        'ERROR_SHARING_VIOLATION',
        'ERROR_LOCK_VIOLATION',
    ]),
});

export class TransactionError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'TransactionError';
        this.code = code;
        this.detail = detail;
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSync(ms) {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
}

export class RecoveryCoordinator {
    #store;
    #queue = Promise.resolve();
    #fenced = false;

    constructor(store) {
        if (!store || typeof store.append !== 'function') {
            throw new TransactionError('INVALID_ARGUMENT', 'RecoveryCoordinator requires a SessionStore');
        }
        this.#store = store;
    }

    get store() {
        return this.#store;
    }

    recheck(expectedEpoch) {
        const writable = this.#store.writable === true;
        const closed = this.#store.closed === true;
        const ownerEpoch = this.#store.ownerEpoch;
        const epochMatches = expectedEpoch === undefined || ownerEpoch === expectedEpoch;
        const ok = writable && !closed && !this.#fenced && epochMatches;
        return Object.freeze({
            ok,
            writable,
            closed,
            ownerEpoch,
            expectedEpoch: expectedEpoch ?? null,
            epochMatches,
            fenced: this.#fenced,
        });
    }

    #assertActive(expectedEpoch) {
        const state = this.recheck(expectedEpoch);
        if (!state.ok) {
            throw new TransactionError('STORE_FENCED', 'mutation is not authorized by the current store owner', state);
        }
        return state;
    }

    #enqueue(operation) {
        const result = this.#queue.then(operation);
        this.#queue = result.catch(() => {});
        return result;
    }

    appendBatch(events, {expectedEpoch = this.#store.ownerEpoch} = {}) {
        return this.#enqueue(async () => {
            this.#assertActive(expectedEpoch);
            return this.#store.append(events);
        });
    }

    mutateAfterAwait({expectedEpoch = this.#store.ownerEpoch, awaitFn, buildEvents} = {}) {
        return this.#enqueue(async () => {
            this.#assertActive(expectedEpoch);
            if (typeof awaitFn === 'function') await awaitFn();
            // Store.writable and owner epoch are revalidated after every await.
            this.#assertActive(expectedEpoch);
            const events = typeof buildEvents === 'function' ? await buildEvents() : buildEvents;
            if (!Array.isArray(events) || events.length === 0) {
                throw new TransactionError('INVALID_ARGUMENT', 'buildEvents must produce a non-empty event array');
            }
            this.#assertActive(expectedEpoch);
            return this.#store.append(events);
        });
    }

    fence(reasonCode = 'OWNER_HANDOFF') {
        this.#fenced = true;
        return Object.freeze({fenced: true, reasonCode});
    }

    ready() {
        return this.#queue;
    }
}

function eventRefForStore(store, event) {
    return {journalId: store.journalId, journalGenerationId: store.journalGenerationId, seq: event.seq};
}

export function recoverSessionState(storeOrEvents) {
    const records =
        Array.isArray(storeOrEvents)
            ? storeOrEvents.map((item) =>
                  item && item.event ? item : {event: item, ref: null},
              )
            : storeOrEvents.allEvents();
    const pendingIntents = new Map();
    const settledOperations = new Set();
    const plannedAttempts = new Map();
    const witnesses = new Map();
    const receipts = new Map();
    const internalTypes = new Set(['journal_chunk_started', 'owner_acquired', 'salvage_provenance']);
    for (const record of records) {
        const {event, ref} = record;
        if (internalTypes.has(event.type)) continue;
        const payload = event.payload;
        if (event.type === 'tool_intent') {
            const operationId = payload?.operationId;
            if (typeof operationId === 'string') {
                pendingIntents.set(operationId, {
                    operationId,
                    eventRef: ref,
                    state: 'unknown',
                    autoRetry: false,
                });
            }
        } else if (event.type === 'tool_outcome') {
            const operationId = payload?.operationId;
            if (typeof operationId === 'string') {
                settledOperations.add(operationId);
                pendingIntents.delete(operationId);
            }
        } else if (event.type === 'delivery_attempt_planned') {
            const attemptId = payload?.attemptId;
            if (typeof attemptId === 'string') {
                plannedAttempts.set(attemptId, {
                    attemptId,
                    eventRef: ref,
                    state: 'unknown',
                    autoRetry: false,
                    notDispatchedWitnessRef: null,
                    receiptRef: null,
                });
            }
        } else if (event.type === 'dispatch_witness') {
            const attemptId = payload?.attemptId;
            if (
                typeof attemptId === 'string' &&
                payload?.witnessSource === 'durable_positive' &&
                payload?.noSendConfirmed === true &&
                ref &&
                Number.isSafeInteger(ref.seq)
            ) {
                witnesses.set(attemptId, {eventRef: ref, digest: payload?.witnessDigest ?? null});
            }
        } else if (event.type === 'delivery_receipt') {
            const attemptId = payload?.attemptId;
            if (typeof attemptId === 'string') receipts.set(attemptId, ref);
        }
    }
    const attempts = [...plannedAttempts.values()].map((attempt) => {
        const witness = witnesses.get(attempt.attemptId);
        if (witness) {
            return Object.freeze({
                ...attempt,
                state: 'not_dispatched',
                autoRetry: false,
                notDispatchedWitnessRef: witness.eventRef,
            });
        }
        const receipt = receipts.get(attempt.attemptId);
        if (receipt) {
            return Object.freeze({...attempt, state: 'delivered', autoRetry: false, receiptRef: receipt});
        }
        return Object.freeze({...attempt, state: 'unknown', autoRetry: false});
    });
    const unknownOperations = [...pendingIntents.values()].map((intent) => Object.freeze({...intent}));
    return Object.freeze({
        schemaVersion: TRANSACTION_SCHEMA_VERSION,
        unknownOperations,
        attempts,
        autoRetry: false,
        actions: [],
        recoveredAt: new Date().toISOString(),
    });
}

export async function salvageVerifiedPrefixToBranch({
    root,
    workspaceScopeId,
    sourceSessionId,
    targetSessionId,
    provider,
    writerHooks,
} = {}) {
    if (sourceSessionId === targetSessionId) {
        throw new TransactionError('INVALID_ARGUMENT', 'salvage target must be a separate branch session');
    }
    const sourceResult = await openSessionStore({
        root,
        workspaceScopeId,
        logicalSessionId: sourceSessionId,
        writable: false,
    });
    if (!sourceResult.ok) {
        throw new TransactionError('SALVAGE_SOURCE_INCOMPLETE', 'source session cannot provide a verified prefix', {
            reason: sourceResult.error?.code || 'SOURCE_UNAVAILABLE',
        });
    }
    const source = sourceResult.store;
    const sourceEvents = source.allEvents();
    if (!sourceEvents.some((item) => item.event.type === 'journal_chunk_started') || sourceEvents.length === 0) {
        throw new TransactionError('SALVAGE_SOURCE_INCOMPLETE', 'verified prefix has no anchored genesis events');
    }
    const targetDir = path.join(path.resolve(root), 'scopes', workspaceScopeId, 'sessions', targetSessionId);
    if (existsSync(targetDir)) {
        throw new TransactionError('TARGET_EXISTS', 'salvage target session already exists', {targetSessionId});
    }
    const copied = sourceEvents
        .filter((item) => !['journal_chunk_started', 'owner_acquired', 'salvage_provenance'].includes(item.event.type))
        .map(({event}) => event);
    const targetResult = await openSessionStore({
        root,
        workspaceScopeId,
        logicalSessionId: targetSessionId,
        writable: true,
        provider,
        writerHooks,
    });
    if (!targetResult.ok) {
        throw new TransactionError('SALVAGE_TARGET_UNAVAILABLE', 'cannot open new salvage branch for writing', {
            reason: targetResult.error?.code || 'TARGET_OPEN_FAILED',
        });
    }
    const target = targetResult.store;
    try {
        const oldRefs = [];
        if (copied.length > 0) {
            const cleanEvents = copied.map((event) => {
                const out = {
                    type: event.type,
                    purpose: event.purpose,
                    visibility: event.visibility,
                    timestamp: event.timestamp,
                    correlationId: event.correlationId,
                    contentPolicy: event.contentPolicy,
                    payload: event.payload,
                };
                for (const key of ['segmentId', 'runtimeId', 'engineId', 'adapterId', 'runId', 'agentId', 'operationId', 'causationId']) {
                    if (event[key] !== undefined) out[key] = event[key];
                }
                return out;
            });
            const refs = await target.append(cleanEvents);
            oldRefs.push(...refs);
        }
        const provenanceRefs = await target.append([
            {
                type: 'salvage_provenance',
                purpose: 'system',
                visibility: 'internal',
                timestamp: new Date().toISOString(),
                correlationId: `salvage-${target.journalId}`,
                contentPolicy: 'reference',
                payload: {
                    sourceLogicalSessionId: source.logicalSessionId,
                    sourceJournalId: source.journalId,
                    sourceJournalGenerationId: source.journalGenerationId,
                    sourceLastVerifiedSeq: source.nextSeq - 1,
                    sourceDiagnosis: source.diagnosis?.code ?? null,
                    copiedEventCount: cleanEventsCount(copied),
                    newBranch: true,
                    originalPreserved: true,
                },
            },
        ]);
        return Object.freeze({
            ok: true,
            targetLogicalSessionId: target.logicalSessionId,
            targetJournalId: target.journalId,
            targetJournalGenerationId: target.journalGenerationId,
            copiedEventCount: copied.length,
            copiedRefs: oldRefs,
            provenanceRef: provenanceRefs[0],
            sourceDiagnosis: source.diagnosis?.code ?? null,
            originalPreserved: true,
        });
    } finally {
        await target.close();
    }
}

function cleanEventsCount(copied) {
    return copied.length;
}

export function retryWindowsFileOperation(fn, options = {}) {
    const maxAttempts = options.maxAttempts ?? DEFAULT_WINDOWS_RETRY.maxAttempts;
    const baseDelayMs = options.baseDelayMs ?? DEFAULT_WINDOWS_RETRY.baseDelayMs;
    const maxDelayMs = options.maxDelayMs ?? DEFAULT_WINDOWS_RETRY.maxDelayMs;
    const retryable = new Set(options.retryableCodes ?? DEFAULT_WINDOWS_RETRY.retryableCodes);
    if (typeof fn !== 'function') throw new TransactionError('INVALID_ARGUMENT', 'retryWindowsFileOperation requires a function');
    const delays = [];
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const value = fn(attempt);
            return Object.freeze({ok: true, value, attempts: attempt, delays});
        } catch (error) {
            const code = error?.code || 'UNKNOWN';
            if (!retryable.has(code)) {
                return Object.freeze({
                    ok: false,
                    error: Object.freeze({code, retryable: false, attempts: attempt, lastCode: code}),
                    attempts: attempt,
                    delays,
                });
            }
            if (attempt === maxAttempts) {
                return Object.freeze({
                    ok: false,
                    error: Object.freeze({code: 'RESOURCE_BUSY', reason: code, retryable: true, attempts: attempt, lastCode: code}),
                    attempts: attempt,
                    delays,
                });
            }
            const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
            delays.push(delay);
            sleepSync(delay);
        }
    }
    return Object.freeze({ok: false, error: Object.freeze({code: 'RESOURCE_BUSY', retryable: true})});
}

// Export a promise-friendly sleep for callers that test delayed os-level retries.
export {sleep};
