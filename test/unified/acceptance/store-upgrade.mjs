import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {UpgradeError, UpgradeTransaction, readActiveManifest} from '../../../runtime/unified/core/upgrade.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_upgrade';
const IDS = ['store_upgrade-01', 'store_upgrade-02', 'store_upgrade-03', 'store_upgrade-04', 'store_upgrade-05'];
const UPGRADE = 'runtime/unified/core/upgrade.mjs';
const MAPPING = 'runtime/unified/core/mapping.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/acceptance/store-upgrade.mjs';
const SOURCE_PATHS = [UPGRADE, MAPPING, CONTRACTS, SELF];
const sourceFor = (id, method) => ({...sourceOf([UPGRADE, MAPPING, CONTRACTS]), id, method});
const isolation = createIsolatedRoot('store-upgrade');
let seq = 0;

function freshRoot() {
    const root = path.join(isolation.root, `root-${++seq}`);
    mkdirSync(root, {recursive: true});
    return root;
}
function seedOld(root) {
    const manifest = {schemaVersion: 1, sessionId: 'session-1', journalId: '11111111-1111-4111-8111-111111111111', activeGenerationId: 'old-generation', generations: [{generationId: 'old-generation', journalId: '11111111-1111-4111-8111-111111111111', schemaVersion: 1, retained: true}]};
    writeFileSync(path.join(root, 'session-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
}
function makeTxn(root, overrides = {}) {
    return new UpgradeTransaction({
        storeRoot: root,
        sessionId: 'session-1',
        sourceJournalId: '11111111-1111-4111-8111-111111111111',
        sourceGenerationId: '22222222-2222-4222-8222-222222222222',
        sourceCutDigest: 'cut-1',
        sourceIdentity: 'identity-1',
        sourceSchemaVersion: 1,
        ...overrides,
    });
}
function ref(c, seqNum) {
    return {journalId: c.journalId, journalGenerationId: c.journalGenerationId, seq: seqNum};
}
function mappingFixture(targetGenId) {
    const source = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222'};
    const target = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: targetGenId};
    const sourceEvents = [{seq: 1, type: 'message', payload: {text: 'a'}}, {seq: 2, type: 'message', payload: {text: 'b'}}];
    const targetEvents = [{seq: 1, type: 'message', payload: {text: 'a'}}, {seq: 2, type: 'message', payload: {text: 'b'}}];
    const started = {type: 'ref_mapping_started', migrationId: 'mig-1', source: {journalId: source.journalId, journalGenerationId: source.journalGenerationId}, target: {journalId: target.journalId, journalGenerationId: target.journalGenerationId}, capturedSourceCursor: ref(source, 2), mappingSchemaVersion: 1, ruleVersion: 'v1'};
    const batch = {type: 'ref_mapping_batch', migrationId: 'mig-1', batchIndex: 0, entries: [{kind: 'pair', oldRef: ref(source, 1), newRef: ref(target, 1), expectedType: 'message'}, {kind: 'pair', oldRef: ref(source, 2), newRef: ref(target, 2), expectedType: 'message'}]};
    const committed = {type: 'ref_mapping_committed', migrationId: 'mig-1', startedRef: ref(target, 1), batchCount: 1, entryCount: 2, firstBatchRef: ref(target, 1), lastBatchRef: ref(target, 2), coverage: {ruleVersion: 'v1'}};
    return {source, target, sourceEvents, targetEvents, records: [started, batch, committed]};
}

const caseSpecs = [
    {
        id: 'store_upgrade-01',
        expected: 'confirmed prepublication failure keeps old active and unpublished target',
        method: 'staged upgrade publish with pre-publication fault; manifest bytes compared',
        source: sourceFor('store_upgrade-01'),
        async run() {
            const root = freshRoot();
            const old = seedOld(root);
            const before = readFileSync(path.join(root, 'session-manifest.json'));
            const txn = makeTxn(root, {hooks: {beforePublish() {
                const error = new Error('confirmed prepublication fault');
                error.code = 'ENOSPC';
                throw error;
            }}});
            txn.prepare();
            const result = txn.publish();
            assert.equal(result.ok, false);
            assert.equal(txn.state, 'publish_failed');
            assert.equal(result.error.confirmedPrepublication, true);
            assert.ok(readFileSync(path.join(root, 'session-manifest.json')).equals(before));
            assert.equal(readActiveManifest(root).activeGenerationId, old.activeGenerationId);
            assert.equal(existsSync(path.join(root, 'staging', txn.operationId, 'published-manifest.json')), true);
            assert.equal(txn.isWritableAdmitted(), false);
            return {oldActive: old.activeGenerationId, state: txn.state, oldManifestUnchanged: true, targetUnpublished: true};
        },
    },
    {
        id: 'store_upgrade-02',
        expected: 'unknown publication keeps both generations, blocks writable until recovery and commits without false rollback',
        method: 'publication flush outcome uncertainty hook, generation preservation and recovery',
        source: sourceFor('store_upgrade-02'),
        async run() {
            const root = freshRoot();
            seedOld(root);
            const txn = makeTxn(root, {hooks: {afterFlush() {
                const error = new Error('flush confirmation lost');
                error.code = 'EIO';
                throw error;
            }}});
            txn.prepare();
            const result = txn.publish();
            assert.equal(result.ok, false);
            assert.equal(txn.state, 'publication_unknown');
            assert.equal(txn.isWritableAdmitted(), false);
            const manifest = readActiveManifest(root);
            assert.equal(manifest.generations.length, 2, 'both old and target generations are preserved');
            assert.equal(manifest.activeGenerationId, txn.targetGenerationId);
            const recovered = txn.recover();
            assert.equal(recovered.state, 'committed');
            assert.equal(txn.isWritableAdmitted(), true);
            const after = readActiveManifest(root);
            assert.equal(after.activeGenerationId, txn.targetGenerationId);
            assert.equal(after.generations.length, 2);
            return {unknownState: 'publication_unknown', writableBeforeRecovery: false, generationsPreserved: 2, recoveredState: recovered.state, activeTarget: after.activeGenerationId === txn.targetGenerationId};
        },
    },
    {
        id: 'store_upgrade-03',
        expected: 'post-commit cleanup failure remains committed/pending cleanup',
        method: 'post-commit cleanup fault and retry without rolling back manifest',
        source: sourceFor('store_upgrade-03'),
        async run() {
            const root = freshRoot();
            seedOld(root);
            let cleanupCalls = 0;
            const txn = makeTxn(root, {hooks: {cleanup() {
                cleanupCalls += 1;
                if (cleanupCalls === 1) {
                    const error = new Error('cleanup failed');
                    error.code = 'EBUSY';
                    throw error;
                }
            }}});
            txn.prepare();
            const result = txn.publish();
            assert.equal(result.ok, true);
            assert.equal(txn.state, 'committed_pending_cleanup');
            assert.equal(txn.isWritableAdmitted(), true);
            const manifest = readActiveManifest(root);
            assert.equal(manifest.activeGenerationId, txn.targetGenerationId);
            assert.equal(manifest.generations.length, 2);
            const retried = txn.retryCleanup();
            assert.equal(retried.state, 'committed');
            assert.equal(readActiveManifest(root).activeGenerationId, txn.targetGenerationId);
            return {postCommitState: 'committed_pending_cleanup', targetActive: true, retriedState: retried.state, manifestStillTarget: true};
        },
    },
    {
        id: 'store_upgrade-04',
        expected: 'changed source cut does not publish stale target',
        method: 'captured source cut recheck against changed source before publication',
        source: sourceFor('store_upgrade-04'),
        async run() {
            const root = freshRoot();
            const old = seedOld(root);
            const before = readFileSync(path.join(root, 'session-manifest.json'));
            const txn = makeTxn(root);
            txn.prepare();
            const result = txn.publish({sourceNow: {cutDigest: 'cut-changed', schemaVersion: 1, identity: 'identity-1'}});
            assert.equal(result.ok, false);
            assert.equal(txn.state, 'stale_source');
            assert.equal(result.recheck.code, 'STALE_SOURCE_CUT');
            assert.ok(readFileSync(path.join(root, 'session-manifest.json')).equals(before));
            assert.equal(readActiveManifest(root).activeGenerationId, old.activeGenerationId);
            return {state: txn.state, recheck: result.recheck.code, oldManifestUnchanged: true, staleTargetPublished: false};
        },
    },
    {
        id: 'store_upgrade-05',
        expected: 'mapping coverage/reverse refs pass before target admission',
        method: 'mapping coverage/reverse validation before target admission',
        source: sourceFor('store_upgrade-05'),
        async run() {
            const invalidRoot = freshRoot();
            const targetGenInvalid = '44444444-4444-4444-8444-444444444444';
            const badMapping = mappingFixture(targetGenInvalid);
            const invalidRecs = [badMapping.records[0], {...badMapping.records[1], entries: [badMapping.records[1].entries[0]]}, {...badMapping.records[2], entryCount: 1}];
            const invalidTxn = makeTxn(invalidRoot, {
                targetGenerationId: targetGenInvalid,
                sourceEvents: badMapping.sourceEvents,
                targetEvents: badMapping.targetEvents,
                mappingRecords: invalids(invalidRecs),
                sourceJournal: {...badMapping.source, events: badMapping.sourceEvents},
                targetJournal: {...badMapping.target, events: badMapping.targetEvents},
            });
            let error = null;
            try {
                invalidTxn.prepare();
            } catch (caught) {
                error = caught;
            }
            assert.ok(error instanceof UpgradeError);
            assert.equal(error.code, 'MAPPING_INVALID');
            assert.equal(invalidTxn.state, 'prepare_failed');
            assert.equal(invalidTxn.isWritableAdmitted(), false);
            assert.equal(existsSync(path.join(invalidRoot, 'session-manifest.json')), false);
            const validRoot = freshRoot();
            const targetGen = '55555555-5555-4555-8555-555555555555';
            const good = mappingFixture(targetGen);
            const validTxn = makeTxn(validRoot, {
                targetGenerationId: targetGen,
                sourceEvents: good.sourceEvents,
                targetEvents: good.targetEvents,
                mappingRecords: good.records,
                sourceJournal: {...good.source, events: good.sourceEvents},
                targetJournal: {...good.target, events: good.targetEvents},
            });
            validTxn.prepare();
            const published = validTxn.publish();
            assert.equal(published.ok, true);
            assert.equal(validTxn.state, 'committed');
            return {invalidCode: error.code, invalidState: 'prepare_failed', targetNotAdmitted: true, validState: validTxn.state, validPublished: true};
        },
    },
];

function invalids(records) {
    return records;
}

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`store-upgrade --verify failed: ${error.message}`);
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
