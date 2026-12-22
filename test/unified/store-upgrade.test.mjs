import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {UpgradeError, UpgradeTransaction, readActiveManifest} from '../../runtime/unified/core/upgrade.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_upgrade_AUTO';
const UPGRADE = 'runtime/unified/core/upgrade.mjs';
const MAPPING = 'runtime/unified/core/mapping.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/store-upgrade.test.mjs';
const SOURCE_PATHS = [UPGRADE, MAPPING, CONTRACTS, SELF];
const source = () => sourceOf([UPGRADE, MAPPING, CONTRACTS, SELF]);
const isolation = createIsolatedRoot('store-upgrade-auto');
const cases = [];
let seq = 0;

function freshRoot() {
    const root = path.join(isolation.root, `r-${++seq}`);
    mkdirSync(root, {recursive: true});
    return root;
}
function seedOld(root) {
    const manifest = {schemaVersion: 1, sessionId: 's1', journalId: '11111111-1111-4111-8111-111111111111', activeGenerationId: 'old-gen', generations: [{generationId: 'old-gen', journalId: '11111111-1111-4111-8111-111111111111', schemaVersion: 1, retained: true}]};
    writeFileSync(path.join(root, 'session-manifest.json'), JSON.stringify(manifest));
    return manifest;
}
function txn(root, overrides = {}) {
    return new UpgradeTransaction({storeRoot: root, sessionId: 's1', sourceJournalId: '11111111-1111-4111-8111-111111111111', sourceGenerationId: '22222222-2222-4222-8222-222222222222', sourceCutDigest: 'cut-1', sourceIdentity: 'id-1', ...overrides});
}
const ref = (c, s) => ({journalId: c.journalId, journalGenerationId: c.journalGenerationId, seq: s});
function mapping(genId) {
    const source = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222'};
    const target = {journalId: source.journalId, journalGenerationId: genId};
    const se = [{seq: 1, type: 'message', payload: {text: 'a'}}];
    const te = [{seq: 1, type: 'message', payload: {text: 'a'}}];
    const records = [
        {type: 'ref_mapping_started', migrationId: 'm', source: {journalId: source.journalId, journalGenerationId: source.journalGenerationId}, target: {journalId: target.journalId, journalGenerationId: target.journalGenerationId}, capturedSourceCursor: ref(source, 1), mappingSchemaVersion: 1, ruleVersion: 'v1'},
        {type: 'ref_mapping_batch', migrationId: 'm', batchIndex: 0, entries: [{kind: 'pair', oldRef: ref(source, 1), newRef: ref(target, 1), expectedType: 'message'}]},
        {type: 'ref_mapping_committed', migrationId: 'm', startedRef: ref(target, 1), batchCount: 1, entryCount: 1, firstBatchRef: ref(target, 1), lastBatchRef: ref(target, 1), coverage: {ruleVersion: 'v1'}},
    ];
    return {source: {...source, events: se}, target: {...target, events: te}, records};
}

test('store_upgrade_AUTO-01 confirmed prepublication failure keeps old active and target unpublished', async () => {
    await recordCase(cases, {
        id: 'store_upgrade_AUTO-01',
        expected: 'beforePublish failure leaves old manifest bytes intact and target staged unpublished',
        method: 'UpgradeTransaction prepare/publish with beforePublish hook and manifest comparison',
        source: source(),
        run() {
            const root = freshRoot();
            const old = seedOld(root);
            const before = readFileSync(path.join(root, 'session-manifest.json'));
            const t = txn(root, {hooks: {beforePublish() {
                throw Object.assign(new Error('fault'), {code: 'ENOSPC'});
            }}});
            t.prepare();
            const result = t.publish();
            assert.equal(result.ok, false);
            assert.equal(t.state, 'publish_failed');
            assert.ok(readFileSync(path.join(root, 'session-manifest.json')).equals(before));
            assert.equal(readActiveManifest(root).activeGenerationId, old.activeGenerationId);
            assert.equal(t.isWritableAdmitted(), false);
            assert.equal(existsSync(path.join(root, 'staging', t.operationId, 'published-manifest.json')), true);
            return {state: t.state, oldActive: old.activeGenerationId, oldManifestUnchanged: true, targetUnpublished: true};
        },
    });
});

