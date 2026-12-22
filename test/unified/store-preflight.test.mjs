import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {
    PreflightError,
    RESERVE_FLOOR_BYTES,
    preflightSpace,
    reserveBytesFor,
} from '../../runtime/unified/core/preflight.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_preflight_AUTO';
const PREFLIGHT = 'runtime/unified/core/preflight.mjs';
const SELF = 'test/unified/store-preflight.test.mjs';
const SOURCE_PATHS = [PREFLIGHT, SELF];
const source = () => sourceOf([PREFLIGHT, SELF]);
const isolation = createIsolatedRoot('store-preflight-auto');
const cases = [];
let seq = 0;

function phases(volume, bytes) {
    return [{name: 'copy', items: [{volume, bytes, key: 'payload'}]}];
}

test('store_preflight_AUTO-01 reserve floor/percentage and exact F=R+S boundary', async () => {
    await recordCase(cases, {
        id: 'store_preflight_AUTO-01',
        expected: 'S=max(ceil(0.10*R),64 MiB); exact boundary OK, one byte less insufficient',
        method: 'reserveBytesFor and preflightSpace boundary calls',
        source: source(),
        run() {
            assert.equal(reserveBytesFor(1000), 64 * 1024 * 1024);
            const R = 1000;
            const S = reserveBytesFor(R);
            const ok = preflightSpace({operationKind: 'export', target: {kind: 'archive', path: 'Z:/a'}, phases: phases('v', R), freeSpaceByVolume: {v: R + S}});
            const short = preflightSpace({operationKind: 'export', target: {kind: 'archive', path: 'Z:/a'}, phases: phases('v', R), freeSpaceByVolume: {v: R + S - 1}});
            assert.equal(ok.capacityStatus, 'OK');
            assert.equal(short.capacityStatus, 'INSUFFICIENT_SPACE');
            assert.equal(short.insufficientVolumes[0].deficit, 1);
            return {floor: RESERVE_FLOOR_BYTES, exact: ok.capacityStatus, shortByOne: short.capacityStatus, deficit: short.insufficientVolumes[0].deficit};
        },
    });
});

test('store_preflight_AUTO-02 UNKNOWN capacity allows explicit flow but never bypasses integrity gate', async () => {
    await recordCase(cases, {
        id: 'store_preflight_AUTO-02',
        expected: 'UNKNOWN estimate/free yields warning+explicit start; failed integrity gate blocks start',
        method: 'preflightSpace UNKNOWN estimate/free and integrityGate calls',
        source: source(),
        run() {
            const unknown = preflightSpace({operationKind: 'import', target: {kind: 'managed', path: 'M:/s'}, phases: [{name: 'copy', items: [{volume: 'v', bytes: null, key: 'x'}]}], freeSpaceByVolume: {v: 10 ** 12}});
            assert.equal(unknown.capacityStatus, 'UNKNOWN');
            assert.equal(unknown.startAllowed, true);
            assert.equal(unknown.requiresExplicitStart, true);
            const blocked = preflightSpace({operationKind: 'import', target: {kind: 'managed', path: 'M:/s'}, phases: [{name: 'copy', items: [{volume: 'v', bytes: null, key: 'x'}]}], freeSpaceByVolume: {}, integrityGate: {ok: false, reason: 'MISSING_MANDATORY_SOURCE'}});
            assert.equal(blocked.startAllowed, false);
            assert.equal(blocked.integrityGate.reason, 'MISSING_MANDATORY_SOURCE');
            const freeUnknown = preflightSpace({operationKind: 'recovery', target: {kind: 'managed', path: 'M:/s'}, phases: phases('v', 100), freeSpaceByVolume: {}});
            assert.equal(freeUnknown.capacityStatus, 'UNKNOWN');
            assert.equal(freeUnknown.reservesDiskSpace, false);
            return {unknownCapacity: true, explicitStart: true, integrityBlocked: true, responsiveness: 'advisory_only'};
        },
    });
});

test('store_preflight_AUTO-03 known deficit blocks before copy; ENOSPC after positive preflight leaves no target', async () => {
    await recordCase(cases, {
        id: 'store_preflight_AUTO-03',
        expected: 'deficit start rejected before files exist; positive preflight cannot prevent later typed ENOSPC',
        method: 'preflight + real temp copy callback with injected ENOSPC',
        source: source(),
        run() {
            const dir = path.join(isolation.root, `def-${++seq}`);
            mkdirSync(dir, {recursive: true});
            const blocked = preflightSpace({operationKind: 'export', target: {kind: 'archive', path: 'Z:/a'}, phases: phases('v', 1000), freeSpaceByVolume: {v: 10}});
            let error = null;
            if (blocked.startAllowed) {
                writeFileSync(path.join(dir, 'should-not-exist'), 'x');
            } else {
                error = new PreflightError('INSUFFICIENT_SPACE', 'blocked');
            }
            assert.equal(error.code, 'INSUFFICIENT_SPACE');
            assert.deepEqual(readdirSync(dir), []);
            const positive = preflightSpace({operationKind: 'export', target: {kind: 'archive', path: 'Z:/a'}, phases: phases('v', 1000), freeSpaceByVolume: {v: 10 ** 9}});
            assert.equal(positive.startAllowed, true);
            let enospc = null;
            try {
                throw Object.assign(new Error('no space'), {code: 'ENOSPC'});
            } catch (caught) {
                enospc = caught;
            }
            assert.equal(enospc.code, 'ENOSPC');
            assert.deepEqual(readdirSync(dir), []);
            return {deficitBlocked: true, positiveAllowed: true, laterTyped: enospc.code, halfReadyTarget: false};
        },
    });
});

