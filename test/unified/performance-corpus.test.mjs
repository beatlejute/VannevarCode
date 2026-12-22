import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {
    CORPUS_SPEC,
    cleanupCorpusRoot,
    generateNormalJournalCorpus,
    generateRefHeavyCorpus,
    generateSmallCorpus,
    validateJournalStreaming,
    validateRefHeavyManifest,
} from './fixtures/performance/generator.mjs';
import {buildReport, createIsolatedRoot, identitySources, publishEvidence, recordCase, sourceOf} from './helpers/evidence.mjs';

const TASK = 'RELEASE_CORPORA';
const GENERATOR = 'test/unified/fixtures/performance/generator.mjs';
const SPEC = 'test/unified/fixtures/performance/corpus-spec.json';
const SELF = 'test/unified/performance-corpus.test.mjs';
const SOURCE_PATHS = [GENERATOR, SPEC, SELF];
const source = () => sourceOf([GENERATOR, SPEC, SELF]);
const isolation = createIsolatedRoot('release-corpora');
const cases = [];
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const walkFiles = (root, rel = '') => {
    const out = [];
    for (const entry of readdirSync(path.join(root, rel), {withFileTypes: true})) {
        const next = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) out.push(...walkFiles(root, next));
        else out.push(next);
    }
    return out;
};

let smallAManifest = null;
let normalManifest = null;
let refManifest = null;

test('RELEASE_CORPORA-01 generator, seed and SHA-256 reproduce small corpus', async () => {
    await recordCase(cases, {
        id: 'RELEASE_CORPORA-01',
        expected: 'generator/seed/SHA-256 reproduce identical small corpus manifests and digests',
        method: 'generateSmallCorpus twice in separate roots with same seed and compare manifests',
        source: source(),
        run() {
            const rootA = path.join(isolation.root, 'small-a');
            const rootB = path.join(isolation.root, 'small-b');
            const a = generateSmallCorpus({root: rootA, seed: CORPUS_SPEC.seeds.small});
            const b = generateSmallCorpus({root: rootB, seed: CORPUS_SPEC.seeds.small});
            smallAManifest = a;
            assert.equal(a.version, CORPUS_SPEC.version);
            assert.equal(a.seed, CORPUS_SPEC.seeds.small);
            assert.equal(a.revision, b.revision);
            assert.deepEqual(a.totals, b.totals);
            assert.deepEqual(a.sessions.map((s) => s.journal.sha256), b.sessions.map((s) => s.journal.sha256));
            assert.deepEqual(a.sessions.map((s) => s.blobs.map((x) => x.sha256)), b.sessions.map((s) => s.blobs.map((x) => x.sha256)));
            const body = {...a};
            delete body.revision;
            assert.equal(a.revision, sha256(JSON.stringify(body)));
            return {revision: a.revision, seed: a.seed, sessions: a.sessions.length, journalDigestsEqual: true, blobDigestsEqual: true};
        },
    });
});

test('RELEASE_CORPORA-02 manifest records exact bytes/events and separate blobs', async () => {
    await recordCase(cases, {
        id: 'RELEASE_CORPORA-02',
        expected: 'small corpus manifest exact bytes/events match files and blobs are separate immutable entries',
        method: 'file size, sha256 and manifest accounting probe for generated small corpus',
        source: source(),
        run() {
            const root = path.join(isolation.root, 'small-a');
            const manifest = JSON.parse(readFileSync(path.join(root, 'corpus-manifest.json'), 'utf8'));
            const files = walkFiles(root).filter((f) => f !== 'corpus-manifest.json');
            const actualBytes = files.reduce((n, rel) => n + statSync(path.join(root, rel)).size, 0);
            assert.equal(actualBytes, manifest.totals.totalBytes);
            assert.equal(manifest.totals.sessions, 3);
            assert.equal(manifest.totals.events, 30000);
            assert.equal(manifest.totals.totalBytes, 3 * CORPUS_SPEC.small.sessionBytes);
            let blobCount = 0;
            for (const session of manifest.sessions) {
                assert.equal(session.events, 10000);
                assert.equal(session.totalBytes, CORPUS_SPEC.small.sessionBytes);
                assert.equal(session.journal.bytes, statSync(path.join(root, 'scopes', 'workspace-small', 'sessions', session.logicalSessionId, session.journal.path)).size);
                assert.equal(sha256(readFileSync(path.join(root, 'scopes', 'workspace-small', 'sessions', session.logicalSessionId, session.journal.path))), session.journal.sha256);
                assert.ok(session.blobs.length > 0);
                for (const blob of session.blobs) {
                    assert.ok(!blob.path.startsWith('journal/'));
                    const blobAbs = path.join(root, 'scopes', 'workspace-small', 'sessions', session.logicalSessionId, blob.path);
                    assert.equal(statSync(blobAbs).size, blob.bytes);
                    assert.equal(sha256(readFileSync(blobAbs)), blob.sha256);
                    blobCount += 1;
                }
            }
            return {files: files.length, actualBytes, events: manifest.totals.events, sessions: manifest.sessions.length, blobCount};
        },
    });
});

