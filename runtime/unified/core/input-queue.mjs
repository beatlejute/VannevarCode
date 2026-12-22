// Canonical single-input queue lifecycle for P06.

import {randomUUID} from 'node:crypto';
import {QUEUE_MAX_BYTES, QUEUE_MAX_ENTRIES, canonicalJson} from '../contracts/index.mjs';

export const INPUT_QUEUE_SCHEMA_VERSION = 1;

function sameRef(a, b) {
    return Boolean(a && b && a.journalId === b.journalId && a.journalGenerationId === b.journalGenerationId && a.seq === b.seq);
}

export class InputQueue {
    #items = new Map();
    #attempts = new Map();
    #order = [];
    #admissionBytes = new Map();
    #usage = new Map();
    #queueSeq = 0;

    constructor({maxEntries = QUEUE_MAX_ENTRIES, maxBytes = QUEUE_MAX_BYTES} = {}) {
        this.maxEntries = maxEntries;
        this.maxBytes = maxBytes;
    }

    get usage() {
        const active = [...this.#items.values()].filter((i) => ['queued', 'in_flight', 'delivery_unknown'].includes(i.state));
        const bytes = active.reduce((sum, item) => sum + (this.#admissionBytes.get(item.inputId) ?? 0), 0);
        return {entries: active.length, bytes};
    }

    list() {
        return this.#order.map((id) => this.#items.get(id)).filter(Boolean).map((item) => ({...item}));
    }

    getItem(inputId) {
        const item = this.#items.get(inputId);
        return item ? {...item} : null;
    }

    getAttempt(attemptId) {
        const attempt = this.#attempts.get(attemptId);
        return attempt ? {...attempt} : null;
    }

    acceptInput({inputId = randomUUID(), text, source = 'ui', selection = null, attachments = [], eventRef} = {}) {
        if (!eventRef) return {ok: false, code: 'EVENT_REF_REQUIRED'};
        if (this.#items.has(inputId)) return {ok: false, code: 'INPUT_EXISTS'};
        const admission = {inputId, source, selection, text, attachmentRefs: attachments.map((a) => a?.ref ?? a)};
        const bytes = Buffer.byteLength(canonicalJson(admission), 'utf8');
        const usage = this.usage;
        if (usage.entries + 1 > this.maxEntries) return {ok: false, code: 'QUEUE_FULL', reason: 'ENTRIES'};
        if (usage.bytes + bytes > this.maxBytes) return {ok: false, code: 'QUEUE_FULL', reason: 'BYTES'};
        const item = {
            schemaVersion: INPUT_QUEUE_SCHEMA_VERSION,
            inputId,
            source,
            text,
            selection,
            attachmentRefs: admission.attachmentRefs,
            state: 'queued',
            currentAttemptId: null,
            stateRevision: eventRef,
            queueSeq: ++this.#queueSeq,
            admissionBytes: bytes,
            historicalContextIncluded: false,
        };
        this.#items.set(inputId, item);
        this.#admissionBytes.set(inputId, bytes);
        this.#order.push(inputId);
        return {ok: true, item: {...item}};
    }

    planAttempt({
        inputId,
        attemptId = randomUUID(),
        runtimeId,
        generation = 1,
        runId,
        kind = 'prompt',
        expectedCurrentAttemptId = null,
        expectedStateRevision,
        eventRef,
    } = {}) {
        if (!eventRef) return {ok: false, code: 'EVENT_REF_REQUIRED'};
        if (kind !== 'prompt' && kind !== 'native_continue') return {ok: false, code: 'INVALID_DELIVERY_KIND'};
        if (kind === 'native_continue') {
            const attempt = {attemptId, kind, queueItemRef: null, runtimeId, generation, runId, state: 'planned', superseded: false};
            this.#attempts.set(attemptId, attempt);
            return {ok: true, kind, queueItemRef: null, attempt};
        }
        const item = this.#items.get(inputId);
        if (!item) return {ok: false, code: 'INPUT_UNKNOWN'};
        if (!sameRef(item.stateRevision, expectedStateRevision)) return {ok: false, code: 'CAS_CONFLICT', reason: 'STATE_REVISION_STALE'};
        if (item.currentAttemptId !== expectedCurrentAttemptId) return {ok: false, code: 'CAS_CONFLICT', reason: 'CURRENT_ATTEMPT_STALE'};
        if (item.state !== 'queued') return {ok: false, code: 'CAS_CONFLICT', reason: `STATE_${item.state.toUpperCase()}`};
        const liveAttempts = [...this.#attempts.values()].filter((a) => !a.superseded && ['planned', 'in_flight'].includes(a.state) && a.queueItemRef?.inputId === inputId);
        if (liveAttempts.length > 0) return {ok: false, code: 'CAS_CONFLICT', reason: 'ACTIVE_ATTEMPT_EXISTS'};
        item.state = 'in_flight';
        item.currentAttemptId = attemptId;
        item.stateRevision = eventRef;
        const attempt = {
            attemptId,
            kind,
            queueItemRef: eventRef,
            inputId,
            runtimeId,
            generation,
            runId,
            state: 'planned',
            superseded: false,
            retryOfAttemptId: null,
        };
        this.#attempts.set(attemptId, attempt);
        return {ok: true, kind, queueItemRef: eventRef, sourceRefs: [eventRef], singleInputCardinality: 1, attempt: {...attempt}};
    }

    recordReceipt({attemptId, runtimeId, generation, kind = 'write', flushed = false, predicateValid = false, eventRef} = {}) {
        const attempt = this.#attempts.get(attemptId);
        if (!attempt) return {ok: false, changed: false, code: 'UNKNOWN_ATTEMPT'};
        if (attempt.runtimeId !== runtimeId || (generation !== undefined && attempt.generation !== generation)) {
            return {ok: false, changed: false, code: 'STALE_ATTEMPT_BINDING'};
        }
        if (!predicateValid || flushed !== true || kind !== 'native_acceptance') {
            return {ok: false, changed: false, code: kind === 'native_acceptance' && !flushed ? 'RECEIPT_NOT_FLUSHED' : 'PREDICATE_NOT_SATISFIED'};
        }
        if (attempt.kind === 'native_continue') {
            attempt.state = 'delivered';
            return {ok: true, changed: true, itemState: null, attemptState: 'delivered'};
        }
        const item = this.#items.get(attempt.inputId);
        if (!item) return {ok: false, changed: false, code: 'INPUT_UNKNOWN'};
        if (item.currentAttemptId !== attemptId) return {ok: false, changed: false, code: 'STALE_ATTEMPT_BINDING'};
        attempt.state = 'delivered';
        item.state = 'delivered';
        item.stateRevision = eventRef ?? item.stateRevision;
        this.#admissionBytes.delete(item.inputId);
        return {ok: true, changed: true, itemState: 'delivered', attemptState: 'delivered', receiptRef: eventRef ?? null};
    }

    markUnknownAttempt({attemptId, runtimeId, generation} = {}) {
        const attempt = this.#attempts.get(attemptId);
        if (!attempt || attempt.runtimeId !== runtimeId || attempt.generation !== generation) return {ok: false, code: 'STALE_ATTEMPT_BINDING'};
        const item = this.#items.get(attempt.inputId);
        if (item && item.currentAttemptId === attemptId) {
            item.state = 'delivery_unknown';
            this.#admissionBytes.set(item.inputId, this.#admissionBytes.get(item.inputId) ?? item.admissionBytes);
        }
        return {ok: true, itemState: item?.state ?? null, replayDelivered: false};
    }

    retry({inputId, expectedCurrentAttemptId, expectedStateRevision, newAttemptId = randomUUID(), newRuntimeId, eventRef} = {}) {
        const item = this.#items.get(inputId);
        if (!item) return {ok: false, code: 'INPUT_UNKNOWN'};
        if (!sameRef(item.stateRevision, expectedStateRevision)) return {ok: false, code: 'CAS_CONFLICT'};
        if (item.currentAttemptId !== expectedCurrentAttemptId) return {ok: false, code: 'CAS_CONFLICT'};
        if (item.state !== 'delivery_unknown') return {ok: false, code: 'CAS_CONFLICT', reason: 'RETRY_ONLY_FROM_UNKNOWN'};
        const previous = this.#attempts.get(expectedCurrentAttemptId);
        if (previous) {
            previous.superseded = true;
            previous.supersededByAttemptId = newAttemptId;
        }
        const attempt = {
            attemptId: newAttemptId,
            kind: 'prompt',
            runtimeId: newRuntimeId,
            generation: 1,
            runId: `retry-run-${newAttemptId}`,
            state: 'planned',
            superseded: false,
            retryOfAttemptId: expectedCurrentAttemptId,
            inputId,
            canonicalMessageCount: 1,
            observedUsage: {inputTokens: 0, outputTokens: 0},
        };
        this.#attempts.set(newAttemptId, attempt);
        item.state = 'queued';
        item.currentAttemptId = newAttemptId;
        item.stateRevision = eventRef;
        return {
            ok: true,
            item: {...item},
            attempt: {...attempt},
            inputId,
            singleCanonicalUserMessage: true,
            oldAttemptSuperseded: true,
            newRuntimeIdentity: newRuntimeId !== previous?.runtimeId,
        };
    }

    bulkDecline({targets = [], operationId = randomUUID(), eventRef} = {}) {
        if (!eventRef) return {ok: false, code: 'EVENT_REF_REQUIRED'};
        const applied = [];
        const skipped = [];
        for (const target of targets) {
            const item = this.#items.get(target.inputId);
            if (!item) {
                skipped.push({inputId: target.inputId, reason: 'UNKNOWN_INPUT'});
                continue;
            }
            if (!sameRef(item.stateRevision, target.expectedStateRevision)) {
                skipped.push({inputId: target.inputId, reason: 'CAS_CONFLICT'});
                continue;
            }
            if (item.currentAttemptId !== target.expectedCurrentAttemptId) {
                skipped.push({inputId: target.inputId, reason: 'CAS_CONFLICT'});
                continue;
            }
            if (item.state === 'in_flight') {
                skipped.push({inputId: target.inputId, reason: 'IN_FLIGHT_NOT_ELIGIBLE'});
                continue;
            }
            if (item.state === 'user_declined' || item.state === 'delivered') {
                skipped.push({inputId: target.inputId, reason: 'ALREADY_TERMINAL'});
                continue;
            }
            if (item.state !== 'queued' && item.state !== 'delivery_unknown') {
                skipped.push({inputId: target.inputId, reason: 'INELIGIBLE_STATE'});
                continue;
            }
            item.state = 'user_declined';
            item.stateRevision = eventRef;
            this.#admissionBytes.delete(inputIdOr(item));
            applied.push(target.inputId);
        }
        return {ok: true, operationId, applied, skipped, batchUpdated: applied.length, idempotentRepeat: applied.length === 0 && skipped.every((s) => s.reason === 'ALREADY_TERMINAL')};
    }

    cancelInputBeforeDispatch({inputId, expectedStateRevision, eventRef} = {}) {
        const item = this.#items.get(inputId);
        if (!item) return {ok: false, code: 'INPUT_UNKNOWN'};
        if (!sameRef(item.stateRevision, expectedStateRevision)) return {ok: false, code: 'CAS_CONFLICT'};
        if (item.state !== 'queued') return {ok: false, code: 'CANCEL_NOT_APPLICABLE', itemState: item.state, outcome: item.state === 'delivered' ? 'delivered_abandoned' : item.state};
        item.state = 'user_declined';
        item.stateRevision = eventRef;
        this.#admissionBytes.delete(item.inputId);
        return {ok: true, outcome: 'cancelled_input', itemState: item.state};
    }

    markDeliveredAbandoned({inputId, attemptId} = {}) {
        const item = this.#items.get(inputId);
        if (!item) return {ok: false, code: 'INPUT_UNKNOWN'};
        if (item.state !== 'delivered' || item.currentAttemptId !== attemptId) return {ok: false, code: 'NOT_DELIVERED_IN_FLIGHT'};
        return {ok: true, outcome: 'delivered_abandoned', itemState: 'delivered', stateRevision: item.stateRevision, retryEligible: false};
    }
}

function inputIdOr(item) {
    return item.inputId;
}