test('store_upgrade_AUTO-02 unknown replace/flush outcome blocks writable until recovery without rollback', async () => {
    await recordCase(cases, {
        id: 'store_upgrade_AUTO-02',
        expected: 'unknown publication keeps both generations, blocks writable until recover and resolves committed',
        method: 'afterFlush fault hook and recover() manifest inspection',
        source: source(),
        run() {
            const root = freshRoot();
            seedOld(root);
            const t = txn(root, {hooks: {afterFlush() {
                throw Object.assign(new Error('flush lost'), {code: 'EIO'});
            }}});
            t.prepare();
            const result = t.publish();
            assert.equal(result.ok, false);
            assert.equal(t.state, 'publication_unknown');
            assert.equal(t.isWritableAdmitted(), false);
            const manifest = readActiveManifest(root);
            assert.equal(manifest.generations.length, 2);
            assert.equal(manifest.activeGenerationId, t.targetGenerationId);
            const recovered = t.recover();
            assert.equal(recovered.state, 'committed');
            assert.equal(t.isWritableAdmitted(), true);
            return {initialState: 'publication_unknown', writableBefore: false, generations: 2, recovered: recovered.state};
        },
    });
});

test('store_upgrade_AUTO-03 cleanup failure after durable commit stays committed_pending_cleanup', async () => {
    await recordCase(cases, {
        id: 'store_upgrade_AUTO-03',
        expected: 'durable commit is preserved; cleanup failure reports pending cleanup and retry clears without rollback',
        method: 'cleanup hook fault once then retryCleanup',
        source: source(),
        run() {
            const root = freshRoot();
            seedOld(root);
            let calls = 0;
            const t = txn(root, {hooks: {cleanup() {
                calls += 1;
                if (calls === 1) throw Object.assign(new Error('busy'), {code: 'EBUSY'});
            }}});
            t.prepare();
            const result = t.publish();
            assert.equal(result.ok, true);
            assert.equal(t.state, 'committed_pending_cleanup');
            assert.equal(t.isWritableAdmitted(), true);
            assert.equal(readActiveManifest(root).activeGenerationId, t.targetGenerationId);
            const retried = t.retryCleanup();
            assert.equal(retried.state, 'committed');
            assert.equal(readActiveManifest(root).activeGenerationId, t.targetGenerationId);
            return {postCommit: 'committed_pending_cleanup', targetActive: true, retried: retried.state, cleanupAttempts: calls};
        },
    });
});

test('store_upgrade_AUTO-04 changed source cut does not publish stale target', async () => {
    await recordCase(cases, {
        id: 'store_upgrade_AUTO-04',
        expected: 'source cut mismatch fails before manifest publication',
        method: 'publish with changed sourceNow cutDigest and manifest comparison',
        source: source(),
        run() {
            const root = freshRoot();
            const old = seedOld(root);
            const before = readFileSync(path.join(root, 'session-manifest.json'));
            const t = txn(root);
            t.prepare();
            const result = t.publish({sourceNow: {cutDigest: 'cut-2'}});
            assert.equal(result.ok, false);
            assert.equal(t.state, 'stale_source');
            assert.equal(result.recheck.code, 'STALE_SOURCE_CUT');
            assert.ok(readFileSync(path.join(root, 'session-manifest.json')).equals(before));
            assert.equal(readActiveManifest(root).activeGenerationId, old.activeGenerationId);
            return {state: t.state, recheck: result.recheck.code, oldUnchanged: true};
        },
    });
});

test('store_upgrade_AUTO-05 mapping coverage/reverse validation precedes target admission', async () => {
    await recordCase(cases, {
        id: 'store_upgrade_AUTO-05',
        expected: 'invalid mapping rejects prepare before manifest staging admission; valid mapping commits',
        method: 'UpgradeTransaction prepare with invalid/valid rewrite mapping fixtures',
        source: source(),
        run() {
            const badRoot = freshRoot();
            const bad = mapping('44444444-4444-4444-8444-444444444444');
            const badRecords = [bad.records[0], {...bad.records[1], entries: []}, {...bad.records[2], entryCount: 0}];
            const badTxn = txn(badRoot, {targetGenerationId: '44444444-4444-4444-8444-444444444444', sourceEvents: bad.source.events, targetEvents: bad.target.events, mappingRecords: badRecords, sourceJournal: bad.source, targetJournal: bad.target});
            let error = null;
            try {
                badTxn.prepare();
            } catch (caught) {
                error = caught;
            }
            assert.ok(error instanceof UpgradeError);
            assert.equal(error.code, 'MAPPING_INVALID');
            assert.equal(badTxn.state, 'prepare_failed');
            assert.equal(existsSync(path.join(badRoot, 'session-manifest.json')), false);
            const goodRoot = freshRoot();
            const good = mapping('55555555-5555-4555-8555-555555555555');
            const goodTxn = txn(goodRoot, {targetGenerationId: '55555555-5555-4555-8555-555555555555', sourceEvents: good.source.events, targetEvents: good.target.events, mappingRecords: good.records, sourceJournal: good.source, targetJournal: good.target});
            goodTxn.prepare();
            assert.equal(goodTxn.publish().ok, true);
            return {invalidMapping: error.code, invalidState: 'prepare_failed', validState: goodTxn.state, targetNotAdmittedOnInvalid: true};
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