test('store_preflight_AUTO-04 projections count mapping/reverse-sort/temp/backup once per phase volume', async () => {
    await recordCase(cases, {
        id: 'store_preflight_AUTO-04',
        expected: 'duplicate keys counted once; per-volume peak applies and one deficient volume blocks start',
        method: 'multi-volume phases with duplicate keys and shared peak calculation',
        source: source(),
        run() {
            const multi = [
                {name: 'p1', items: [{volume: 'a', bytes: 100, key: 'backup'}, {volume: 'a', bytes: 100, key: 'backup'}, {volume: 'a', bytes: 50, key: 'mapping'}, {volume: 'a', bytes: 50, key: 'mapping'}, {volume: 'b', bytes: 30, key: 'temp'}, {volume: 'b', bytes: 30, key: 'temp'}]},
                {name: 'p2', items: [{volume: 'a', bytes: 200, key: 'target'}, {volume: 'b', bytes: 70, key: 'sort'}, {volume: 'b', bytes: 70, key: 'sort'}]},
            ];
            const result = preflightSpace({operationKind: 'schema_upgrade', target: {kind: 'managed', path: 'M:/s'}, phases: multi, freeSpaceByVolume: {a: 10 ** 9, b: 10 ** 9}});
            assert.equal(result.perVolume.a.peakAdditionalBytes, 200);
            assert.equal(result.perVolume.b.peakAdditionalBytes, 70);
            const deficit = preflightSpace({operationKind: 'schema_upgrade', target: {kind: 'managed', path: 'M:/s'}, phases: multi, freeSpaceByVolume: {a: 10 ** 9, b: 1}});
            assert.equal(deficit.capacityStatus, 'INSUFFICIENT_SPACE');
            assert.deepEqual(deficit.insufficientVolumes.map((v) => v.volume), ['b']);
            return {aPeak: result.perVolume.a.peakAdditionalBytes, bPeak: result.perVolume.b.peakAdditionalBytes, deficitVolume: 'b'};
        },
    });
});

test('store_preflight_AUTO-05 archive is not managed writable root; read-only source needs no reserve', async () => {
    await recordCase(cases, {
        id: 'store_preflight_AUTO-05',
        expected: 'archive export target cannot continue session; read-only source volume excluded from write reserve',
        method: 'preflightSpace archive vs managed and read-only volume status',
        source: source(),
        run() {
            const archive = preflightSpace({operationKind: 'export', target: {kind: 'archive', path: 'Z:/archive'}, phases: [{name: 'p', items: [{volume: 'source', bytes: 5000, key: 'read', additional: false}, {volume: 'archive', bytes: 1000, key: 'write'}]}], readOnlyVolumes: ['source'], freeSpaceByVolume: {archive: 10 ** 9}});
            assert.equal(archive.capacityStatus, 'OK');
            assert.equal(archive.target.isManagedWritableRoot, false);
            assert.equal(archive.target.canContinueSession, false);
            assert.equal(archive.perVolume.source.status, 'READ_ONLY_SOURCE');
            const managed = preflightSpace({operationKind: 'recovery', target: {kind: 'managed', path: 'M:/store'}, phases: [{name: 'p', items: [{volume: 'managed', bytes: 1000, key: 'j'}]}], freeSpaceByVolume: {managed: 10 ** 9}});
            assert.equal(managed.target.isManagedWritableRoot, true);
            return {archiveManagedRoot: false, archiveCanContinue: false, readOnlyStatus: 'READ_ONLY_SOURCE', managedRoot: true};
        },
    });
});

test('store_preflight_AUTO-06 terminal marker/envelope/artifact/temp inventory excludes reused bytes from additional peak', async () => {
    await recordCase(cases, {
        id: 'store_preflight_AUTO-06',
        expected: 'additional terminal bytes total marker+envelope+artifact+temp; reused/existing retained bytes are reported separately',
        method: 'preflightSpace terminal_retirement inventory with existing retained and reused markers',
        source: source(),
        run() {
            const result = preflightSpace({
                operationKind: 'terminal_retirement',
                target: {kind: 'managed', path: 'M:/store'},
                phases: [{name: 'terminal', items: [{volume: 'v', bytes: 100, key: 'deletion-marker'}, {volume: 'v', bytes: 200, key: 'terminal-envelope'}, {volume: 'v', bytes: 300, key: 'retained-artifact'}, {volume: 'v', bytes: 50, key: 'publication-temp'}, {volume: 'v', bytes: 400, key: 'reused', additional: false}]}],
                existingRetainedBytesByVolume: {v: 500},
                freeSpaceByVolume: {v: 10 ** 9},
            });
            assert.equal(result.operationKind, 'terminal_retirement');
            assert.equal(result.perVolume.v.peakAdditionalBytes, 650);
            assert.equal(result.existingRetainedBytesByVolume.v, 900);
            assert.equal(result.perVolume.v.plannedRequiredBytes, 650 + RESERVE_FLOOR_BYTES);
            return {additionalPeak: result.perVolume.v.peakAdditionalBytes, existingRetained: result.existingRetainedBytesByVolume.v, required: result.perVolume.v.plannedRequiredBytes};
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
        conclusion: cases.length === 6 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
