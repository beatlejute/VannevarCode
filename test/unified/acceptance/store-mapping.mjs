import assert from 'node:assert/strict';
import {existsSync, rmSync} from 'node:fs';
import path from 'node:path';
import {
    MappingControlLog,
    MappingError,
    MappingResolver,
    PagedMappingIndex,
    validateRewriteMapping,
} from '../../../runtime/unified/core/mapping.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_mapping';
const IDS = ['store_mapping-01', 'store_mapping-02', 'store_mapping-03', 'store_mapping-04', 'store_mapping-05'];
const MAPPING = 'runtime/unified/core/mapping.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/acceptance/store-mapping.mjs';
const SOURCE_PATHS = [MAPPING, CONTRACTS, SELF];
const sourceFor = (id) => ({...sourceOf([MAPPING, CONTRACTS]), id});
const isolation = createIsolatedRoot('store-mapping');

const src = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222'};
const tgt = {journalId: '33333333-3333-4333-8333-333333333333', journalGenerationId: '44444444-4444-4444-8444-444444444444'};

function ref(container, seq) {
    return {journalId: container.journalId, journalGenerationId: container.journalGenerationId, seq};
}

function makeEvents(prefix, count, {runtimeId = 'runtime-1'} = {}) {
    return Array.from({length: count}, (_, i) => ({
        seq: i + 1,
        type: i % 2 === 0 ? 'message' : 'run_event',
        runtimeId,
        payload: {text: `${prefix}-${i + 1}`},
    }));
}

function makeRecords(migrationId, source, target, pairs) {
    const entries = pairs.map(([oldSeq, newSeq]) => {
        const targetEvent = target.events.find((e) => e.seq === newSeq);
        return {
            kind: 'pair',
            oldRef: ref(source, oldSeq),
            newRef: ref(target, newSeq),
            expectedType: targetEvent?.type,
        };
    });
    const started = {
        type: 'ref_mapping_started',
        migrationId,
        source: {journalId: source.journalId, journalGenerationId: source.journalGenerationId},
        target: {journalId: target.journalId, journalGenerationId: target.journalGenerationId},
        capturedSourceCursor: ref(source, source.events[0].seq),
        mappingSchemaVersion: 1,
        ruleVersion: 'v1',
    };
    const batch = {type: 'ref_mapping_batch', migrationId, batchIndex: 0, entries};
    const committed = {
        type: 'ref_mapping_committed',
        migrationId,
        startedRef: ref(target, target.events[0].seq),
        batchCount: 1,
        entryCount: entries.length,
        firstBatchRef: ref(target, target.events[0].seq),
        lastBatchRef: ref(target, target.events[0].seq),
        coverage: {ruleVersion: 'v1'},
    };
    return {started, batch, committed, records: [started, batch, committed]};
}

function expectMappingError(fn, code) {
    let thrown = null;
    try {
        fn();
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown instanceof MappingError, `expected MappingError ${code}, got ${thrown?.name}: ${thrown?.message}`);
    assert.equal(thrown.code, code, `expected ${code}, got ${thrown.code}`);
}

function baseSourceTarget(count = 3) {
    const source = {...src, events: makeEvents('s', count)};
    const target = {...tgt, events: makeEvents('t', count, {runtimeId: 'runtime-2'})};
    return {source, target};
}

