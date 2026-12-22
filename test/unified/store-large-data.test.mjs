import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, statSync, truncateSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {
    BoundedPageReader,
    BlobStore,
    StorageError,
    measureStoreBytes,
    projectCurrentAuthority,
} from '../../runtime/unified/core/storage.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_large_data_AUTO';
const STORAGE = 'runtime/unified/core/storage.mjs';
const SELF = 'test/unified/store-large-data.test.mjs';
const SOURCE_PATHS = [STORAGE, SELF];
const source = () => sourceOf([STORAGE, SELF]);
const isolation = createIsolatedRoot('store-large-data-auto');
const cases = [];
let seq = 0;

function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}

test('store_large_data_AUTO-01 blob/ref lifetime survives cancel and crash', async () => {
    await recordCase(cases, {
        id: 'store_large_data_AUTO-01',
        expected: 'cancel cleans temp; crash retains flushed temp; existing blob/reference remain readable and GC retains it',
        method: 'BlobStore publish/ref/cancel/crash/recover/gc operations',
        source: source(),
        run() {
            const root = freshDir('blob');
            const store = new BlobStore({rootDir: root});
            const bytes = Buffer.from('blob-content');
            const published = store.publishBlob(bytes);
            const digest = published.value.sha256;
            store.addReference({refId: 'r1', sha256: digest});
            const cancel = new BlobStore({rootDir: root, hooks: {beforeCommit: () => 'cancel'}}).publishBlob(Buffer.from('cancel-me'));
            assert.equal(cancel.error.code, 'CANCELLED');
            assert.equal(cancel.error.tempCleaned, true);
            assert.deepEqual(store.listTempFiles(), []);
            const crash = new BlobStore({
                rootDir: root,
                hooks: {
                    beforeCommit() {
                        const error = new Error('crash');
                        error.code = 'SIMULATED_CRASH';
                        throw error;
                    },
                },
            });
            let thrown = null;
            try {
                crash.publishBlob(Buffer.from('crash-me'));
            } catch (error) {
                thrown = error;
            }
            assert.ok(thrown instanceof StorageError);
            assert.equal(thrown.detail.tempRetained, true);
            assert.equal(store.recoverTemps().count, 1);
            assert.ok(store.readBlobRange(digest).bytes.equals(bytes));
            const gc = store.gc({now: Date.now() + 120_000, tempGraceMs: 60_000});
            assert.ok(gc.retainedBlobs.includes(digest));
            assert.equal(gc.removedTemps.length, 1);
            return {cancelCleaned: true, crashTempRetained: true, referencedBlobKept: true, ref: store.readReference('r1').sha256};
        },
    });
});

test('store_large_data_AUTO-02 historical refs not materialized into current authority', async () => {
    await recordCase(cases, {
        id: 'store_large_data_AUTO-02',
        expected: 'streaming projection ignores historical owner refs and keeps resident authority state bounded',
        method: 'projectCurrentAuthority over 5000 historical events and few current events',
        source: source(),
        run() {
            const events = [];
            for (let i = 0; i < 5000; i++) events.push({type: 'tool_intent', ownerEpoch: 1, ownerId: 'old', payload: {operationId: `old-${i}`, ref: {journalId: 'j', seq: i + 1}}});
            events.push({type: 'runtime_started', ownerEpoch: 2, ownerId: 'now', payload: {runtimeId: 'rt'}});
            events.push({type: 'tool_intent', ownerEpoch: 2, ownerId: 'now', payload: {operationId: 'now-op'}});
            const result = projectCurrentAuthority(events, {currentOwnerEpoch: 2, currentOwnerId: 'now'});
            assert.equal(result.historicalIgnored, 5000);
            assert.equal(result.historicalRefsMaterialized, 0);
            assert.ok(result.authorityEntries.length <= 2);
            assert.ok(result.maxResidentEntries <= 2);
            assert.equal(JSON.stringify(result).includes('old-'), false);
            return {historicalIgnored: result.historicalIgnored, authorityEntries: result.authorityEntries.length, maxResident: result.maxResidentEntries};
        },
    });
});