test('RELEASE_CORPORA-03 1 GiB normal journal is valid', async () => {
    await recordCase(cases, {
        id: 'RELEASE_CORPORA-03',
        expected: 'generated 1 GiB normal journal validates frame headers, checksums, schema and sequence chain',
        method: 'generateNormalJournalCorpus and streaming validateJournalStreaming 1 GiB chunk',
        source: source(),
        run() {
            const root = path.join(isolation.root, 'normal');
            const manifest = generateNormalJournalCorpus({root, seed: CORPUS_SPEC.seeds.normal});
            normalManifest = manifest;
            const file = path.join(root, manifest.journal.path);
            const stat = statSync(file);
            assert.equal(stat.size, CORPUS_SPEC.normal.targetBytes);
            assert.equal(manifest.journal.bytes, stat.size);
            const validation = validateJournalStreaming(file);
            assert.equal(validation.valid, true);
            assert.equal(validation.bytes, CORPUS_SPEC.normal.targetBytes);
            assert.equal(validation.events, manifest.journal.events);
            assert.equal(validation.frames, manifest.journal.frames);
            return {bytes: stat.size, events: validation.events, frames: validation.frames, valid: validation.valid, sha256: manifest.journal.sha256};
        },
    });
});

test('RELEASE_CORPORA-04 1 GiB ref-heavy corpus has declared acquisitions and completed attempts', async () => {
    await recordCase(cases, {
        id: 'RELEASE_CORPORA-04',
        expected: 'ref-heavy 1 GiB corpus contains >=10000 historical acquisitions and >=100000 completed attempts',
        method: 'generateRefHeavyCorpus and validateRefHeavyManifest record count/byte probe',
        source: source(),
        run() {
            const root = path.join(isolation.root, 'ref-heavy');
            const manifest = generateRefHeavyCorpus({root, seed: CORPUS_SPEC.seeds.refHeavy});
            refManifest = manifest;
            const stats = validateRefHeavyManifest(manifest, root);
            assert.ok(stats.historicalAcquisitions >= 10000);
            assert.ok(stats.completedAttempts >= 100000);
            assert.equal(stats.acquisitions, CORPUS_SPEC.refHeavy.historicalAcquisitions);
            assert.equal(stats.attempts, CORPUS_SPEC.refHeavy.completedAttempts);
            assert.equal(stats.contentBytes, CORPUS_SPEC.refHeavy.targetBytes);
            assert.equal(manifest.totals.contentBytes, CORPUS_SPEC.refHeavy.targetBytes);
            assert.equal(manifest.blobs.length > 0, true);
            return {...stats, blobs: manifest.blobs.length, revision: manifest.revision};
        },
    });
});

test('RELEASE_CORPORA-05 active set is not materialised as 100000 pending inputs', async () => {
    await recordCase(cases, {
        id: 'RELEASE_CORPORA-05',
        expected: 'ref-heavy active set remains bounded while historical attempts stay completed',
        method: 'active-set.json and manifest bounded state probe',
        source: source(),
        run() {
            const root = path.join(isolation.root, 'ref-heavy');
            const manifest = refManifest ?? JSON.parse(readFileSync(path.join(root, 'corpus-manifest.json'), 'utf8'));
            const active = JSON.parse(readFileSync(path.join(root, manifest.records.activeSet.path), 'utf8'));
            assert.ok(active.activeInputs <= CORPUS_SPEC.refHeavy.maxActiveInputs);
            assert.equal(active.pendingInputs, 0);
            assert.equal(active.pendingQueueIds.length, 0);
            assert.equal(active.recentCompletedAttemptIds.length, active.activeInputs);
            assert.equal(manifest.counts.activeInputs, active.activeInputs);
            assert.equal(manifest.counts.maxActiveInputs, CORPUS_SPEC.refHeavy.maxActiveInputs);
            assert.equal(manifest.counts.completedAttempts, 100000);
            return {activeInputs: active.activeInputs, maxActiveInputs: active.maxActiveInputs, pendingInputs: active.pendingInputs, pendingQueueIds: 0, completedAttempts: manifest.counts.completedAttempts};
        },
    });
});

test('RELEASE_CORPORA-06 teardown removes generated tmp roots after failure', async () => {
    await recordCase(cases, {
        id: 'RELEASE_CORPORA-06',
        expected: 'simulated generator failure leaves partial root and teardown removes generated tmp root completely',
        method: 'generateSmallCorpus failAfterSessions throw followed by cleanupCorpusRoot existence check',
        source: source(),
        run() {
            const root = path.join(isolation.root, 'failure-root');
            let failed = false;
            let code = null;
            try {
                generateSmallCorpus({root, seed: CORPUS_SPEC.seeds.small, failAfterSessions: 1});
            } catch (error) {
                failed = true;
                code = error.message;
            }
            assert.equal(failed, true);
            assert.equal(code, 'SIMULATED_CORPUS_FAILURE');
            assert.equal(existsSync(root), true);
            const partialFiles = walkFiles(root).length;
            const cleaned = cleanupCorpusRoot(root);
            assert.equal(cleaned, true);
            assert.equal(existsSync(root), false);
            return {failureObserved: true, partialFiles, cleanupReturned: cleaned, rootExistsAfterCleanup: false};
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
    const conclusion = cases.length === 6 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL';
    const report = buildReport({
        task: TASK,
        cases,
        conclusion,
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
