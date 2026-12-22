// Host-authoritative maintenance model: distinct observable statuses, operation
// plan staleness/ownership guards, cancel semantics and retained-bytes view.
// Pure view/reload never launches CLIs or helpers.

import {randomUUID} from 'node:crypto';

export const MAINTENANCE_SCHEMA_VERSION = 1;

const STATUS_PRIORITY = [
    ['PROVIDER_UNAVAILABLE', 'providerUnavailable'],
    ['RESOURCE_BUSY', 'busy'],
    ['UNKNOWN_PUBLICATION', 'unknownPublication'],
    ['PARTIAL_SOURCE', 'partialSource'],
    ['LOW_SPACE', 'lowSpace'],
    ['READ_ONLY', 'readOnly'],
];

export function classifyMaintenanceStatus(flags = {}) {
    const matched = [];
    for (const [code, key] of STATUS_PRIORITY) {
        if (flags[key] === true) matched.push(code);
    }
    return Object.freeze({
        status: matched[0] ?? 'READY',
        allStatuses: Object.freeze(matched.length > 0 ? matched : ['READY']),
        distinct: new Set(matched).size === matched.length,
    });
}

export function buildMaintenanceView({
    sessionRows = [],
    aggregateBytes = null,
    reviewRequiredRecords = [],
    providerActions = [],
    storeStatus = {},
    providerStatus = {},
    spaceStatus = {},
    partialSource = null,
    unknownPublication = null,
    settlement = null,
} = {}) {
    const classification = classifyMaintenanceStatus({
        readOnly: storeStatus.readOnly === true,
        busy: storeStatus.busy === true || providerStatus.busy === true,
        providerUnavailable: providerStatus.unavailable === true,
        lowSpace: spaceStatus.low === true,
        partialSource: Boolean(partialSource),
        unknownPublication: Boolean(unknownPublication),
    });
    return Object.freeze({
        schemaVersion: MAINTENANCE_SCHEMA_VERSION,
        storeSection: 'owned-by-P02b',
        renderer: 'P08d',
        status: classification.status,
        allStatuses: classification.allStatuses,
        sessionRows: sessionRows.length,
        retainedAggregateBytes: aggregateBytes ?? 0,
        retainedVisibleWithoutSessionRow: (aggregateBytes ?? 0) > 0,
        reviewRequired: reviewRequiredRecords.map((record) => ({...record})),
        providerActions: providerActions.map((action) => ({...action})),
        partialSource: partialSource ?? null,
        unknownPublication: unknownPublication ?? null,
        settlement: settlement ?? null,
        unresolvedSettlementVisible: settlement ? settlement.unresolved === true : false,
        launchesCliOrHelper: false,
    });
}

export function createOperationPlan({
    operationKind,
    target,
    sourceCut,
    ownershipEpoch,
    providerRevision,
    actions = [],
    now = Date.now(),
} = {}) {
    if (!operationKind) throw new Error('INVALID_ARGUMENT: operationKind required');
    return Object.freeze({
        schemaVersion: MAINTENANCE_SCHEMA_VERSION,
        planId: randomUUID(),
        operationKind,
        target,
        captured: Object.freeze({sourceCut, ownershipEpoch, providerRevision}),
        actions: Object.freeze([...actions]),
        status: 'planned',
        createdAt: new Date(now).toISOString(),
        remainsAfterEffect: true,
        rollbackInvented: false,
    });
}

export function validatePlanBeforeExecution(plan, current = {}) {
    if (!plan || plan.status === 'cancelled_before_publication') {
        return Object.freeze({ok: false, code: 'PLAN_CANCELLED', reason: 'CANCELLED_BEFORE_PUBLICATION'});
    }
    if (!current || current.sourceCut === undefined || current.ownershipEpoch === undefined) {
        return Object.freeze({ok: false, code: 'STALE_PLAN', reason: 'CURRENT_BINDINGS_UNKNOWN'});
    }
    if (current.sourceCut !== plan.captured.sourceCut) {
        return Object.freeze({ok: false, code: 'STALE_PLAN', reason: 'SOURCE_CHANGED', expected: plan.captured.sourceCut, actual: current.sourceCut});
    }
    if (current.ownershipEpoch !== plan.captured.ownershipEpoch) {
        return Object.freeze({ok: false, code: 'STALE_PLAN', reason: 'OWNERSHIP_CHANGED', expected: plan.captured.ownershipEpoch, actual: current.ownershipEpoch});
    }
    if (current.providerRevision !== plan.captured.providerRevision) {
        return Object.freeze({ok: false, code: 'STALE_PLAN', reason: 'PROVIDER_REVISION_CHANGED', expected: plan.captured.providerRevision, actual: current.providerRevision});
    }
    return Object.freeze({ok: true, planId: plan.planId});
}

export function executePlan(plan, current, perform, hooks = {}) {
    const validation = validatePlanBeforeExecution(plan, current);
    if (!validation.ok) return Object.freeze({ok: false, ...validation, executionStarted: false});
    if (hooks.beforeEffect) {
        const action = hooks.beforeEffect(plan);
        if (action === 'cancel') {
            return Object.freeze({ok: false, code: 'CANCELLED_BEFORE_EFFECT', originalUnchanged: true, executionStarted: false});
        }
    }
    let effect = null;
    try {
        effect = typeof perform === 'function' ? perform(plan) : null;
    } catch (error) {
        if (error?.beforeEffect === true || error?.code === 'CANCELLED_BEFORE_EFFECT') {
            return Object.freeze({ok: false, code: 'CANCELLED_BEFORE_EFFECT', originalUnchanged: true, executionStarted: false});
        }
        return Object.freeze({ok: false, code: error?.code || 'EXECUTION_FAILED', originalUnchanged: error?.originalUnchanged ?? false, executionStarted: true});
    }
    let cancelledAfter = false;
    if (hooks.afterEffect) {
        try {
            cancelledAfter = hooks.afterEffect(plan) === 'cancel';
        } catch {
            cancelledAfter = true;
        }
    }
    return Object.freeze({
        ok: true,
        effectCommitted: true,
        effect,
        cancelledAfterEffect: cancelledAfter,
        rollbackInvented: false,
        originalRestored: false,
    });
}

export function cancelPlan(plan, {phase = 'before_publication'} = {}) {
    if (phase === 'before_publication') {
        return Object.freeze({
            planId: plan?.planId ?? null,
            status: 'cancelled_before_publication',
            originalUnchanged: true,
            effectOccurred: false,
            rollbackInvented: false,
        });
    }
    return Object.freeze({
        planId: plan?.planId ?? null,
        status: 'cancellation_recorded_after_effect',
        originalUnchanged: false,
        effectOccurred: true,
        rollbackInvented: false,
        rollbackPossible: false,
    });
}
