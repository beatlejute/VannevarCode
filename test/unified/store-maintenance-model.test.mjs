import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    buildMaintenanceView,
    cancelPlan,
    classifyMaintenanceStatus,
    createOperationPlan,
    executePlan,
    validatePlanBeforeExecution,
} from '../../runtime/unified/core/maintenance.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_maintenance_model_AUTO';
const MODEL = 'runtime/unified/core/maintenance.mjs';
const SELF = 'test/unified/store-maintenance-model.test.mjs';
const SOURCE_PATHS = [MODEL, SELF];
const source = () => sourceOf([MODEL, SELF]);
const isolation = createIsolatedRoot('store-maintenance-model-auto');
const cases = [];
const planBase = {operationKind: 'export', target: {kind: 'archive', path: 'Z:/a'}, sourceCut: 'cut-1', ownershipEpoch: 1, providerRevision: 1};
const current = {sourceCut: 'cut-1', ownershipEpoch: 1, providerRevision: 1};

test('store_maintenance_model_AUTO-01 statuses are distinct', async () => {
    await recordCase(cases, {
        id: 'store_maintenance_model_AUTO-01',
        expected: 'six fault/read-only statuses map to distinct observable codes',
        method: 'classifyMaintenanceStatus calls',
        source: source(),
        run() {
            const flags = {readOnly: true, busy: true, providerUnavailable: true, lowSpace: true, partialSource: true, unknownPublication: true};
            const codes = Object.keys(flags).map((key) => classifyMaintenanceStatus({[key]: true}).status);
            assert.equal(new Set(codes).size, 6);
            assert.deepEqual(codes, ['READ_ONLY', 'RESOURCE_BUSY', 'PROVIDER_UNAVAILABLE', 'LOW_SPACE', 'PARTIAL_SOURCE', 'UNKNOWN_PUBLICATION']);
            return Object.fromEntries(Object.keys(flags).map((key, i) => [key, codes[i]]));
        },
    });
});

test('store_maintenance_model_AUTO-02 stale source/ownership plan invalidated before execution', async () => {
    await recordCase(cases, {
        id: 'store_maintenance_model_AUTO-02',
        expected: 'changed source or ownership returns STALE_PLAN without executing effect',
        method: 'validatePlanBeforeExecution and executePlan stale guard',
        source: source(),
        run() {
            const plan = createOperationPlan(planBase);
            assert.equal(validatePlanBeforeExecution(plan, current).ok, true);
            const sourceChanged = validatePlanBeforeExecution(plan, {...current, sourceCut: 'cut-2'});
            const ownershipChanged = validatePlanBeforeExecution(plan, {...current, ownershipEpoch: 2});
            assert.equal(sourceChanged.code, 'STALE_PLAN');
            assert.equal(sourceChanged.reason, 'SOURCE_CHANGED');
            assert.equal(ownershipChanged.reason, 'OWNERSHIP_CHANGED');
            let executed = false;
            const blocked = executePlan(plan, {...current, ownershipEpoch: 2}, () => {
                executed = true;
            });
            assert.equal(blocked.ok, false);
            assert.equal(executed, false);
            return {source: sourceChanged.reason, ownership: ownershipChanged.reason, effectExecuted: false};
        },
    });
});

test('store_maintenance_model_AUTO-03 cancel before publication vs cancel after effect', async () => {
    await recordCase(cases, {
        id: 'store_maintenance_model_AUTO-03',
        expected: 'pre-effect cancel keeps original; post-effect cancel records effect without rollback',
        method: 'executePlan cancel hooks and cancelPlan phase observations',
        source: source(),
        run() {
            const plan = createOperationPlan(planBase);
            let ran = false;
            const before = executePlan(plan, current, () => {
                ran = true;
            }, {beforeEffect: () => 'cancel'});
            assert.equal(before.code, 'CANCELLED_BEFORE_EFFECT');
            assert.equal(before.originalUnchanged, true);
            assert.equal(ran, false);
            const after = executePlan(plan, current, () => ({ok: true}), {afterEffect: () => 'cancel'});
            assert.equal(after.effectCommitted, true);
            assert.equal(after.rollbackInvented, false);
            assert.equal(after.originalRestored, false);
            assert.equal(cancelPlan(plan, {phase: 'before_publication'}).originalUnchanged, true);
            assert.equal(cancelPlan(plan, {phase: 'after_effect'}).effectOccurred, true);
            assert.equal(cancelPlan(plan, {phase: 'after_effect'}).rollbackInvented, false);
            return {beforeCancelUnchanged: true, afterEffectCommitted: true, rollbackInvented: false};
        },
    });
});

test('store_maintenance_model_AUTO-04 retained bytes and review_required visible without session rows', async () => {
    await recordCase(cases, {
        id: 'store_maintenance_model_AUTO-04',
        expected: 'empty session rows still expose aggregate bytes and review-required records',
        method: 'buildMaintenanceView with aggregate/review inputs',
        source: source(),
        run() {
            const view = buildMaintenanceView({sessionRows: [], aggregateBytes: 2048, reviewRequiredRecords: [{runtimeId: 'rt', reasonCode: 'PROOF_BOUND_EXCEEDED'}], providerActions: [{id: 'a'}]});
            assert.equal(view.retainedAggregateBytes, 2048);
            assert.equal(view.retainedVisibleWithoutSessionRow, true);
            assert.equal(view.reviewRequired.length, 1);
            assert.equal(view.providerActions.length, 1);
            return {retainedBytes: view.retainedAggregateBytes, reviewCount: view.reviewRequired.length, retainedVisibleWithoutRow: true};
        },
    });
});

test('store_maintenance_model_AUTO-05 pure view/reload launches no CLI or helper', async () => {
    await recordCase(cases, {
        id: 'store_maintenance_model_AUTO-05',
        expected: 'maintenance module imports no process launcher and view remains stable across reloads',
        method: 'source inspection and repeated buildMaintenanceView calls',
        source: source(),
        run() {
            const text = readFileSync(new URL(`../../${MODEL}`, import.meta.url), 'utf8');
            assert.equal(/child_process|spawn\(|exec\(|fork\(/.test(text), false);
            const input = {sessionRows: [], aggregateBytes: 3, reviewRequiredRecords: []};
            const first = buildMaintenanceView(input);
            const second = buildMaintenanceView(input);
            assert.equal(first.launchesCliOrHelper, false);
            assert.equal(first.status, second.status);
            assert.deepEqual(first.allStatuses, second.allStatuses);
            return {importsLauncher: false, launchesCliOrHelper: false, reloadStable: true};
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
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 5 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
