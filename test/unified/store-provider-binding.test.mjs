import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {
    MAX_GUARD_BYTES,
    ProviderBindingRegistry,
    assessFreshInitialization,
    listLocalLaunchRefs,
    prepareGuardPublication,
    rebuildDerivedLocalLaunchIndex,
    recheckGuardUnderProviderLock,
} from '../../runtime/unified/core/provider-binding.mjs';
import {getWinLocksProvider} from '../../runtime/unified/services/win-locks.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_provider_binding_AUTO';
const MODULE = 'runtime/unified/core/provider-binding.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/store-provider-binding.test.mjs';
const SOURCE_PATHS = [MODULE, CONTRACTS, LOCKS, SELF];
const source = () => sourceOf([MODULE, CONTRACTS, LOCKS, SELF]);
const isolation = createIsolatedRoot('store-provider-binding-auto');
const cases = [];
let seq = 0;
function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}
function binding(overrides = {}) {
    return {installBinding: 'i1', hostAuthority: 'h1', providerControlRootId: 'r1', initializationOperationId: 'op-1', initializationOwnerInstanceId: 'owner-1', revision: 1, ...overrides};
}

windowsTest('store_provider_binding_AUTO-01 local refs beyond 16 KiB do not inflate guard', async () => {
    await recordCase(cases, {
        id: 'store_provider_binding_AUTO-01',
        expected: 'guard bytes stay bounded/unchanged while derived local launch index grows',
        method: 'publish guard, rebuild derived index with 300 refs, compare guard bytes',
        source: source(),
        run() {
            const root = freshDir('growth');
            const reg = new ProviderBindingRegistry({storeRoot: root});
            const published = reg.publishInitial(binding());
            assert.ok(published.bytes <= MAX_GUARD_BYTES);
            const before = readFileSync(reg.guardPath);
            const events = Array.from({length: 300}, (_, i) => ({event: {type: 'launch_reservation', payload: {runtimeId: `rt-${i}`, generation: 1}}, ref: {seq: i + 1}}));
            const derived = rebuildDerivedLocalLaunchIndex({storeRoot: root, scopeId: 's', sessionId: 'sess', events});
            assert.equal(derived.entries, 300);
            const after = readFileSync(reg.guardPath);
            assert.ok(after.equals(before));
            assert.ok(after.length <= MAX_GUARD_BYTES);
            return {guardBytes: after.length, refs: derived.entries, derivedBytes: derived.indexBytes, guardUnchanged: true};
        },
    });
});

windowsTest('store_provider_binding_AUTO-02 own fresh initializer allowed; previous/UNKNOWN intent not fresh', async () => {
    await recordCase(cases, {
        id: 'store_provider_binding_AUTO-02',
        expected: 'own op/owner guard revision1 allowed; different op rejected; unavailable inventory rejected',
        method: 'assessFreshInitialization before/after own publish and with other inventory',
        source: source(),
        run() {
            const root = freshDir('fresh');
            const reg = new ProviderBindingRegistry({storeRoot: root});
            assert.equal(assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}}).allowed, true);
            reg.publishInitial(binding());
            const own = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(own.allowed, true);
            assert.equal(own.ownGuard, true);
            const other = assessFreshInitialization({registry: reg, operationId: 'op-2', ownerInstanceId: 'owner-2', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(other.allowed, false);
            assert.equal(other.reason, 'PREVIOUS_BINDING_PRESENT');
            const emptyReg = new ProviderBindingRegistry({storeRoot: freshDir('fresh2')});
            const unknown = assessFreshInitialization({registry: emptyReg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'unavailable'}});
            assert.equal(unknown.allowed, false);
            return {ownAllowed: true, otherReason: other.reason, unavailableReason: unknown.reason};
        },
    });
});