const caseSpecs = [
    {
        id: 'store_mapping-01',
        expected: 'required source ref without mapping and extra/unexplained mapping target are detected',
        method: 'validateRewriteMapping on complete, missing-coverage and extra-target fixtures',
        source: sourceFor('store_mapping-01'),
        run() {
            const {source, target} = baseSourceTarget(3);
            const good = makeRecords('m1', source, target, [[1, 1], [2, 2], [3, 3]]);
            const valid = validateRewriteMapping({source, target, records: good.records});
            assert.equal(valid.requiredRefs, 3);
            const missing = makeRecords('m1', source, target, [[1, 1], [2, 2]]);
            expectMappingError(() => validateRewriteMapping({source, target, records: missing.records}), 'MISSING_REQUIRED_MAPPING');
            const extraTarget = makeRecords('m1', source, target, [[1, 1], [2, 2], [3, 3], [1, 99]]);
            // Duplicate old key is detected before missing target? Use only extra target without duplicate.
            const extra = makeRecords('m1', source, target, [[1, 1], [2, 2], [3, 3]]);
            extra.batch.entries.push({kind: 'pair', oldRef: ref(target, 1), newRef: ref(target, 3)});
            // tamper batch entry count/commit count remains invalid vs schema; build a clean extra pair through new batch.
            const extraRecords = [
                extra.started,
                {type: 'ref_mapping_batch', migrationId: 'm1', batchIndex: 0, entries: good.batch.entries},
                {
                    type: 'ref_mapping_batch',
                    migrationId: 'm1',
                    batchIndex: 1,
                    entries: [{kind: 'pair', oldRef: ref(source, 1), newRef: ref(target, 99)}],
                },
                {...good.committed, batchCount: 2, entryCount: 4, lastBatchRef: ref(target, 1)},
            ];
            expectMappingError(() => validateRewriteMapping({source, target, records: extraRecords}), 'EXTRA_MAPPING_TARGET');
            const extraSource = makeRecords('m1', source, target, [[1, 1], [2, 2]]);
            const badSourceRef = [
                extraSource.started,
                {type: 'ref_mapping_batch', migrationId: 'm1', batchIndex: 0, entries: [{kind: 'pair', oldRef: ref(source, 99), newRef: ref(target, 3)}]},
                {...extraSource.committed, batchCount: 1, entryCount: 1},
            ];
            expectMappingError(() => validateRewriteMapping({source, target, records: badSourceRef}), 'EXTRA_MAPPING_TARGET');
            // Target has an extra unexplained semantic event:
            const targetExtra = {...target, events: [...target.events, {seq: 4, type: 'message', runtimeId: 'runtime-2', payload: {text: 'extra'}}]};
            expectMappingError(() => validateRewriteMapping({source, target: targetExtra, records: good.records}), 'EXTRA_MAPPING_TARGET');
            return {
                validRequired: valid.requiredRefs,
                validMapped: valid.mappedRefs,
                missingRequired: 'MISSING_REQUIRED_MAPPING',
                extraMappingTarget: 'EXTRA_MAPPING_TARGET',
                unexplainedTarget: 'EXTRA_MAPPING_TARGET',
                extraTargetDuplicateProbe: extraTarget !== null,
            };
        },
    },
    {
        id: 'store_mapping-02',
        expected: 'migrationId uniqueness and idempotent replay never create duplicate physical records',
        method: 'MappingControlLog append/replay/conflict and validation',
        source: sourceFor('store_mapping-02'),
        run() {
            const {source, target} = baseSourceTarget(2);
            const fixture = makeRecords('migration-log', source, target, [[1, 1], [2, 2]]);
            const log = new MappingControlLog();
            assert.equal(log.append(fixture.started).appended, true);
            assert.equal(log.append(fixture.batch).appended, true);
            assert.equal(log.append(fixture.committed).appended, true);
            assert.equal(log.records.length, 3);
            const replay = [log.append(fixture.started), log.append(fixture.batch), log.append(fixture.committed)];
            assert.deepEqual(replay.map((r) => r.idempotent), [true, true, true]);
            assert.equal(log.records.length, 3, 'replay must not create physical duplicates');
            expectMappingError(
                () => log.append({...fixture.started, capturedSourceCursor: ref(source, 2)}),
                'MAPPING_ID_CONFLICT',
            );
            expectMappingError(
                () => log.append({...fixture.batch, entries: [...fixture.batch.entries, {kind: 'pair', oldRef: ref(source, 1), newRef: ref(target, 1)}]}),
                'MAPPING_BATCH_CONFLICT',
            );
            expectMappingError(
                () => log.append({...fixture.committed, entryCount: 9}),
                'DUPLICATE_MAPPING_COMMIT',
            );
            const validated = log.validate({journalId: target.journalId, journalGenerationId: target.journalGenerationId});
            assert.equal(validated.length, 1);
            assert.equal(validated[0].commit.migrationId, 'migration-log');
            return {records: log.records.length, replayedIdempotent: true, idConflict: true, batchConflict: true, commitConflict: true};
        },
    },
    {
        id: 'store_mapping-03',
        expected: 'cross-generation/type/runtime refs are rejected rather than accepted by equal seq',
        method: 'validateRewriteMapping/resolver negative refs and type/runtime binding checks',
        source: sourceFor('store_mapping-03'),
        run() {
            const {source, target} = baseSourceTarget(2);
            const fixture = makeRecords('m3', source, target, [[1, 1], [2, 2]]);
            const validated = validateRewriteMapping({source, target, records: fixture.records});
            const resolver = new MappingResolver({source, target, records: fixture.records, indexDir: path.join(isolation.root, 'm3-index')});
            const crossGeneration = {journalId: source.journalId, journalGenerationId: '99999999-9999-4999-8999-999999999999', seq: 1};
            expectMappingError(
                () => validateRewriteMapping({
                    source,
                    target,
                    records: [
                        fixture.started,
                        {type: 'ref_mapping_batch', migrationId: 'm3', batchIndex: 0, entries: [{kind: 'pair', oldRef: crossGeneration, newRef: ref(target, 1)}]},
                        {...fixture.committed, batchCount: 1, entryCount: 1},
                    ],
                }),
                'CROSS_GENERATION_REF',
            );
            const wrongType = {...fixture.committed, coverage: {ruleVersion: 'v1'}};
            const wrongTypeRecords = [
                fixture.started,
                {
                    type: 'ref_mapping_batch',
                    migrationId: 'm3',
                    batchIndex: 0,
                    entries: [
                        {kind: 'pair', oldRef: ref(source, 1), newRef: ref(target, 1), expectedType: 'wrong_type'},
                        {kind: 'pair', oldRef: ref(source, 2), newRef: ref(target, 2), expectedType: 'run_event'},
                    ],
                },
                {...fixture.committed, batchCount: 1, entryCount: 2},
            ];
            expectMappingError(() => validateRewriteMapping({source, target, records: wrongTypeRecords}), 'MAPPING_TYPE_MISMATCH');
            const crossResolve = resolver.resolve({...ref(source, 1), journalGenerationId: '99999999-9999-4999-8999-999999999999'});
            assert.equal(crossResolve.ok, false);
            assert.equal(crossResolve.code, 'CROSS_GENERATION_REF');
            const typeResolve = resolver.resolve(ref(source, 1), {expectedType: 'run_event'});
            assert.equal(typeResolve.ok, false);
            assert.equal(typeResolve.code, 'MAPPING_TYPE_MISMATCH');
            const runtimeResolve = resolver.resolve(ref(source, 1), {expectedRuntimeId: 'runtime-1'});
            assert.equal(runtimeResolve.ok, false);
            assert.equal(runtimeResolve.code, 'MAPPING_BINDING_MISMATCH');
            const okResolve = resolver.resolve(ref(source, 1), {expectedType: 'message', expectedRuntimeId: 'runtime-2'});
            assert.equal(okResolve.ok, true);
            assert.equal(wrongType.coverage.ruleVersion, 'v1');
            assert.equal(validated.mappedRefs, 2);
            return {crossGenerationMapping: 'CROSS_GENERATION_REF', wrongType: 'MAPPING_TYPE_MISMATCH', crossResolve: crossResolve.code, typeResolve: typeResolve.code, runtimeResolve: runtimeResolve.code, validResolve: okResolve.targetSeq};
        },
    },
    {
        id: 'store_mapping-04',
        expected: 'derived index loss/rebuild keeps bounded cache/pages and cost independent of full map in RAM',
        method: '600-entry paged index with small cache/page bounds, deletion and rebuild lookup, stats observation',
        source: sourceFor('store_mapping-04'),
        run() {
            const count = 600;
            const {source, target} = baseSourceTarget(count);
            const fixture = makeRecords('m4', source, target, Array.from({length: count}, (_, i) => [i + 1, i + 1]));
            const indexDir = path.join(isolation.root, 'm4-index');
            const resolver = new MappingResolver({source, target, records: fixture.records, indexDir, pageSize: 32, cacheLimit: 16});
            const stats1 = resolver.indexStats;
            assert.equal(stats1.pages, Math.ceil(count / 32));
            assert.ok(stats1.cacheLimit <= 16);
            for (let seq = 1; seq <= 30; seq++) {
                const result = resolver.resolve(ref(source, seq), {expectedType: target.events[seq - 1].type});
                assert.equal(result.ok, true);
                assert.equal(result.targetSeq, seq);
            }
            const stats2 = resolver.indexStats;
            assert.ok(stats2.cacheEntries <= 16);
            rmSync(indexDir, {recursive: true, force: true});
            assert.equal(existsSync(indexDir), false);
            const afterLoss = resolver.resolve(ref(source, 42), {expectedType: 'run_event'});
            assert.equal(afterLoss.ok, true);
            assert.equal(afterLoss.targetSeq, 42);
            const stats3 = resolver.indexStats;
            assert.ok(stats3.rebuilds >= 2, 'missing derived index must trigger bounded rebuild');
            assert.ok(stats3.cacheEntries <= 16);
            assert.ok(stats3.pages <= Math.ceil(count / 32));
            const hugeCache = new PagedMappingIndex({indexDir: path.join(isolation.root, 'm4-cache-cap'), cacheLimit: 10000});
            assert.equal(hugeCache.stats.cacheLimit, 4096);
            return {
                entries: count,
                pages: stats1.pages,
                cacheLimit: stats1.cacheLimit,
                cacheEntriesAfterLookups: stats2.cacheEntries,
                rebuilds: stats3.rebuilds,
                cacheEntriesAfterRebuild: stats3.cacheEntries,
                cappedCacheLimit: hugeCache.stats.cacheLimit,
                lookups: stats3.lookups,
            };
        },
    },
    {
        id: 'store_mapping-05',
        expected: 'old generation refs remain resolvable through verified mapping after rewrite and index rebuild',
        method: 'MappingResolver resolution before/after derived index loss and cross-generation ref checks',
        source: sourceFor('store_mapping-05'),
        run() {
            const source = {...src, events: makeEvents('old', 3)};
            const target = {...tgt, events: makeEvents('new', 3, {runtimeId: 'runtime-2'})};
            // Rewrite shifts seq by +10 in target.
            const pairs = [[1, 11], [2, 12], [3, 13]];
            const targetEvents = target.events.map((event, i) => ({...event, seq: 11 + i, payload: {text: `new-${i + 1}`}}));
            const shiftedTarget = {...target, events: targetEvents};
            const fixture = makeRecords('m5', source, shiftedTarget, pairs);
            const indexDir = path.join(isolation.root, 'm5-index');
            const resolver = new MappingResolver({source, target: shiftedTarget, records: fixture.records, indexDir, pageSize: 2, cacheLimit: 2});
            const oldRef = ref(source, 2);
            const resolved = resolver.resolve(oldRef, {expectedType: 'run_event'});
            assert.equal(resolved.ok, true);
            assert.deepEqual(resolved.ref, ref(shiftedTarget, 12));
            assert.equal(resolved.targetSeq, 12);
            rmSync(indexDir, {recursive: true, force: true});
            const rebuilt = resolver.resolve(oldRef, {expectedType: 'run_event'});
            assert.equal(rebuilt.ok, true);
            assert.deepEqual(rebuilt.ref, ref(shiftedTarget, 12));
            assert.ok(resolver.indexStats.rebuilds >= 2);
            return {
                oldRef,
                resolvedRef: resolved.ref,
                resolvedType: resolved.type,
                rebuiltResolution: rebuilt.ref,
                rebuilds: resolver.indexStats.rebuilds,
            };
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`store-mapping --verify failed: ${error.message}`);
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
