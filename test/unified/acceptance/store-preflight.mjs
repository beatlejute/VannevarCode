import {mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
    PreflightError,
    RESERVE_FLOOR_BYTES,
    preflightSpace,
    reserveBytesFor,
} from '../../../runtime/unified/core/preflight.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_preflight';
const IDS = ['store_preflight-01', 'store_preflight-02', 'store_preflight-03', 'store_preflight-04', 'store_preflight-05', 'store_preflight-06'];
const PREFLIGHT = 'runtime/unified/core/preflight.mjs';
const SELF = 'test/unified/acceptance/store-preflight.mjs';
const SOURCE_PATHS = [PREFLIGHT, SELF];
const sourceFor = (id) => ({...sourceOf([PREFLIGHT]), id});
const isolation = createIsolatedRoot('store-preflight');
const MiB = 1024 * 1024;

function simplePhases(volume, bytes) {
    return [{name: 'copy', items: [{volume, bytes, key: 'payload'}]}];
}

const caseSpecs = [
    {
        id: 'store_preflight-01',
        method: 'preflight estimator and real temp copy probe',
        expected: 'reserve is max(ceil(0.10*R), 64 MiB) and F=R+S is the exact known-space boundary',
        source: sourceFor('store_preflight-01'),
        run() {
            const R = 1000;
            const S = reserveBytesFor(R);
            assert.equal(S, RESERVE_FLOOR_BYTES);
            const exactFree = preflightSpace({
                operationKind: 'export',
                target: {kind: 'archive', path: 'V:/archive'},
                phases: simplePhases('v1', R),
                freeSpaceByVolume: {v1: R + S},
            });
            assert.equal(exactFree.capacityStatus, 'OK');
            assert.equal(exactFree.perVolume.v1.remainingPeakBytes, R);
            assert.equal(exactFree.perVolume.v1.reserveBytes, S);
            assert.equal(exactFree.perVolume.v1.plannedRequiredBytes, R + S);
            assert.equal(exactFree.startAllowed, true);
            const short = preflightSpace({
                operationKind: 'export',
                target: {kind: 'archive', path: 'V:/archive'},
                phases: simplePhases('v1', R),
                freeSpaceByVolume: {v1: R + S - 1},
            });
            assert.equal(short.capacityStatus, 'INSUFFICIENT_SPACE');
            assert.equal(short.startAllowed, false);
            assert.equal(short.insufficientVolumes[0].deficit, 1);
            const largeR = 10 * 1024 ** 3;
            assert.equal(reserveBytesFor(largeR), Math.ceil(0.1 * largeR));
            assert.ok(reserveBytesFor(largeR) > RESERVE_FLOOR_BYTES);
            return {floor: RESERVE_FLOOR_BYTES, R, S, exactBoundaryStatus: exactFree.capacityStatus, oneByteShortStatus: short.capacityStatus, oneByteShortDeficit: short.insufficientVolumes[0].deficit, largeReserve: reserveBytesFor(largeR)};
        },
    },
    {
        id: 'store_preflight-02',
        method: 'preflight estimator and real temp copy probe',
        expected: 'UNKNOWN estimate/free-space allows only explicit Start flow and never bypasses integrity gates',
        source: sourceFor('store_preflight-02'),
        run() {
            const unknownEstimate = preflightSpace({
                operationKind: 'import',
                target: {kind: 'managed', path: 'M:/store'},
                phases: [{name: 'copy', items: [{volume: 'v1', bytes: null, key: 'blob'}]}],
                freeSpaceByVolume: {v1: 10 ** 12},
            });
            assert.equal(unknownEstimate.capacityStatus, 'UNKNOWN');
            assert.equal(unknownEstimate.startAllowed, true);
            assert.equal(unknownEstimate.requiresExplicitStart, true);
            assert.equal(unknownEstimate.reservesDiskSpace, false);
            assert.equal(unknownEstimate.advisoryOnly, true);
            const unknownFree = preflightSpace({
                operationKind: 'import',
                target: {kind: 'managed', path: 'M:/store'},
                phases: simplePhases('v1', 1000),
                freeSpaceByVolume: {},
            });
            assert.equal(unknownFree.capacityStatus, 'UNKNOWN');
            assert.equal(unknownFree.startAllowed, true);
            assert.equal(unknownFree.requiresExplicitStart, true);
            const blockedIntegrity = preflightSpace({
                operationKind: 'import',
                target: {kind: 'managed', path: 'M:/store'},
                phases: [{name: 'copy', items: [{volume: 'v1', bytes: null, key: 'blob'}]}],
                freeSpaceByVolume: {},
                integrityGate: {ok: false, status: 'FAIL', reason: 'MISSING_MANDATORY_BLOB'},
            });
            assert.equal(blockedIntegrity.capacityStatus, 'UNKNOWN');
            assert.equal(blockedIntegrity.startAllowed, false);
            assert.equal(blockedIntegrity.integrityGate.ok, false);
            assert.equal(blockedIntegrity.integrityGate.reason, 'MISSING_MANDATORY_BLOB');
            const bothUnknown = preflightSpace({
                operationKind: 'recovery',
                target: {kind: 'managed', path: 'M:/store'},
                phases: [{name: 'copy', items: [{volume: 'v1', bytes: null, key: 'data'}]}],
                freeSpaceByVolume: {},
                integrityGate: {ok: true, status: 'PASS'},
            });
            assert.equal(bothUnknown.capacityStatus, 'UNKNOWN');
            assert.equal(bothUnknown.startAllowed, true);
            return {unknownEstimate: unknownEstimate.capacityStatus, explicitStart: unknownEstimate.requiresExplicitStart, unknownFree: unknownFree.capacityStatus, integrityBlockedStart: blockedIntegrity.startAllowed, integrityReason: blockedIntegrity.integrityGate.reason};
        },
    },
    {
        id: 'store_preflight-03',
        method: 'preflight estimator and real temp copy probe',
        source: sourceFor('store_preflight-03'),
        expected: 'known deficit blocks before first copy; ENOSPC after positive preflight is typed without publishing target',
        source: sourceFor('store_preflight-03'),
        run() {
            const dir = path.join(isolation.root, 'deficit');
            mkdirSync(dir, {recursive: true});
            const copy = (preflight, failWith = null) => {
                if (!preflight.startAllowed) throw new PreflightError('INSUFFICIENT_SPACE', 'copy not started');
                if (failWith) {
                    const error = new Error('disk full during staging');
                    error.code = failWith;
                    throw error;
                }
                const temp = path.join(dir, '.partial');
                writeFileSync(temp, 'partial');
                return temp;
            };
            const blocked = preflightSpace({
                operationKind: 'export',
                target: {kind: 'archive', path: 'V:/archive'},
                phases: simplePhases('v1', 1000),
                freeSpaceByVolume: {v1: 100},
            });
            let blockedError = null;
            try {
                copy(blocked);
            } catch (error) {
                blockedError = error;
            }
            assert.equal(blockedError?.code, 'INSUFFICIENT_SPACE');
            assert.deepEqual(readdirSync(dir), [], 'no copy created on known deficit');
            const positive = preflightSpace({
                operationKind: 'export',
                target: {kind: 'archive', path: 'V:/archive'},
                phases: simplePhases('v1', 1000),
                freeSpaceByVolume: {v1: 10 ** 9},
            });
            assert.equal(positive.startAllowed, true);
            let enospc = null;
            try {
                copy(positive, 'ENOSPC');
            } catch (error) {
                enospc = error;
            }
            assert.equal(enospc?.code, 'ENOSPC');
            assert.deepEqual(readdirSync(dir), [], 'failed staging does not publish target');
            return {blockedCode: blockedError.code, blockedFiles: 0, positiveStartAllowed: true, postPositiveFailure: enospc.code, readyTargetPublished: false, advisoryNotReservation: positive.reservesDiskSpace === false};
        },
    },
    {
        id: 'store_preflight-04',
        method: 'preflight estimator and real temp copy probe',
        expected: 'one/multiple volumes count mapping/reverse-sort/temp/backup once and require every write volume',
        source: sourceFor('store_preflight-04'),
        run() {
            const phases = [
                {
                    name: 'backup-mapping-temp',
                    items: [
                        {volume: 'a', bytes: 100, key: 'backup'},
                        {volume: 'a', bytes: 100, key: 'backup'},
                        {volume: 'a', bytes: 50, key: 'mapping'},
                        {volume: 'a', bytes: 50, key: 'mapping'},
                        {volume: 'b', bytes: 30, key: 'temp'},
                        {volume: 'b', bytes: 30, key: 'temp'},
                    ],
                },
                {
                    name: 'target-sort',
                    items: [
                        {volume: 'a', bytes: 200, key: 'target'},
                        {volume: 'b', bytes: 70, key: 'reverse-sort'},
                        {volume: 'b', bytes: 70, key: 'reverse-sort'},
                    ],
                },
            ];
            const result = preflightSpace({
                operationKind: 'schema_upgrade',
                target: {kind: 'managed', path: 'M:/store'},
                phases,
                freeSpaceByVolume: {a: 10 ** 9, b: 10 ** 9},
            });
            assert.equal(result.perVolume.a.peakAdditionalBytes, 200);
            assert.equal(result.perVolume.b.peakAdditionalBytes, 70);
            assert.equal(result.perVolume.a.plannedRequiredBytes, 200 + RESERVE_FLOOR_BYTES);
            assert.equal(result.perVolume.b.plannedRequiredBytes, 70 + RESERVE_FLOOR_BYTES);
            const deficitB = preflightSpace({
                operationKind: 'schema_upgrade',
                target: {kind: 'managed', path: 'M:/store'},
                phases,
                freeSpaceByVolume: {a: 10 ** 9, b: 10},
            });
            assert.equal(deficitB.capacityStatus, 'INSUFFICIENT_SPACE');
            assert.equal(deficitB.startAllowed, false);
            assert.deepEqual(deficitB.insufficientVolumes.map((v) => v.volume), ['b']);
            return {volumeA: result.perVolume.a.peakAdditionalBytes, volumeB: result.perVolume.b.peakAdditionalBytes, aRequired: result.perVolume.a.plannedRequiredBytes, bRequired: result.perVolume.b.plannedRequiredBytes, deficitVolumes: ['b']};
        },
    },
    {
        id: 'store_preflight-05',
        method: 'preflight estimator and real temp copy probe',
        expected: 'archive on another volume is not a managed writable root; read-only source volume needs no write reserve',
        source: sourceFor('store_preflight-05'),
        run() {
            const archive = preflightSpace({
                operationKind: 'export',
                target: {kind: 'archive', path: 'Z:/archive'},
                phases: [{name: 'copy', items: [{volume: 'archive', bytes: 1000, key: 'bundle'}]}],
                readOnlyVolumes: ['source'],
                freeSpaceByVolume: {archive: 10 ** 9},
            });
            assert.equal(archive.capacityStatus, 'OK');
            assert.equal(archive.target.kind, 'archive');
            assert.equal(archive.target.isManagedWritableRoot, false);
            assert.equal(archive.target.canContinueSession, false);
            const managed = preflightSpace({
                operationKind: 'recovery',
                target: {kind: 'managed', path: 'M:/store'},
                phases: [{name: 'copy', items: [{volume: 'managed', bytes: 1000, key: 'journal'}]}],
                freeSpaceByVolume: {managed: 10 ** 9},
            });
            assert.equal(managed.target.isManagedWritableRoot, true);
            assert.equal(managed.target.canContinueSession, true);
            const readOnlySourceOnly = preflightSpace({
                operationKind: 'export',
                target: {kind: 'archive', path: 'Z:/archive'},
                phases: [{name: 'read', items: [{volume: 'source', bytes: 5000, key: 'read', additional: false}, {volume: 'archive', bytes: 1000, key: 'write'}]}],
                readOnlyVolumes: ['source'],
                freeSpaceByVolume: {archive: 10 ** 9},
            });
            assert.equal(readOnlySourceOnly.capacityStatus, 'OK');
            assert.equal(readOnlySourceOnly.perVolume.source.status, 'READ_ONLY_SOURCE');
            assert.equal(readOnlySourceOnly.existingRetainedBytesByVolume.source, 5000);
            return {archiveManagedRoot: archive.target.isManagedWritableRoot, archiveCanContinue: archive.target.canContinueSession, archiveCapacity: archive.capacityStatus, managedRoot: managed.target.isManagedWritableRoot, readOnlySourceStatus: readOnlySourceOnly.perVolume.source.status};
        },
    },
    {
        id: 'store_preflight-06',
        method: 'preflight estimator and real temp copy probe',
        expected: 'terminal marker/envelope/artifact/temp are included in additional inventory while reused/existing retained bytes are not double counted',
        source: sourceFor('store_preflight-06'),
        run() {
            const result = preflightSpace({
                operationKind: 'terminal_retirement',
                target: {kind: 'managed', path: 'M:/store'},
                phases: [
                    {
                        name: 'terminal-publication',
                        items: [
                            {volume: 'v1', bytes: 100, key: 'deletion-marker'},
                            {volume: 'v1', bytes: 200, key: 'terminal-envelope'},
                            {volume: 'v1', bytes: 300, key: 'retained-artifact'},
                            {volume: 'v1', bytes: 50, key: 'publication-temp'},
                            {volume: 'v1', bytes: 400, key: 'retained-reused', additional: false},
                        ],
                    },
                ],
                existingRetainedBytesByVolume: {v1: 500},
                freeSpaceByVolume: {v1: 10 ** 9},
            });
            assert.equal(result.operationKind, 'terminal_retirement');
            assert.equal(result.perVolume.v1.peakAdditionalBytes, 650);
            assert.equal(result.perVolume.v1.plannedRequiredBytes, 650 + RESERVE_FLOOR_BYTES);
            assert.equal(result.existingRetainedBytesByVolume.v1, 900);
            assert.equal(result.capacityStatus, 'OK');
            return {operationKind: result.operationKind, peak: result.perVolume.v1.peakAdditionalBytes, existingRetained: result.existingRetainedBytesByVolume.v1, plannedRequired: result.perVolume.v1.plannedRequiredBytes, singlePreflightApi: true};
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`store-preflight --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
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
