import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, rmSync} from 'node:fs';
import path from 'node:path';
import {
    MappingControlLog,
    MappingError,
    MappingResolver,
    PagedMappingIndex,
    validateRewriteMapping,
} from '../../runtime/unified/core/mapping.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_mapping_AUTO';
const MAPPING = 'runtime/unified/core/mapping.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/store-mapping.test.mjs';
const SOURCE_PATHS = [MAPPING, CONTRACTS, SELF];
const source = () => sourceOf([MAPPING, CONTRACTS, SELF]);
const isolation = createIsolatedRoot('store-mapping-auto');
const cases = [];
let seq = 0;
const src = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222'};
const tgt = {journalId: '33333333-3333-4333-8333-333333333333', journalGenerationId: '44444444-4444-4444-8444-444444444444'};

function ref(c, s) {
    return {journalId: c.journalId, journalGenerationId: c.journalGenerationId, seq: s};
}
function makeEvents(prefix, count, runtimeId = 'runtime-1') {
    return Array.from({length: count}, (_, i) => ({seq: i + 1, type: i % 2 === 0 ? 'message' : 'run_event', runtimeId, payload: {text: `${prefix}-${i + 1}`}}));
}
function fixtures(count = 3, targetShift = 0) {
    const source = {...src, events: makeEvents('s', count)};
    const target = {...tgt, events: makeEvents('t', count, 'runtime-2').map((e, i) => ({...e, seq: e.seq + targetShift}))};
    const pairs = Array.from({length: count}, (_, i) => [i + 1, i + 1 + targetShift]);
    const entries = pairs.map(([oldSeq, newSeq]) => ({kind: 'pair', oldRef: ref(source, oldSeq), newRef: ref(target, newSeq), expectedType: target.events.find((e) => e.seq === newSeq).type}));
    const started = {type: 'ref_mapping_started', migrationId: `m-${++seq}`, source: {journalId: source.journalId, journalGenerationId: source.journalGenerationId}, target: {journalId: target.journalId, journalGenerationId: target.journalGenerationId}, capturedSourceCursor: ref(source, 1), mappingSchemaVersion: 1, ruleVersion: 'v1'};
    const batch = {type: 'ref_mapping_batch', migrationId: started.migrationId, batchIndex: 0, entries};
    const committed = {type: 'ref_mapping_committed', migrationId: started.migrationId, startedRef: ref(target, target.events[0].seq), batchCount: 1, entryCount: entries.length, firstBatchRef: ref(target, target.events[0].seq), lastBatchRef: ref(target, target.events[0].seq), coverage: {ruleVersion: 'v1'}};
    return {source, target, started, batch, committed, records: [started, batch, committed], entries, pairs};
}
function expectCode(fn, code) {
    let error = null;
    try {
        fn();
    } catch (caught) {
        error = caught;
    }
    assert.ok(error instanceof MappingError);
    assert.equal(error.code, code);
}

test('store_mapping_AUTO-01 missing mapping and extra target are detected', async () => {
    await recordCase(cases, {
        id: 'store_mapping_AUTO-01',
        expected: 'uncovered required source ref and unexplained/extra target mapping fail validation',
        method: 'validateRewriteMapping valid and negative fixtures',
        source: source(),
        run() {
            const f = fixtures(3);
            const valid = validateRewriteMapping({source: f.source, target: f.target, records: f.records});
            assert.equal(valid.requiredRefs, 3);
            const missingBatch = {...f.batch, entries: f.entries.slice(0, 2)};
            expectCode(() => validateRewriteMapping({source: f.source, target: f.target, records: [f.started, missingBatch, {...f.committed, entryCount: 2}]}), 'MISSING_REQUIRED_MAPPING');
            const extraRecords = [
                f.started,
                {type: 'ref_mapping_batch', migrationId: f.started.migrationId, batchIndex: 0, entries: f.entries},
                {type: 'ref_mapping_batch', migrationId: f.started.migrationId, batchIndex: 1, entries: [{kind: 'pair', oldRef: ref(f.source, 1), newRef: ref(f.target, 99)}]},
                {...f.committed, batchCount: 2, entryCount: 4, lastBatchRef: ref(f.target, f.target.events[0].seq)},
            ];
            expectCode(() => validateRewriteMapping({source: f.source, target: f.target, records: extraRecords}), 'EXTRA_MAPPING_TARGET');
            const extraTarget = {...f.target, events: [...f.target.events, {seq: 4, type: 'message', runtimeId: 'runtime-2', payload: {}}]};
            expectCode(() => validateRewriteMapping({source: f.source, target: extraTarget, records: f.records}), 'EXTRA_MAPPING_TARGET');
            return {required: valid.requiredRefs, missing: 'MISSING_REQUIRED_MAPPING', extraTarget: 'EXTRA_MAPPING_TARGET'};
        },
    });
});

test('store_mapping_AUTO-02 migrationId uniqueness and idempotent replay produce no physical duplicates', async () => {
    await recordCase(cases, {
        id: 'store_mapping_AUTO-02',
        expected: 'same control records replay idempotently; conflicting start/batch/commit reject without adding records',
        method: 'MappingControlLog append/replay/conflict and validation',
        source: source(),
        run() {
            const f = fixtures(2);
            const log = new MappingControlLog();
            for (const record of f.records) assert.equal(log.append(record).appended, true);
            for (const record of f.records) assert.equal(log.append(record).idempotent, true);
            assert.equal(log.records.length, 3);
            expectCode(() => log.append({...f.started, capturedSourceCursor: ref(f.source, 2)}), 'MAPPING_ID_CONFLICT');
            expectCode(() => log.append({...f.batch, entries: [...f.batch.entries].reverse()}), 'MAPPING_BATCH_CONFLICT');
            expectCode(() => log.append({...f.committed, entryCount: 5}), 'DUPLICATE_MAPPING_COMMIT');
            const validated = log.validate({journalId: f.target.journalId, journalGenerationId: f.target.journalGenerationId});
            assert.equal(validated.length, 1);
            return {records: log.records.length, replayIdempotent: true, conflictsTyped: true, validated: validated[0].commit.migrationId};
        },
    });
});

