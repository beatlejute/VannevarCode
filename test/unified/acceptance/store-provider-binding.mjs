import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {
    MAX_GUARD_BYTES,
    ProviderBindingError,
    ProviderBindingRegistry,
    assessFreshInitialization,
    listLocalLaunchRefs,
    prepareGuardPublication,
    rebuildDerivedLocalLaunchIndex,
    recheckGuardUnderProviderLock,
} from '../../../runtime/unified/core/provider-binding.mjs';
import {getWinLocksProvider} from '../../../runtime/unified/services/win-locks.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_provider_binding';
const IDS = ['store_provider_binding-01', 'store_provider_binding-02', 'store_provider_binding-03', 'store_provider_binding-04', 'store_provider_binding-05'];
const MODULE = 'runtime/unified/core/provider-binding.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/acceptance/store-provider-binding.mjs';
const SOURCE_PATHS = [MODULE, CONTRACTS, LOCKS, SELF];
const sourceFor = (id, method) => ({...sourceOf([MODULE, CONTRACTS, LOCKS]), id, method});
const isolation = createIsolatedRoot('store-provider-binding');
let seq = 0;

function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}
function binding(overrides = {}) {
    return {
        installBinding: 'install-1',
        hostAuthority: 'host-1',
        providerControlRootId: 'root-1',
        initializationOperationId: 'op-1',
        initializationOwnerInstanceId: 'owner-1',
        revision: 1,
        ...overrides,
    };
}
function registry(root) {
    return new ProviderBindingRegistry({storeRoot: root});
}
function lockProvider() {
    const loaded = getWinLocksProvider();
    assert.equal(loaded.ok, true);
    return loaded.provider;
}
function seedSlots(dir) {
    const slots = path.join(dir, 'provider-control', 'v1', 'slots');
    mkdirSync(slots, {recursive: true});
    for (let i = 0; i < 8; i++) writeFileSync(path.join(slots, `${String(i).padStart(2, '0')}.lease`), '');
    return readdirSync(slots).sort();
}

