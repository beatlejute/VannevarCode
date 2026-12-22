// Switch transaction: durable selection commit then activation, with explicit
// pre/post-commit failure paths, fencing and reload recovery.

import {randomUUID} from 'node:crypto';

export const SWITCH_SCHEMA_VERSION = 1;

export class SwitchTransaction {
    #store;
    #logicalSessionId;
    #logicalTabId;
    #selection;
    #state = 'idle';
    #runtime = null;
    #receipts = new Map();
    #hooks;
    #attempts = [];
    #events = [];

    constructor({store, logicalSessionId = 'session-1', logicalTabId = 'tab-1', initialSelection, selection, hooks} = {}) {
        this.#store = store ?? null;
        this.#logicalSessionId = logicalSessionId;
        this.#logicalTabId = logicalTabId;
        this.#selection = {...(selection ?? initialSelection ?? {engineId: 'anthropic/claude', providerProfileId: 'profile-1', modelId: 'model-1'})};
        this.#hooks = hooks ?? {};
    }

    get selection() {
        return {...this.#selection};
    }

    get state() {
        return this.#state;
    }

    get activeRuntime() {
        return this.#runtime ? {...this.#runtime} : null;
    }

    get canonicalEvents() {
        return [...this.#events];
    }

    toolCapableTargetActive() {
        return this.#state === 'activated' && this.#runtime?.toolCapable === true;
    }

    async appendEvent(event, refOverride) {
        const envelope = {
            type: event.type,
            purpose: event.purpose ?? 'system',
            visibility: event.visibility ?? 'internal',
            timestamp: new Date().toISOString(),
            correlationId: event.correlationId ?? randomUUID(),
            contentPolicy: 'reference',
            payload: event.payload ?? {},
        };
        this.#events.push({event: envelope, ref: refOverride ?? {journalId: 'memory', journalGenerationId: 'memory', seq: this.#events.length + 1}});
        if (this.#store) {
            const refs = await this.#store.append([envelope]);
            const ref = refs[0];
            this.#events[this.#events.length - 1].ref = ref;
            return ref;
        }
        return this.#events[this.#events.length - 1].ref;
    }

    async commitSelection({selection, hooks = {}} = {}) {
        const next = selection ?? this.#selection;
        let commitRef;
        try {
            if (this.#hooks.beforeCommit) await this.#hooks.beforeCommit({selection: next});
            if (hooks.beforeCommit) await hooks.beforeCommit({selection: next});
            commitRef = await this.appendEvent({
                type: 'selection_committed',
                payload: {
                    logicalSessionId: this.#logicalSessionId,
                    logicalTabId: this.#logicalTabId,
                    selection: next,
                    previousSegmentClosed: true,
                    canonicalHistoryPreserved: true,
                },
            });
        } catch (error) {
            this.#state = 'failed_before_commit';
            return {ok: false, state: this.#state, selection: this.selection, commitRef: null, recoveryPath: 'selection_uncommitted_target_inactive', error: error?.code || error?.message};
        }
        this.#selection = {...next};
        this.#state = 'committed';
        return {ok: true, state: this.#state, selection: this.selection, commitRef};
    }

    async activate({runtimeId = `runtime-${randomUUID()}`, generation = (this.#runtime?.generation ?? 0) + 1, toolCapable = false, hooks = {}} = {}) {
        if (this.#state !== 'committed') {
            return {ok: false, state: this.#state, code: 'SELECTION_NOT_COMMITTED', targetActive: false};
        }
        try {
            if (hooks.afterCommitBeforeActivation) await hooks.afterCommitBeforeActivation({selection: this.selection});
            if (this.#hooks.afterCommitBeforeActivation) await this.#hooks.afterCommitBeforeActivation({selection: this.selection});
        } catch (error) {
            this.#state = 'committed_activation_pending';
            return {
                ok: false,
                state: this.#state,
                code: 'ACTIVATION_FAILED_AFTER_COMMIT',
                selection: this.selection,
                targetActive: false,
                toolCapableTargetActive: false,
                recoveryPath: 'committed_selection_retry_activation',
                error: error?.code || error?.message,
            };
        }
        const runtime = {
            runtimeId,
            generation,
            selection: this.selection,
            toolCapable,
            activatedAt: new Date().toISOString(),
            active: true,
        };
        let ref;
        try {
            ref = await this.appendEvent({type: 'segment_activated', payload: {runtimeId, generation, selection: this.selection, toolCapable, priorCanonicalHistoryPreserved: true}});
        } catch (error) {
            this.#state = 'committed_activation_pending';
            return {ok: false, state: this.#state, code: 'ACTIVATION_EVENT_FAILED', selection: this.selection, targetActive: false, toolCapableTargetActive: false, recoveryPath: 'committed_selection_retry_activation'};
        }
        this.#runtime = runtime;
        this.#state = 'activated';
        return {ok: true, state: this.#state, selection: this.selection, runtime, activationRef: ref, toolCapableTargetActive: toolCapable};
    }

    retryActivation(options = {}) {
        if (this.#state !== 'committed_activation_pending' && this.#state !== 'committed') {
            return {ok: false, state: this.#state, recoveryPath: 'selection_uncommitted_target_inactive'};
        }
        if (this.#state === 'committed_activation_pending') this.#state = 'committed';
        return this.activate(options);
    }

    bindReceipt({attemptId = randomUUID(), runtimeId, generation, receiptRef, delivered = true} = {}) {
        if (!this.#runtime || runtimeId !== this.#runtime.runtimeId || generation !== this.#runtime.generation) {
            return {ok: false, accepted: false, code: 'STALE_RECEIPT', reason: 'RUNTIME_OR_GENERATION_MISMATCH'};
        }
        const record = {attemptId, runtimeId, generation, receiptRef, delivered};
        this.#receipts.set(attemptId, record);
        return {ok: true, accepted: true, record};
    }

    registerToolIntent({operationId = randomUUID(), runtimeId = this.#runtime?.runtimeId, generation = this.#runtime?.generation, inputDigest = 'digest'} = {}) {
        this.#attempts.push({operationId, runtimeId, generation, inputDigest, state: 'unknown', autoRetry: false});
        return {ok: true, operationId, state: 'unknown', autoRetry: false};
    }

    unknownSourceEffects() {
        return this.#attempts.filter((a) => a.state === 'unknown').map((a) => ({...a, autoRetry: false}));
    }

    static async reload({store, logicalSessionId, logicalTabId, events = [], queuedItems = [], pending = []} = {}) {
        let allEvents = events;
        if (store) {
            const read = store.allEvents();
            allEvents = read.map((item) => ({event: item.event, ref: item.ref}));
        }
        let selection = null;
        let commitRef = null;
        let state = 'idle';
        let runtime = null;
        for (const item of allEvents) {
            if (item.event.type === 'selection_committed') {
                selection = item.event.payload.selection;
                commitRef = item.ref;
                state = 'committed';
            } else if (item.event.type === 'segment_activated') {
                runtime = {runtimeId: item.event.payload.runtimeId, generation: item.event.payload.generation, toolCapable: item.event.payload.toolCapable === true};
                state = 'activated';
            }
        }
        if (!selection) {
            return {ok: false, status: 'no_committed_selection', silentFallbackEngine: false, selection: null};
        }
        return {
            ok: true,
            state,
            selection: {...selection},
            commitRef,
            runtime,
            logicalSessionId: logicalSessionId ?? null,
            logicalTabId: logicalTabId ?? null,
            restoredQueue: queuedItems.map((i) => ({...i})),
            restoredPending: pending.map((p) => ({...p})),
            silentFallbackEngine: false,
            queueItems: queuedItems.length,
            pendingCount: pending.length,
        };
    }
}