test('store_mapping_AUTO-03 cross-generation/type/runtime refs are rejected', async () => {
    await recordCase(cases, {
        id: 'store_mapping_AUTO-03',
        expected: 'refs with matching seq but wrong generation/type/runtime are rejected',
        method: 'validateRewriteMapping and MappingResolver negative checks',
        source: source(),
        run() {
            const f = fixtures(2);
            const indexDir = path.join(isolation.root, `idx3-${seq}`);
            const resolver = new MappingResolver({source: f.source, target: f.target, records: f.records, indexDir});
            const cross = resolver.resolve({...ref(f.source, 1), journalGenerationId: '99999999-9999-4999-8999-999999999999'});
            assert.equal(cross.code, 'CROSS_GENERATION_REF');
            const badType = resolver.resolve(ref(f.source, 1), {expectedType: 'run_event'});
            assert.equal(badType.code, 'MAPPING_TYPE_MISMATCH');
            const badRuntime = resolver.resolve(ref(f.source, 1), {expectedRuntimeId: 'runtime-1'});
            assert.equal(badRuntime.code, 'MAPPING_BINDING_MISMATCH');
            const good = resolver.resolve(ref(f.source, 1), {expectedType: 'message', expectedRuntimeId: 'runtime-2'});
            assert.equal(good.ok, true);
            expectCode(
                () =>
                    validateRewriteMapping({
                        source: f.source,
                        target: f.target,
                        records: [
                            f.started,
                            {type: 'ref_mapping_batch', migrationId: f.started.migrationId, batchIndex: 0, entries: [{kind: 'pair', oldRef: {journalId: f.source.journalId, journalGenerationId: '99999999-9999-4999-8999-999999999999', seq: 1}, newRef: ref(f.target, 1)}]},
                            {...f.committed, batchCount: 1, entryCount: 1},
                        ],
                    }),
                'CROSS_GENERATION_REF',
            );
            return {cross: cross.code, type: badType.code, runtime: badRuntime.code, valid: good.targetSeq};
        },
    });
});

test('store_mapping_AUTO-04 paged index loss/rebuild stays bounded', async () => {
    await recordCase(cases, {
        id: 'store_mapping_AUTO-04',
        expected: 'index pages and cache stay bounded, missing index rebuilds once from authoritative entries and resolves',
        method: '600-entry paged index with cache/page limits and deletion/rebuild',
        source: source(),
        run() {
            const count = 600;
            const f = fixtures(count);
            const indexDir = path.join(isolation.root, `idx4-${seq}`);
            const resolver = new MappingResolver({source: f.source, target: f.target, records: f.records, indexDir, pageSize: 32, cacheLimit: 16});
            assert.equal(resolver.indexStats.pages, Math.ceil(count / 32));
            assert.ok(resolver.indexStats.cacheLimit <= 16);
            for (let i = 1; i <= 20; i++) {
                const result = resolver.resolve(ref(f.source, i), {expectedType: f.target.events[i - 1].type});
                assert.equal(result.ok, true);
            }
            assert.ok(resolver.indexStats.cacheEntries <= 16);
            rmSync(indexDir, {recursive: true, force: true});
            assert.equal(existsSync(indexDir), false);
            const rebuilt = resolver.resolve(ref(f.source, 50), {expectedType: f.target.events[49].type});
            assert.equal(rebuilt.ok, true);
            assert.ok(resolver.indexStats.rebuilds >= 2);
            assert.ok(resolver.indexStats.cacheEntries <= 16);
            const cap = new PagedMappingIndex({indexDir: path.join(isolation.root, `idx4cap-${seq}`), cacheLimit: 9999});
            assert.equal(cap.stats.cacheLimit, 4096);
            return {entries: count, pages: resolver.indexStats.pages, cacheLimit: 16, rebuilds: resolver.indexStats.rebuilds, cacheEntries: resolver.indexStats.cacheEntries, cappedLimit: cap.stats.cacheLimit};
        },
    });
});

test('store_mapping_AUTO-05 rewritten generation refs stay resolvable through mapping', async () => {
    await recordCase(cases, {
        id: 'store_mapping_AUTO-05',
        expected: 'old EventRef resolves to shifted target ref before and after derived index loss',
        method: 'MappingResolver resolution across index deletion/rebuild',
        source: source(),
        run() {
            const f = fixtures(3, 10);
            const indexDir = path.join(isolation.root, `idx5-${seq}`);
            const resolver = new MappingResolver({source: f.source, target: f.target, records: f.records, indexDir, pageSize: 2, cacheLimit: 2});
            const oldRef = ref(f.source, 2);
            const first = resolver.resolve(oldRef, {expectedType: 'run_event'});
            assert.equal(first.ok, true);
            assert.equal(first.targetSeq, 12);
            assert.deepEqual(first.ref, ref(f.target, 12));
            rmSync(indexDir, {recursive: true, force: true});
            const second = resolver.resolve(oldRef, {expectedType: 'run_event'});
            assert.equal(second.ok, true);
            assert.deepEqual(second.ref, ref(f.target, 12));
            assert.ok(resolver.indexStats.rebuilds >= 2);
            return {oldRef, resolvedRef: first.ref, rebuiltRef: second.ref, rebuilds: resolver.indexStats.rebuilds};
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
