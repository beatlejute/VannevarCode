// Delegation admission, Supervisor child lifecycle and durable child result delivery.

import {randomUUID} from 'node:crypto';

export const DELEGATION_SCHEMA_VERSION = 1;
export const MAX_DELEGATION_DEPTH = 3;

export class DelegationError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'DelegationError';
        this.code = code;
        this.detail = detail;
    }
}

export class DelegationAdmission {
    #registry;
    #invocations = new Map();
    #maxDepth;
    #allowedParentTools;

    constructor({registry, maxDepth = MAX_DELEGATION_DEPTH, allowedParentTools = ['run_agent', 'delegate']} = {}) {
        if (!registry || typeof registry.resolveSelection !== 'function') {
            throw new DelegationError('INVALID_ARGUMENT', 'DelegationAdmission requires an EngineRegistry');
        }
        this.#registry = registry;
        this.#maxDepth = maxDepth;
        this.#allowedParentTools = new Set(allowedParentTools);
    }

    admit({parent, payload = {}, invocationId = payload.invocationId ?? randomUUID(), availableProfiles, models} = {}) {
        if (!parent || !parent.agentId || parent.depth === undefined) {
            return {ok: false, code: 'PARENT_IDENTITY_REQUIRED'};
        }
        if (payload.parentAgentId !== undefined && payload.parentAgentId !== parent.agentId) {
            return {ok: false, code: 'FORGED_PARENT', reason: 'parentAgentId mismatch'};
        }
        if (payload.depth !== undefined && payload.depth !== parent.depth + 1) {
            return {ok: false, code: 'FORGED_DEPTH', reason: 'depth must be host-assigned parent.depth+1'};
        }
        if (parent.depth + 1 > this.#maxDepth) {
            return {ok: false, code: 'DEPTH_LIMIT', reason: 'max delegation depth exceeded'};
        }
        if (payload.tool !== undefined && !this.#allowedParentTools.has(payload.tool)) {
            return {ok: false, code: 'PARENT_TOOL_NOT_ALLOWED'};
        }
        if (payload.agentId !== undefined && payload.agentId !== parent.agentId) {
            return {ok: false, code: 'FORGED_AGENT', reason: 'child payload cannot select arbitrary parent agent'};
        }
        if (payload.scope !== undefined && payload.scope !== 'delegate') {
            return {ok: false, code: 'FORGED_SCOPE', reason: 'only delegate scope is allowed'};
        }
        if (this.#invocations.has(invocationId)) {
            return {ok: true, duplicate: true, existing: this.#invocations.get(invocationId), launchedSecondChild: false};
        }
        const requestedSelection = {
            engineId: payload.engineId,
            providerProfileId: payload.providerProfileId,
            modelId: payload.modelId,
        };
        const resolved = this.#registry.resolveSelection({
            selection: requestedSelection,
            role: 'child',
            providerProfiles: availableProfiles,
            models,
        });
        if (!resolved.ok) {
            return {ok: false, code: resolved.code || 'CHILD_SELECTION_UNAVAILABLE', status: resolved.status, fallback: false, launchedSecondChild: false};
        }
        const projectionPolicy = payload.parentHistoryPolicy ?? payload.projectionPolicy ?? 'none';
        const parentHistoryIncluded = projectionPolicy === 'explicit';
        const child = Object.freeze({
            schemaVersion: DELEGATION_SCHEMA_VERSION,
            agentId: `agent-${randomUUID()}`,
            parentAgentId: parent.agentId,
            depth: parent.depth + 1,
            invocationId,
            selection: Object.freeze({...requestedSelection}),
            resolvedRole: 'child',
            parentHistoryIncluded,
            projectionPolicy,
            task: payload.task ?? null,
            attachments: Array.isArray(payload.attachments) ? [...payload.attachments] : [],
            externalToolScope: [],
            controlledParentTool: payload.tool ?? 'run_agent',
            registryBranchesByEngineName: false,
        });
        this.#invocations.set(invocationId, child);
        return {ok: true, duplicate: false, child, launchedSecondChild: false, childExternalScopeEmpty: true};
    }

    wasInvoked(invocationId) {
        return this.#invocations.has(invocationId);
    }
}

export class ChildSupervisor {
    #root = null;
    #children = new Map();

    setRoot({agentId = 'root-1', runtimeId = 'root-runtime', pid = null} = {}) {
        this.#root = {agentId, runtimeId, pid, kind: 'root', state: 'running', generation: 1};
        return this.#root;
    }