const caseSpecs = [
    {
        id: 'store_provider_binding-01',
        expected: 'growth of local launch refs beyond 16 KiB does not inflate the provider guard',
        method: 'guard publication plus 300 local launch refs and derived index growth observation',
        source: sourceFor('store_provider_binding-01'),
        async run() {
            const root = freshDir('growth');
            const reg = registry(root);
            const published = reg.publishInitial(binding());
            assert.equal(published.ok, true);
            assert.equal(typeof published.bytes, 'number');
            assert.ok(published.bytes <= MAX_GUARD_BYTES);
            const guardBefore = readFileSync(reg.guardPath);
            const events = Array.from({length: 300}, (_, i) => ({
                event: {type: 'launch_reservation', payload: {runtimeId: `rt-${i}`, generation: 1, digest: 'x'.repeat(64)}},
                ref: {journalId: 'j1', journalGenerationId: 'g1', seq: i + 1},
            }));
            const derived = rebuildDerivedLocalLaunchIndex({storeRoot: root, scopeId: 's', sessionId: 'sess', events});
            assert.equal(derived.entries, 300);
            const guardAfter = readFileSync(reg.guardPath);
            assert.ok(guardAfter.equals(guardBefore), 'local ref growth must not change the guard');
            assert.ok(guardAfter.length <= MAX_GUARD_BYTES);
            const parsed = JSON.parse(guardAfter.toString('utf8'));
            assert.equal(Object.hasOwn(parsed, 'refs'), false);
            assert.equal(Object.hasOwn(parsed, 'launchRefs'), false);
            return {guardBytesBefore: guardBefore.length, guardBytesAfter: guardAfter.length, localRefs: derived.entries, derivedIndexBytes: derived.indexBytes, guardUnchanged: true, guardMax: MAX_GUARD_BYTES};
        },
    },
    {
        id: 'store_provider_binding-02',
        expected: 'own fresh initializer is not blocked by its own guard; previous/UNKNOWN intent is not fresh',
        method: 'freshness assessment for own guard, different operation and non-fresh inventory',
        source: sourceFor('store_provider_binding-02'),
        async run() {
            const root = freshDir('fresh');
            const reg = registry(root);
            const before = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(before.allowed, true);
            assert.equal(before.ownGuard, false);
            reg.publishInitial(binding());
            const own = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(own.allowed, true);
            assert.equal(own.ownGuard, true);
            const other = assessFreshInitialization({registry: reg, operationId: 'op-2', ownerInstanceId: 'owner-2', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(other.allowed, false);
            assert.equal(other.reason, 'PREVIOUS_BINDING_PRESENT');
            const previousIntent = assessFreshInitialization({registry: reg, operationId: 'op-2', ownerInstanceId: 'owner-2', canonicalInventory: {status: 'has_history'}});
            assert.equal(previousIntent.reason, 'PREVIOUS_BINDING_PRESENT');
            const notFreshRoot = freshDir('notfresh');
            const notFreshReg = registry(notFreshRoot);
            const historyBlock = assessFreshInitialization({registry: notFreshReg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'unavailable'}});
            assert.equal(historyBlock.allowed, false);
            assert.equal(historyBlock.reason, 'CANONICAL_INVENTORY_UNAVAILABLE');
            return {beforeAllowed: true, ownAllowed: own.allowed, otherReason: other.reason, unavailableReason: historyBlock.reason, ownGuardAccepted: true};
        },
    },
    {
        id: 'store_provider_binding-03',
        expected: 'root/locator absent with unreadable/corrupt expected guard blocks provisioning without slot reset',
        method: 'corrupt/unreadable guard with absent root/locator blocks provisioning and leaves slots untouched',
        source: sourceFor('store_provider_binding-03'),
        async run() {
            const root = freshDir('guard-fault');
            const reg = registry(root);
            const slots = seedSlots(root);
            mkdirSync(path.dirname(reg.guardPath), {recursive: true});
            writeFileSync(reg.guardPath, '{not-json');
            const corrupt = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(corrupt.allowed, false);
            assert.equal(corrupt.reason, 'GUARD_CORRUPT');
            const corruptSlots = readdirSync(path.join(root, 'provider-control', 'v1', 'slots')).sort();
            assert.deepEqual(corruptSlots, slots);
            const unreadableRoot = freshDir('guard-unreadable');
            const unreadableReg = registry(unreadableRoot);
            mkdirSync(path.dirname(unreadableReg.guardPath), {recursive: true});
            mkdirSync(unreadableReg.guardPath);
            const unreadable = assessFreshInitialization({registry: unreadableReg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(unreadable.allowed, false);
            assert.equal(unreadable.reason, 'GUARD_UNREADABLE');
            assert.equal(existsSync(path.join(unreadableRoot, 'provider-control')), false);
            return {corruptReason: corrupt.reason, unreadableReason: unreadable.reason, slotsUntouched: corruptSlots.length === 8, rootNotCreated: true};
        },
    },
    {
        id: 'store_provider_binding-04',
        expected: 'preparation and bounded revision recheck do not acquire catalog lock retroactively',
        method: 'prepare/recheck while catalog lock is externally held, revision change recheck and lock release observation',
        source: sourceFor('store_provider_binding-04'),
        async run() {
            const root = freshDir('locks');
            const reg = registry(root);
            const lp = lockProvider();
            const published = reg.publishInitial(binding());
            assert.equal(published.ok, true);
            const lock = lp.openControlLock(path.join(root, 'registry', 'catalog.lock'), {create: false});
            let prepared;
            let recheck;
            let changed;
            try {
                prepared = prepareGuardPublication({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
                recheck = recheckGuardUnderProviderLock({registry: reg, prepared, guardRevision: 1});
                assert.equal(recheck.ok, true);
                assert.equal(recheck.catalogLockAcquired, false);
                assert.equal(prepared.catalogLockAcquiredDuringPreparation, false);
            } finally {
                lock.release();
            }
            reg.replace(binding({revision: 2}), {expectedRevision: 1});
            changed = recheckGuardUnderProviderLock({registry: reg, prepared, guardRevision: 1});
            assert.equal(changed.ok, false);
            assert.equal(changed.code, 'REVISION_CHANGED');
            const after = lp.openControlLock(path.join(root, 'registry', 'catalog.lock'), {create: false});
            after.release();
            return {preparedEarly: prepared.prepared, preparedNoCatalogLock: true, recheckNoCatalogLock: true, revisionChanged: changed.code, catalogLockReleased: true};
        },
    },
    {
        id: 'store_provider_binding-05',
        expected: 'empty derived index does not prove absence of historical launch/UNKNOWN reservations',
        method: 'freshness with empty derived index and unavailable/history canonical inventory; local launch ref extraction',
        source: sourceFor('store_provider_binding-05'),
        async run() {
            const root = freshDir('derived');
            const reg = registry(root);
            const events = [
                {event: {type: 'launch_reservation', payload: {runtimeId: 'rt-1', generation: 1}}, ref: {seq: 1}},
                {event: {type: 'launch_attestation', payload: {runtimeId: 'rt-1', generation: 1}}, ref: {seq: 2}},
                {event: {type: 'message', payload: {text: 'x'}}, ref: {seq: 3}},
            ];
            const refs = listLocalLaunchRefs(events);
            assert.equal(refs.length, 2);
            const emptyDerived = {entries: []};
            const unavailable = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'unavailable'}, derivedIndex: emptyDerived});
            assert.equal(unavailable.allowed, false);
            const hasHistory = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'has_history'}, derivedIndex: emptyDerived});
            assert.equal(hasHistory.allowed, false);
            assert.equal(hasHistory.reason, 'PREVIOUS_INTENT_OR_UNKNOWN_RESERVATIONS');
            const checkedEmptyWithRefs = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}, derivedIndex: {entries: refs}});
            assert.equal(checkedEmptyWithRefs.allowed, false);
            assert.equal(checkedEmptyWithRefs.reason, 'DERIVED_INDEX_HAS_REFS');
            const clean = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}, derivedIndex: emptyDerived});
            assert.equal(clean.allowed, true);
            return {launchRefs: refs.length, unavailableBlocked: unavailable.allowed === false, historyBlocked: hasHistory.reason, derivedRefsBlocked: checkedEmptyWithRefs.reason, emptyInventoryAllowed: clean.allowed};
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`store-provider-binding --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    for (const spec of caseSpecs) spec.source = sourceFor(spec.id, spec.method);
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
