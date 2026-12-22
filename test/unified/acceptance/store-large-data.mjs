import {
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    statSync,
    truncateSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
    BLOB_CEILING_BYTES,
    BoundedPageReader,
    BlobStore,
    StorageError,
    measureStoreBytes,
    projectCurrentAuthority,
} from '../../../runtime/unified/core/storage.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_large_data';
const IDS = ['store_large_data-01', 'store_large_data-02', 'store_large_data-03', 'store_large_data-04', 'store_large_data-05'];
const STORAGE = 'runtime/unified/core/storage.mjs';
const SELF = 'test/unified/acceptance/store-large-data.mjs';
const SOURCE_PATHS = [STORAGE, SELF];
const sourceFor = (id) => ({...sourceOf([STORAGE]), id});
const isolation = createIsolatedRoot('store-large-data');
let seq = 0;

function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}

const caseSpecs = [
    {
        id: 'store_large_data-01',
        expected: 'blob/temp/reference lifetime survives cancel and crash; referenced blobs are never lost',
        method: 'real BlobStore publish/ref/cancel/crash hooks, temp inventory and GC observation',
        source: sourceFor('store_large_data-01'),
        run() {
            const root = freshDir('blob');
            const store = new BlobStore({rootDir: root});
            const bytes = Buffer.from('durable blob content');
            const published = store.publishBlob(bytes);
            assert.equal(published.ok, true);
            const digest = published.value.sha256;
            store.addReference({refId: 'ref-1', sha256: digest, metadata: {kind: 'attachment'}});
            assert.equal(store.readReference('ref-1').sha256, digest);
            assert.ok(store.readBlobRange(digest, {offset: 0, length: 6}).bytes.equals(bytes.subarray(0, 6)));
            const cancelStore = new BlobStore({rootDir: root, hooks: {beforeCommit: () => 'cancel'}});
            const cancelled = cancelStore.publishBlob(Buffer.from('cancelled blob'));
            assert.equal(cancelled.ok, false);
            assert.equal(cancelled.error.code, 'CANCELLED');
            assert.equal(cancelled.error.tempCleaned, true);
            assert.deepEqual(store.listTempFiles(), []);
            const crashStore = new BlobStore({
                rootDir: root,
                hooks: {
                    beforeCommit() {
                        const error = new Error('crash after temp flush');
                        error.code = 'SIMULATED_CRASH';
                        throw error;
                    },
                },
            });
            let crash = null;
            try {
                crashStore.publishBlob(Buffer.from('crashed blob'));
            } catch (error) {
                crash = error;
            }
            assert.ok(crash instanceof StorageError);
            assert.equal(crash.code, 'SIMULATED_CRASH');
            assert.equal(crash.detail.tempRetained, true);
            assert.equal(store.listTempFiles().length, 1, 'crash preserves flushed temp for recovery');
            const recovered = store.recoverTemps();
            assert.equal(recovered.count, 1);
            assert.equal(recovered.preserved, true);
            assert.equal(store.readReference('ref-1').sha256, digest);
            assert.ok(store.readBlobRange(digest).bytes.equals(bytes));
            const gc = store.gc({now: Date.now() + 120_000, tempGraceMs: 60_000});
            assert.ok(gc.retainedBlobs.includes(digest), 'referenced blob must not be collected');
            assert.equal(gc.removedTemps.length, 1);
            assert.equal(existsSync(path.join(root, 'blobs', 'objects', digest)), true);
            return {
                publishedDigest: digest,
                cancelTempCleaned: true,
                crashTempRetained: true,
                crashTempCount: recovered.count,
                referencedBlobAfterGc: existsSync(path.join(root, 'blobs', 'objects', digest)),
                referenceIntact: store.readReference('ref-1').sha256 === digest,
                ceilingBytes: BLOB_CEILING_BYTES,
            };
        },
    },
    {
        id: 'store_large_data-02',
        expected: 'historical refs/old owner records are not materialized into current authority state',
        method: 'streaming projectCurrentAuthority over 10k historical events and a few current authority events',
        source: sourceFor('store_large_data-02'),
        run() {
            const events = [];
            for (let i = 0; i < 9990; i++) {
                events.push({type: 'tool_intent', ownerEpoch: 1, ownerId: 'old-owner', payload: {operationId: `old-op-${i}`, ref: {journalId: 'old', seq: i + 1}}});
            }
            events.push({type: 'owner_acquired', ownerEpoch: 2, ownerId: 'current', payload: {}});
            events.push({type: 'runtime_started', ownerEpoch: 2, ownerId: 'current', payload: {runtimeId: 'rt-current'}});
            events.push({type: 'tool_intent', ownerEpoch: 2, ownerId: 'current', payload: {operationId: 'current-op'}});
            events.push({type: 'tool_outcome', ownerEpoch: 2, ownerId: 'current', payload: {operationId: 'current-op'}});
            events.push({type: 'delivery_receipt', ownerEpoch: 2, ownerId: 'current', payload: {attemptId: 'current-attempt'}});
            const before = process.memoryUsage().rss;
            const projected = projectCurrentAuthority(events, {currentOwnerEpoch: 2, currentOwnerId: 'current'});
            const after = process.memoryUsage().rss;
            assert.equal(projected.historicalIgnored, 9990);
            assert.equal(projected.historicalRefsMaterialized, 0);
            assert.ok(projected.authorityEntries.length <= 4, 'only current owner authority entries are retained');
            assert.ok(projected.maxResidentEntries <= 4);
            const serialized = JSON.stringify(projected);
            assert.equal(serialized.includes('old-op-'), false);
            return {
                historicalIgnored: projected.historicalIgnored,
                historicalRefsMaterialized: 0,
                authorityEntryCount: projected.authorityEntries.length,
                maxResidentEntries: projected.maxResidentEntries,
                rssDeltaBytes: after - before,
                historicalPayloadAbsent: true,
            };
        },
    },
    {
        id: 'store_large_data-03',
        expected: 'Store probe measures bounded paging/owning-set while host+renderer 250 MiB and 1 GiB peak remain external integration targets',
        method: 'bounded page stream over a fixture file with owning-container counters and explicit integration-target boundary',
        source: sourceFor('store_large_data-03'),
        run() {
            const dir = freshDir('probe');
            const file = path.join(dir, 'fixture.bin');
            writeFileSync(file, Buffer.alloc(512 * 1024, 0x61));
            const reader = new BoundedPageReader({filePath: file, pageSize: 16 * 1024});
            let pages = 0;
            let bytes = 0;
            const streamed = reader.stream({
                pageSize: 16 * 1024,
                onPage({bytes: chunk}) {
                    pages += 1;
                    bytes += chunk.length;
                },
            });
            assert.equal(streamed.ok, true);
            assert.equal(pages, 32);
            assert.equal(bytes, 512 * 1024);
            const after = reader.owningSet;
            assert.equal(after.openHandles, 0);
            assert.equal(after.activeBuffers, 0);
            assert.equal(after.activeBytes, 0);
            assert.ok(after.maxResidentBytes <= 16 * 1024);
            assert.equal(after.maxOwningBuffers, 1);
            return {
                pages,
                bytes,
                maxResidentBytes: after.maxResidentBytes,
                maxOwningBuffers: after.maxOwningBuffers,
                openHandlesAfter: after.openHandles,
                integrationTargetHostRendererBytes: 250 * 1024 * 1024,
                integrationPeakBytes: 1024 ** 3,
                integrationTargetsProvenByStoreProbe: false,
            };
        },
    },
    {
        id: 'store_large_data-04',
        expected: 'two 1 GiB corpora survive 20 cancels each with a real owning-container oracle and zero retained readers',
        method: 'two 1 GiB temp corpora, 20 AbortController cancels each, BoundedPageReader owning-set oracle',
        source: sourceFor('store_large_data-04'),
        run() {
            const dir = freshDir('corpus');
            const corpora = [];
            const oneGiB = 1024 ** 3;
            for (const index of [1, 2]) {
                const file = path.join(dir, `corpus-${index}.bin`);
                const fd = (() => {
                    writeFileSync(file, '');
                    truncateSync(file, oneGiB);
                    return null;
                })();
                void fd;
                assert.equal(statSync(file).size, oneGiB);
                corpora.push(file);
            }
            const results = [];
            for (const file of corpora) {
                const reader = new BoundedPageReader({filePath: file, pageSize: 64 * 1024});
                let cancels = 0;
                let maxActiveBuffersSeen = 0;
                let maxActiveBytesSeen = 0;
                for (let cycle = 0; cycle < 20; cycle++) {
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
                    assert.equal(streamed.pagesRead, 1);
                    cancels += 1;
                    const own = reader.owningSet;
                    assert.equal(own.openHandles, 0);
                    assert.equal(own.activeBuffers, 0);
                    assert.equal(own.activeBytes, 0);
                    maxActiveBuffersSeen = Math.max(maxActiveBuffersSeen, own.maxOwningBuffers);
                    maxActiveBytesSeen = Math.max(maxActiveBytesSeen, own.maxResidentBytes);
                }
                results.push({file, size: statSync(file).size, cancels, maxActiveBuffersSeen, maxActiveBytesSeen, finalOwning: reader.owningSet});
                assert.ok(maxActiveBuffersSeen <= 1);
                assert.ok(maxActiveBytesSeen <= 64 * 1024);
            }
            assert.equal(results.length, 2);
            for (const file of corpora) unlinkSync(file);
            return {
                corpora: results.map((r) => ({size: r.size, cancels: r.cancels, maxActiveBuffers: r.maxActiveBuffersSeen, maxActiveBytes: r.maxActiveBytesSeen, openHandlesAfter: r.finalOwning.openHandles})),
                forcedGcOrRssOnlyOracle: false,
            };
        },
    },
    {
        id: 'store_large_data-05',
        expected: 'aggregate Store bytes include retained terminal metadata/artifacts after session row deletion',
        method: 'real directory aggregate before/after session row removal with retained tombstones',
        source: sourceFor('store_large_data-05'),
        run() {
            const root = freshDir('account');
            const sessionDir = path.join(root, 'scopes', 'scope-1', 'sessions', 's1');
            const tombstoneDir = path.join(root, 'tombstones', 's1');
            mkdirSync(sessionDir, {recursive: true});
            mkdirSync(path.join(tombstoneDir, 'evidence'), {recursive: true});
            mkdirSync(path.join(tombstoneDir, 'cleanup'), {recursive: true});
            writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify({session: 's1'}));
            writeFileSync(path.join(sessionDir, '0000000000.vcj'), Buffer.alloc(2048, 1));
            writeFileSync(path.join(tombstoneDir, 'cleanup', 'rt-1.json'), JSON.stringify({runtimeId: 'rt-1', proof: 'ok'}));
            writeFileSync(path.join(tombstoneDir, 'evidence', 'artifact-1.bin'), Buffer.alloc(1024, 2));
            const before = measureStoreBytes(root);
            assert.ok(before.totalBytes > 0);
            assert.ok(before.categories.sessions > 0);
            assert.ok(before.categories.tombstones > 0);
            // Delete session row (metadata) while retaining terminal deletion artifacts.
            unlinkSync(path.join(sessionDir, 'meta.json'));
            const after = measureStoreBytes(root);
            assert.ok(after.totalBytes > 0);
            assert.equal(after.totalBytes, before.totalBytes - Buffer.byteLength(JSON.stringify({session: 's1'})));
            assert.ok(after.categories.tombstones >= 1024);
            assert.equal(after.includesRetainedTerminalArtifacts, true);
            const retainedFiles = after.files.filter((f) => f.relativePath.startsWith('tombstones/'));
            assert.ok(retainedFiles.length >= 2);
            return {
                beforeTotalBytes: before.totalBytes,
                afterTotalBytes: after.totalBytes,
                retainedTombstoneBytes: after.categories.tombstones,
                retainedFileCount: retainedFiles.length,
                includesRetainedTerminalArtifacts: true,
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
        console.error(`store-large-data --verify failed: ${error.message}`);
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
