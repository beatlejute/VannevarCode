import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    buildMaintenanceView,
    cancelPlan,
    classifyMaintenanceStatus,
    createOperationPlan,
    executePlan,
    validatePlanBeforeExecution,
} from '../../../runtime/unified/core/maintenance.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_maintenance_model';
const IDS = ['store_maintenance_model-01', 'store_maintenance_model-02', 'store_maintenance_model-03', 'store_maintenance_model-04', 'store_maintenance_model-05'];
const MODEL = 'runtime/unified/core/maintenance.mjs';
const SELF = 'test/unified/acceptance/store-maintenance-model.mjs';
const SOURCE_PATHS = [MODEL, SELF];
const isolation = createIsolatedRoot('store-maintenance-model');
const base = {operationKind: 'export', target: {kind: 'archive', path: 'Z:/archive'}, sourceCut: 'cut-1', ownershipEpoch: 1, providerRevision: 1};
const current = {sourceCut: 'cut-1', ownershipEpoch: 1, providerRevision: 1};
const caseSpecs = [
    {
        id: 'store_maintenance_model-01',
        expected: 'read-only/busy/provider-unavailable/low-space/partial-source/unknown-publication have distinct observable statuses',
        method: 'classifyMaintenanceStatus fixture matrix',
        source: {id: 'store_maintenance_model-01'},
        async run() {
            const cases = {
                readOnly: classifyMaintenanceStatus({readOnly: true}).status,
                busy: classifyMaintenanceStatus({busy: true}).status,
                providerUnavailable: classifyMaintenanceStatus({providerUnavailable: true}).status,
                lowSpace: classifyMaintenanceStatus({lowSpace: true}).status,
                partialSource: classifyMaintenanceStatus({partialSource: true}).status,
                unknownPublication: classifyMaintenanceStatus({unknownPublication: true}).status,
            };
            assert.equal(new Set(Object.values(cases)).size, 6);
            assert.equal(cases.readOnly, 'READ_ONLY');
            assert.equal(cases.busy, 'RESOURCE_BUSY');
            assert.equal(cases.providerUnavailable, 'PROVIDER_UNAVAILABLE');
            assert.equal(cases.lowSpace, 'LOW_SPACE');
            assert.equal(cases.partialSource, 'PARTIAL_SOURCE');
            assert.equal(cases.unknownPublication, 'UNKNOWN_PUBLICATION');
            return cases;
        },
    },
    {
        id: 'store_maintenance_model-02',
        expected: 'source or ownership change invalidates an old plan before execution',
        method: 'createOperationPlan + validatePlanBeforeExecution with changed source/ownership/provider revision',
        source: {id: 'store_maintenance_model-02'},
        async run() {
            const plan = createOperationPlan(base);
            assert.equal(validatePlanBeforeExecution(plan, current).ok, true);
            const sourceChanged = validatePlanBeforeExecution(plan, {...current, sourceCut: 'cut-2'});
            assert.equal(sourceChanged.ok, false);
            assert.equal(sourceChanged.reason, 'SOURCE_CHANGED');
            const ownershipChanged = validatePlanBeforeExecution(plan, {...current, ownershipEpoch: 2});
            assert.equal(ownershipChanged.ok, false);
            assert.equal(ownershipChanged.reason, 'OWNERSHIP_CHANGED');
            const providerChanged = validatePlanBeforeExecution(plan, {...current, providerRevision: 2});
            assert.equal(providerChanged.reason, 'PROVIDER_REVISION_CHANGED');
            let called = false;
            const blocked = executePlan(plan, {...current, ownershipEpoch: 2}, () => {
                called = true;
            });
            assert.equal(blocked.ok, false);
            assert.equal(blocked.executionStarted, false);
            assert.equal(called, false);
            return {valid: true, source: sourceChanged.reason, ownership: ownershipChanged.reason, provider: providerChanged.reason, blockedExecution: true};
        },
    },
    {
        id: 'store_maintenance_model-03',
        expected: 'cancel before publication leaves original unchanged; cancel after effect invents no rollback',
        method: 'executePlan cancel hooks before/after effect and cancelPlan observations',
        source: {id: 'store_maintenance_model-03'},
        async run() {
            const plan = createOperationPlan(base);
            let effectRan = false;
            const before = executePlan(plan, current, () => {
                effectRan = true;
            }, {beforeEffect: () => 'cancel'});
            assert.equal(before.ok, false);
            assert.equal(before.code, 'CANCELLED_BEFORE_EFFECT');
            assert.equal(before.originalUnchanged, true);
            assert.equal(effectRan, false);
            const after = executePlan(plan, current, () => ({published: true}), {afterEffect: () => 'cancel'});
            assert.equal(after.ok, true);
            assert.equal(after.effectCommitted, true);
            assert.equal(after.cancelledAfterEffect, true);
            assert.equal(after.rollbackInvented, false);
            assert.equal(after.originalRestored, false);
            const cancelBefore = cancelPlan(plan, {phase: 'before_publication'});
            assert.equal(cancelBefore.originalUnchanged, true);
            const cancelAfter = cancelPlan(plan, {phase: 'after_effect'});
            assert.equal(cancelAfter.effectOccurred, true);
            assert.equal(cancelAfter.rollbackInvented, false);
            return {beforeCode: before.code, effectRanOnCancel: false, afterEffectCommitted: after.effectCommitted, rollbackInvented: false, cancelBeforeUnchanged: true, cancelAfterRollback: false};
        },
    },
    {
        id: 'store_maintenance_model-04',
        expected: 'retained aggregate bytes and review_required are visible even without session rows',
        method: 'buildMaintenanceView with empty sessionRows and retained aggregate/review records',
        source: {id: 'store_maintenance_model-04'},
        async run() {
            const view = buildMaintenanceView({
                sessionRows: [],
                aggregateBytes: 4096,
                reviewRequiredRecords: [{runtimeId: 'rt-1', reasonCode: 'PROOF_BOUND_EXCEEDED', retirementState: 'review_required'}],
                providerActions: [{id: 'provider-recheck'}],
            });
            assert.equal(view.sessionRows, 0);
            assert.equal(view.retainedAggregateBytes, 4096);
            assert.equal(view.retainedVisibleWithoutSessionRow, true);
            assert.equal(view.reviewRequired.length, 1);
            assert.equal(view.reviewRequired[0].retirementState, 'review_required');
            assert.equal(view.storeSection, 'owned-by-P02b');
            return {sessionRows: 0, retainedBytes: view.retainedAggregateBytes, reviewRequired: view.reviewRequired.length, visibleWithoutSessionRow: true, renderer: view.renderer};
        },
    },
    {
        id: 'store_maintenance_model-05',
        expected: 'pure view/reload performs no CLI or helper launch',
        method: 'source inspection and repeated view invocation with stable output',
        source: {id: 'store_maintenance_model-05'},
        async run() {
            const sourceText = readFileSync(new URL(`../../../${MODEL}`, import.meta.url), 'utf8');
            assert.equal(/child_process|spawn\(|exec\(|fork\(/.test(sourceText), false);
            const input = {sessionRows: [], aggregateBytes: 10, reviewRequiredRecords: []};
            const first = buildMaintenanceView(input);
            const second = buildMaintenanceView(input);
            assert.equal(first.launchesCliOrHelper, false);
            assert.deepEqual(first.allStatuses, second.allStatuses);
            assert.equal(first.status, second.status);
            return {importsChildProcess: false, launchesCliOrHelper: false, reloadStable: true, status: first.status};
        },
    },
];
for (const spec of caseSpecs) spec.source = {...sourceOf([MODEL, SELF]), id: spec.id};
if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`store-maintenance-model --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    for (const spec of caseSpecs) spec.method = 'maintenance model unit/API probe';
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