    spawnChild({agentId = `agent-${randomUUID()}`, parentAgentId = this.#root?.agentId ?? 'root-1', selection = null, runtimeId = `child-runtime-${randomUUID()}`, pid = null} = {}) {
        const child = {
            schemaVersion: DELEGATION_SCHEMA_VERSION,
            agentId,
            parentAgentId,
            kind: 'child',
            selection,
            runtimeId,
            pid,
            state: 'running',
            generation: 1,
            pendingPermission: null,
            result: null,
            cleanupUnknown: false,
            processAliveAfterReload: false,
        };
        this.#children.set(agentId, child);
        return {...child};
    }

    getChild(agentId) {
        const child = this.#children.get(agentId);
        return child ? {...child} : null;
    }

    list() {
        return [...this.#children.values()].map((c) => ({...c}));
    }

    stopChild(agentId, {reason = 'user_stop'} = {}) {
        const child = this.#children.get(agentId);
        if (!child) return {ok: false, code: 'CHILD_UNKNOWN'};
        child.state = 'stopped';
        child.stopReason = reason;
        const siblingsRunning = [...this.#children.values()].filter((c) => c.agentId !== agentId && c.state === 'running').length;
        return {ok: true, stopped: agentId, state: child.state, siblingsRunning, rootRunning: this.#root?.state === 'running'};
    }

    onParentSwitch({newRuntimeId, parentAgentId = this.#root?.agentId} = {}) {
        if (this.#root) {
            this.#root.runtimeId = newRuntimeId;
            this.#root.generation = (this.#root.generation ?? 1) + 1;
        }
        const runningChildren = [...this.#children.values()].filter((c) => c.state === 'running');
        for (const child of runningChildren) child.supervisorOwned = true;
        return {parentRuntimeId: newRuntimeId, runningChildren: runningChildren.map((c) => c.agentId), childrenContinue: runningChildren.length > 0, supervisorOwned: true};
    }

    onEHCrash({observedCleanup = false} = {}) {
        for (const child of this.#children.values()) {
            if (observedCleanup) {
                child.state = child.state === 'running' ? 'terminated' : child.state;
                child.cleanupUnknown = false;
            } else {
                child.state = 'cleanup_unknown';
                child.cleanupUnknown = true;
            }
            child.lastObservedPid = child.pid;
            child.processAliveAfterReload = false;
        }
        if (this.#root) {
            this.#root.state = observedCleanup ? 'terminated' : 'cleanup_unknown';
            this.#root.processAliveAfterReload = false;
        }
        return {observedCleanup, cleanupUnknown: !observedCleanup, children: this.list()};
    }

    reloadTree() {
        const children = this.list().map((c) => ({
            ...c,
            processAlive: false,
            previousPidDeclaredAlive: false,
            status: c.cleanupUnknown ? 'cleanup_unknown' : c.state === 'running' ? 'abandoned' : c.state,
        }));
        return {
            root: this.#root ? {...this.#root, processAlive: false, previousPidDeclaredAlive: false} : null,
            children,
            inventedLiveProcesses: false,
        };
    }

    recordPendingPermission(agentId, permission) {
        const child = this.#children.get(agentId);
        if (!child) return {ok: false, code: 'CHILD_UNKNOWN'};
        child.pendingPermission = Object.freeze({
            requestId: permission.requestId,
            plannedAttemptRef: permission.plannedAttemptRef,
            constraints: permission.constraints ?? null,
            agentId,
            createdAt: permission.createdAt ?? new Date().toISOString(),
        });
        return {ok: true, pending: child.pendingPermission};
    }
}

export class ResultDelivery {
    #store;
    #results = new Map();

    constructor({store = null} = {}) {
        this.#store = store;
    }

    async recordChildResult({agentId, parentAgentId, fromEngineId = null, toEngineId = null, runOutcome = 'succeeded', result, parentBinding = null} = {}) {
        const resultId = `result-${randomUUID()}`;
        const event = {
            type: 'child_result',
            purpose: 'delegate',
            visibility: 'conversation',
            timestamp: new Date().toISOString(),
            correlationId: resultId,
            contentPolicy: 'original',
            payload: {
                resultId,
                agentId,
                parentAgentId,
                fromEngineId,
                toEngineId,
                runOutcome,
                result,
                autoRetry: false,
            },
        };
        let ref = null;
        if (this.#store) {
            const refs = await this.#store.append([event]);
            ref = refs[0];
        } else {
            ref = {journalId: 'memory', journalGenerationId: 'memory', seq: this.#results.size + 1};
        }
        const record = {
            schemaVersion: DELEGATION_SCHEMA_VERSION,
            resultId,
            ref,
            agentId,
            parentAgentId,
            fromEngineId,
            toEngineId,
            runOutcome,
            result,
            deliveryState: 'pending',
            deliveryAttemptId: null,
            deliveryRef: null,
            parentRuntimeGeneration: parentBinding?.generation ?? null,
            deliverySeparateFromRunOutcome: true,
            autoRetry: false,
        };
        this.#results.set(resultId, record);
        return {...record};
    }

    getResult(resultId) {
        const record = this.#results.get(resultId);
        return record ? {...record} : null;
    }

    async deliverResult({resultId, parentBinding = {}} = {}) {
        const record = this.#results.get(resultId);
        if (!record) return {ok: false, code: 'RESULT_UNKNOWN'};
        if (record.deliveryState === 'delivered') {
            return {ok: true, alreadyDelivered: true, deliveryAttemptId: record.deliveryAttemptId, deliveryRef: record.deliveryRef};
        }
        const sameCurrentAttempt = parentBinding.currentInvocationAttemptId !== undefined && parentBinding.attemptId === parentBinding.currentInvocationAttemptId && parentBinding.runtimeId === record.parentRuntimeGeneration?.runtimeId;
        const deliveryAttemptId = sameCurrentAttempt ? parentBinding.attemptId : `attempt-${randomUUID()}`;
        const deliveryEvent = {
            type: 'child_result_delivery',
            purpose: 'delegate',
            visibility: 'internal',
            timestamp: new Date().toISOString(),
            correlationId: record.resultId,
            contentPolicy: 'reference',
            payload: {
                resultId: record.resultId,
                resultRef: record.ref,
                agentId: record.agentId,
                parentAgentId: record.parentAgentId,
                deliveryAttemptId,
                deliveryMode: sameCurrentAttempt ? 'current_native_invocation' : 'separate_planned_prompt_attempt',
                runOutcome: record.runOutcome,
                deliveryOutcome: 'delivered',
                autoRetry: false,
                sourceRef: record.ref,
            },
        };
        let deliveryRef = null;
        if (this.#store) {
            const refs = await this.#store.append([deliveryEvent]);
            deliveryRef = refs[0];
        } else {
            deliveryRef = {journalId: 'memory', journalGenerationId: 'memory', seq: 100 + this.#results.size};
        }
        record.deliveryState = 'delivered';
        record.deliveryAttemptId = deliveryAttemptId;
        record.deliveryRef = deliveryRef;
        return {
            ok: true,
            resultId,
            deliveryAttemptId,
            deliveryMode: deliveryEvent.payload.deliveryMode,
            deliveryRef,
            runOutcome: record.runOutcome,
            deliveryOutcome: 'delivered',
            separateFromRunOutcome: true,
            autoRetry: false,
            duplicatePrevented: true,
        };
    }

    static classifyCompletionTiming({resultSeq, snapshotSeq, selectionCommitSeq, deliveryCutSeq} = {}) {
        let relation = 'after_delivery_cut';
        if (resultSeq <= snapshotSeq) relation = 'included_in_snapshot';
        else if (resultSeq <= deliveryCutSeq) relation = 'included_in_subsequent_projection';
        else relation = 'pending_after_delivery_cut';
        return {
            resultSeq,
            snapshotSeq,
            selectionCommitSeq,
            deliveryCutSeq,
            relation,
            includedInSnapshot: resultSeq <= snapshotSeq,
            includedInSubsequentProjection: resultSeq > snapshotSeq && resultSeq <= deliveryCutSeq,
            ledgerLinked: resultSeq <= deliveryCutSeq || selectionCommitSeq === undefined || resultSeq > selectionCommitSeq,
        };
    }

    deliverReportToCurrentRun({reportRef, reportAttemptId, currentRun}) {
        if (!reportRef || !reportAttemptId || !currentRun) return {ok: false, code: 'REPORT_BINDING_MISSING'};
        if (reportAttemptId !== currentRun.attemptId || (reportRef.runtimeId && reportRef.runtimeId !== currentRun.runtimeId)) {
            return {ok: false, code: 'STALE_REPORT', currentRunClosed: false, reportAccepted: false};
        }
        return {ok: true, reportAccepted: true, currentRunClosed: true, runAttemptId: currentRun.attemptId, sourceRef: reportRef};
    }
}