test('store_large_data_AUTO-03 bounded paging/owning-set measured; integration targets stay external', async () => {
    await recordCase(cases, {
        id: 'store_large_data_AUTO-03',
        expected: 'paging reader reports bounded resident bytes and owning buffers after stream; 250 MiB/1 GiB targets not claimed',
        method: 'BoundedPageReader over fixture file with owning-set observation',
        source: source(),
        run() {
            const dir = freshDir('page');
            const file = path.join(dir, 'f.bin');
            writeFileSync(file, Buffer.alloc(128 * 1024, 3));
            const reader = new BoundedPageReader({filePath: file, pageSize: 16 * 1024});
            let pages = 0;
            const streamed = reader.stream({pageSize: 16 * 1024, onPage() {
                pages += 1;
            }});
            assert.equal(streamed.ok, true);
            assert.equal(pages, 8);
            const own = reader.owningSet;
            assert.equal(own.openHandles, 0);
            assert.equal(own.activeBuffers, 0);
            assert.ok(own.maxResidentBytes <= 16 * 1024);
            assert.equal(own.maxOwningBuffers, 1);
            return {pages, maxResidentBytes: own.maxResidentBytes, maxOwningBuffers: own.maxOwningBuffers, integrationTargetsFromStoreProbe: false};
        },
    });
});

test('store_large_data_AUTO-04 two 1 GiB corpora tolerate 20 cancels with owning-container oracle', async () => {
    await recordCase(cases, {
        id: 'store_large_data_AUTO-04',
        expected: '40 cancel cycles release all readers/buffers and max owning containers stay at one buffer',
        method: 'two 1 GiB temp corpora, 20 AbortController cancels each, BoundedPageReader owning oracle',
        source: source(),
        run() {
            const dir = freshDir('corpus');
            const oneGiB = 1024 ** 3;
            const results = [];
            for (const index of [1, 2]) {
                const file = path.join(dir, `c${index}.bin`);
                writeFileSync(file, '');
                truncateSync(file, oneGiB);
                assert.equal(statSync(file).size, oneGiB);
                const reader = new BoundedPageReader({filePath: file, pageSize: 64 * 1024});
                let cancels = 0;
                for (let i = 0; i < 20; i++) {
                    const controller = new AbortController();
                    let aborted = false;
                    const streamed = reader.stream({
                        pageSize: 64 * 1024,
                        signal: controller.signal,
                        onPage() {
                            if (!aborted) {
                                aborted = true;
                                controller.abort();
                            }
                        },
                    });
                    assert.equal(streamed.ok, false);
                    assert.equal(streamed.code, 'CANCELLED');
                    cancels += 1;
                    assert.equal(reader.owningSet.openHandles, 0);
                    assert.equal(reader.owningSet.activeBuffers, 0);
                }
                const own = reader.owningSet;
                assert.ok(own.maxOwningBuffers <= 1);
                assert.ok(own.maxResidentBytes <= 64 * 1024);
                results.push({size: oneGiB, cancels, maxOwningBuffers: own.maxOwningBuffers, maxResidentBytes: own.maxResidentBytes, openHandlesAfter: own.openHandles});
                unlinkSync(file);
            }
            return {corpora: results, forcedGcRssOnly: false};
        },
    });
});

test('store_large_data_AUTO-05 aggregate bytes include retained terminal metadata after session row deletion', async () => {
    await recordCase(cases, {
        id: 'store_large_data_AUTO-05',
        expected: 'aggregate accounting includes tombstones/artifacts after session row removal',
        method: 'measureStoreBytes before and after session row removal with retained tombstones',
        source: source(),
        run() {
            const root = freshDir('account');
            const session = path.join(root, 'scopes', 'scope', 'sessions', 's1');
            const tomb = path.join(root, 'tombstones', 's1', 'cleanup');
            mkdirSync(session, {recursive: true});
            mkdirSync(tomb, {recursive: true});
            writeFileSync(path.join(session, 'meta.json'), '{"row":1}');
            writeFileSync(path.join(tomb, 'rt.json'), '{"runtime":1}');
            writeFileSync(path.join(root, 'tombstones', 's1', 'artifact.bin'), Buffer.alloc(512, 1));
            const before = measureStoreBytes(root);
            unlinkSync(path.join(session, 'meta.json'));
            const after = measureStoreBytes(root);
            assert.ok(after.totalBytes > 0);
            assert.ok(after.categories.tombstones >= 512);
            assert.equal(after.totalBytes, before.totalBytes - Buffer.byteLength('{"row":1}'));
            assert.equal(after.includesRetainedTerminalArtifacts, true);
            return {beforeTotal: before.totalBytes, afterTotal: after.totalBytes, retainedTombstoneBytes: after.categories.tombstones, includesRetained: true};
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