windowsTest('store_provider_binding_AUTO-03 corrupt/unreadable guard blocks provisioning without slot changes', async () => {
    await recordCase(cases, {
        id: 'store_provider_binding_AUTO-03',
        expected: 'corrupt and unreadable guards are typed failures and do not touch provider slots',
        method: 'write malformed guard and directory-as-guard, assess provisioning and compare slot listings',
        source: source(),
        run() {
            const root = freshDir('corrupt');
            const reg = new ProviderBindingRegistry({storeRoot: root});
            const slots = path.join(root, 'provider-control', 'v1', 'slots');
            mkdirSync(slots, {recursive: true});
            for (let i = 0; i < 8; i++) writeFileSync(path.join(slots, `0${i}.lease`), '');
            const before = readdirSync(slots).sort();
            mkdirSync(path.dirname(reg.guardPath), {recursive: true});
            writeFileSync(reg.guardPath, 'not-json');
            const corrupt = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(corrupt.allowed, false);
            assert.equal(corrupt.reason, 'GUARD_CORRUPT');
            assert.deepEqual(readdirSync(slots).sort(), before);
            const uRoot = freshDir('unreadable');
            const uReg = new ProviderBindingRegistry({storeRoot: uRoot});
            mkdirSync(path.dirname(uReg.guardPath), {recursive: true});
            mkdirSync(uReg.guardPath);
            const unreadable = assessFreshInitialization({registry: uReg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
            assert.equal(unreadable.reason, 'GUARD_UNREADABLE');
            assert.equal(existsSync(path.join(uRoot, 'provider-control')), false);
            return {corrupt: corrupt.reason, unreadable: unreadable.reason, slotsUntouched: true, rootNotCreated: true};
        },
    });
});

windowsTest('store_provider_binding_AUTO-04 preparation/recheck avoid catalog lock and detect revision change', async () => {
    await recordCase(cases, {
        id: 'store_provider_binding_AUTO-04',
        expected: 'prepare and recheck succeed while catalog lock held externally; stale revision rejected',
        method: 'hold catalog lock externally around prepare/recheck and replace guard revision',
        source: source(),
        run() {
            const root = freshDir('locks');
            const reg = new ProviderBindingRegistry({storeRoot: root});
            assert.equal(reg.publishInitial(binding()).ok, true);
            const loaded = getWinLocksProvider();
            const lock = loaded.provider.openControlLock(path.join(root, 'registry', 'catalog.lock'), {create: false});
            let prepared;
            let recheck;
            try {
                prepared = prepareGuardPublication({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}});
                recheck = recheckGuardUnderProviderLock({registry: reg, prepared, guardRevision: 1});
                assert.equal(recheck.ok, true);
                assert.equal(recheck.catalogLockAcquired, false);
            } finally {
                lock.release();
            }
            reg.replace(binding({revision: 2}), {expectedRevision: 1});
            const changed = recheckGuardUnderProviderLock({registry: reg, prepared, guardRevision: 1});
            assert.equal(changed.ok, false);
            assert.equal(changed.code, 'REVISION_CHANGED');
            return {prepared: prepared.prepared, noCatalogLockDuringRecheck: true, revisionChanged: changed.code};
        },
    });
});

windowsTest('store_provider_binding_AUTO-05 empty derived index does not prove absence of history', async () => {
    await recordCase(cases, {
        id: 'store_provider_binding_AUTO-05',
        expected: 'unavailable/has_history inventories block freshness even with empty derived index; refs block too',
        method: 'assessFreshInitialization matrix and listLocalLaunchRefs extraction',
        source: source(),
        run() {
            const root = freshDir('derived');
            const reg = new ProviderBindingRegistry({storeRoot: root});
            const refs = listLocalLaunchRefs([{event: {type: 'launch_reservation', payload: {runtimeId: 'r'}}, ref: {seq: 1}}, {event: {type: 'message', payload: {}}}, {event: {type: 'provider_claim', payload: {runtimeId: 'r2'}}, ref: {seq: 3}}]);
            assert.equal(refs.length, 2);
            const empty = {entries: []};
            const unavailable = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'unavailable'}, derivedIndex: empty});
            const history = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'has_history'}, derivedIndex: empty});
            const refsBlocked = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}, derivedIndex: {entries: refs}});
            const ok = assessFreshInitialization({registry: reg, operationId: 'op-1', ownerInstanceId: 'owner-1', canonicalInventory: {status: 'checked_empty'}, derivedIndex: empty});
            assert.equal(unavailable.allowed, false);
            assert.equal(history.allowed, false);
            assert.equal(refsBlocked.reason, 'DERIVED_INDEX_HAS_REFS');
            assert.equal(ok.allowed, true);
            return {refs: refs.length, unavailableBlocked: true, historyReason: history.reason, refsReason: refsBlocked.reason, checkedEmptyAllowed: true};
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
        conclusion: cases.length === 5 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
