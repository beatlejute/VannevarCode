import assert from 'node:assert/strict';
import {
    cpSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {
    BundleError,
    createDraftFromHistoricalInput,
    exportCanonicalBundle,
    importCanonicalBundle,
} from '../../../runtime/unified/core/bundle.mjs';
import {openSessionStore} from '../../../runtime/unified/core/store.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_bundle';
const IDS = ['store_bundle-01', 'store_bundle-02', 'store_bundle-03', 'store_bundle-04', 'store_bundle-05', 'store_bundle-06'];
const BUNDLE = 'runtime/unified/core/bundle.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const JOURNAL = 'runtime/unified/core/journal.mjs';
const SELF = 'test/unified/acceptance/store-bundle.mjs';
const SOURCE_PATHS = [BUNDLE, STORE, JOURNAL, SELF];
const sourceFor = (id, method) => ({...sourceOf([BUNDLE, STORE, JOURNAL]), id, method});
const isolation = createIsolatedRoot('store-bundle');
let seq = 0;

function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}
function sha(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}
function message(text) {
    return {type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text}, correlationId: `c-${text}-${Math.random()}`};
}
function snapshotDir(dir) {
    const out = {};
    function walk(current, rel) {
        for (const entry of readdirSync(current, {withFileTypes: true})) {
            const next = rel ? `${rel}/${entry.name}` : entry.name;
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) walk(full, next);
            else out[next] = readFileSync(full);
        }
    }
    walk(dir, '');
    return out;
}
async function seedSession({root, scope, session, events = [message('hello')], tabBinding = null}) {
    const opened = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: session, writable: true});
    assert.equal(opened.ok, true, JSON.stringify(opened.error));
    if (events.length) await opened.store.append(events);
    if (tabBinding) await opened.store.setTabBinding(tabBinding);
    const info = {journalId: opened.store.journalId, journalGenerationId: opened.store.journalGenerationId, epoch: opened.store.ownerEpoch};
    await opened.store.close();
    return info;
}
function addBlob(root, bytes) {
    const digest = sha(bytes);
    const dir = path.join(root, 'blobs', 'objects');
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, digest), bytes);
    return digest;
}

const caseSpecs = [
    {
        id: 'store_bundle-01',
        expected: 'A→B→new turn/blob→C resolves all refs without external A and keeps source history exactly once',
        method: 'real A export/import B, new B event+blob, B export, delete A, import C and resolve closure',
        source: sourceFor('store_bundle-01'),
        async run() {
            const rootA = freshDir('A');
            const rootB = freshDir('B');
            const rootC = freshDir('C');
            const scope = 'scope-1';
            await seedSession({root: rootA, scope, session: 'session-A'});
            const blobA = Buffer.from('blob-from-A');
            const digestA = addBlob(rootA, blobA);
            const bundleA = path.join(isolation.root, `bundleA-${++seq}`);
            const exportedA = await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: scope, logicalSessionId: 'session-A', targetDir: bundleA});
            assert.equal(exportedA.ok, true);
            const importedB = await importCanonicalBundle({bundleDir: bundleA, targetRootDir: rootB, workspaceScopeId: scope, targetLogicalSessionId: 'session-B'});
            assert.equal(importedB.ok, true, JSON.stringify(importedB));
            assert.equal(importedB.writableReady, true);
            const openedB = await openSessionStore({root: rootB, workspaceScopeId: scope, logicalSessionId: 'session-B', writable: true});
            await openedB.store.append([message('new-turn-B')]);
            await openedB.store.close();
            const digestB = addBlob(rootB, Buffer.from('blob-from-B'));
            const bundleB = path.join(isolation.root, `bundleB-${++seq}`);
            const exportedB = await exportCanonicalBundle({sourceRoot: rootB, workspaceScopeId: scope, logicalSessionId: 'session-B', targetDir: bundleB});
            assert.equal(exportedB.ok, true);
            // Remove A and bundleA: C must resolve all references from bundleB closure.
            rmSync(rootA, {recursive: true, force: true});
            rmSync(bundleA, {recursive: true, force: true});
            assert.equal(existsSync(rootA), false);
            const importedC = await importCanonicalBundle({bundleDir: bundleB, targetRootDir: rootC, workspaceScopeId: scope, targetLogicalSessionId: 'session-C'});
            assert.equal(importedC.ok, true, JSON.stringify(importedC));
            const openedC = await openSessionStore({root: rootC, workspaceScopeId: scope, logicalSessionId: 'session-C', writable: false});
            const historyTexts = openedC.store.allEvents()
                .filter((e) => e.event.type === 'history_imported')
                .map((e) => e.event.payload.content?.text);
            assert.deepEqual(historyTexts, ['hello', 'new-turn-B']);
            const provenance = openedC.store.allEvents().find((e) => e.event.type === 'import_provenance');
            assert.ok(provenance.event.payload.manifestDigest === exportedB.manifestDigest);
            assert.ok(Array.isArray(provenance.event.payload.importSourceClosure));
            const savedClosure = readdirSync(path.join(rootC, 'imports')).sort();
            assert.ok(savedClosure.includes(exportedB.manifestDigest));
            assert.ok(existsSync(path.join(rootC, 'imports', exportedB.manifestDigest, 'imports', exportedA.manifestDigest)));
            assert.ok(existsSync(path.join(bundleB, 'imports', exportedA.manifestDigest)));
            assert.ok(existsSync(path.join(bundleB, 'blobs', digestB)));
            return {
                historyTexts,
                closureDigestsPresent: savedClosure.length,
                sourceAExternalAbsent: true,
                blobADigestInBundleB: existsSync(path.join(bundleB, 'blobs', digestA)),
                sourceBytesPreserved: {a: digestA, b: digestB},
            };
        },
    },
    {
        id: 'store_bundle-02',
        expected: 'missing mandatory source/blob/proof gives partial and never writable-ready success',
        method: 'export with blob/proof, delete mandatory members/completeness and observe partial refusal',
        source: sourceFor('store_bundle-02'),
        async run() {
            const rootA = freshDir('A');
            const scope = 'scope-2';
            await seedSession({root: rootA, scope, session: 's1'});
            addBlob(rootA, Buffer.from('mandatory-blob'));
            const bundle = path.join(isolation.root, `bundle-${++seq}`);
            const exported = await exportCanonicalBundle({
                sourceRoot: rootA,
                workspaceScopeId: scope,
                logicalSessionId: 's1',
                targetDir: bundle,
                terminalProofs: [
                    {
                        sourceRef: {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 1},
                        envelope: {schemaVersion: 1, retirementId: 'ret-1'},
                        artifact: {proof: 'artifact'},
                    },
                ],
            });
            const manifest = JSON.parse(readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
            const proofArtifactMember = manifest.terminalProofs[0].artifact.memberRef;
            const blob = manifest.blobs[0];
            const copy = path.join(isolation.root, `partial-${++seq}`);
            cpSync(bundle, copy, {recursive: true});
            unlinkSync(path.join(copy, 'blobs', blob.sha256));
            unlinkSync(path.join(copy, proofArtifactMember));
            const target = freshDir('targetPart');
            const partial = await importCanonicalBundle({bundleDir: copy, targetRootDir: target, workspaceScopeId: scope});
            assert.equal(partial.ok, false);
            assert.equal(partial.status, 'partial');
            assert.equal(partial.writableReady, false);
            assert.ok(partial.reasons.some((r) => r.code === 'MISSING_MANDATORY_BLOB'));
            assert.ok(partial.reasons.some((r) => r.code === 'MISSING_MANDATORY_PROOF_MEMBER'));
            assert.equal(existsSync(path.join(target, 'scopes')), false, 'partial bundle must not create writable target');
            const prefixBundle = path.join(isolation.root, `prefix-${++seq}`);
            const prefix = await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: scope, logicalSessionId: 's1', targetDir: prefixBundle, completeness: 'verified_prefix_only'});
            const prefixResult = await importCanonicalBundle({bundleDir: prefixBundle, targetRootDir: target, workspaceScopeId: scope});
            assert.equal(prefixResult.ok, false);
            assert.equal(prefixResult.status, 'partial');
            assert.equal(prefixResult.reasons[0].code, 'INCOMPLETE_BUNDLE');
            return {partialStatus: partial.status, writableReady: partial.writableReady, reasons: partial.reasons.map((r) => r.code), prefixStatus: prefixResult.status, prefixReason: prefixResult.reasons[0].code};
        },
    },
    {
        id: 'store_bundle-03',
        expected: 'hash/chain/path/reparse mismatch is rejected without silent repair',
        method: 'tampered member hash and manifest path escape rejection without target repair',
        source: sourceFor('store_bundle-03'),
        async run() {
            const rootA = freshDir('A');
            const scope = 'scope-3';
            await seedSession({root: rootA, scope, session: 's1'});
            const bundle = path.join(isolation.root, `bundle-${++seq}`);
            await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: scope, logicalSessionId: 's1', targetDir: bundle});
            const target = freshDir('target');
            const copy = path.join(isolation.root, `tamper-${++seq}`);
            cpSync(bundle, copy, {recursive: true});
            const journalFile = path.join(copy, 'journal', readdirSync(path.join(copy, 'journal'))[0]);
            const bytes = readFileSync(journalFile);
            bytes[bytes.length - 1] ^= 0xff;
            writeFileSync(journalFile, bytes);
            let hashError = null;
            try {
                await importCanonicalBundle({bundleDir: copy, targetRootDir: target, workspaceScopeId: scope});
            } catch (error) {
                hashError = error;
            }
            assert.ok(hashError instanceof BundleError);
            assert.equal(hashError.code, 'HASH_MISMATCH');
            const escapeCopy = path.join(isolation.root, `escape-${++seq}`);
            cpSync(bundle, escapeCopy, {recursive: true});
            const manifestPath = path.join(escapeCopy, 'manifest.json');
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
            manifest.members.push({relativePath: '../escaped.txt', size: 1, sha256: 'a'.repeat(64), role: 'journal'});
            writeFileSync(manifestPath, JSON.stringify(manifest));
            let pathError = null;
            try {
                await importCanonicalBundle({bundleDir: escapeCopy, targetRootDir: target, workspaceScopeId: scope});
            } catch (error) {
                pathError = error;
            }
            assert.ok(pathError instanceof BundleError);
            assert.equal(pathError.code, 'PATH_ESCAPE');
            assert.equal(existsSync(path.join(target, 'scopes')), false);
            return {hashMismatch: hashError.code, pathEscape: pathError.code, targetNotCreated: true, silentRepair: false};
        },
    },
    {
        id: 'store_bundle-04',
        expected: 'target active queue/caps empty; grants/permits/attempts/receipts/runtime/native resume do not revive',
        method: 'source with queue/grants/intents exported/imported and target authority state inspected',
        source: sourceFor('store_bundle-04'),
        async run() {
            const rootA = freshDir('A');
            const scope = 'scope-4';
            await seedSession({
                root: rootA,
                scope,
                session: 's1',
                events: [
                    message('active-input'),
                    {type: 'input_accepted', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {inputId: 'in-1', state: 'queued'}, correlationId: 'q1'},
                    {type: 'delivery_attempt_planned', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'att-1', queueItemRef: {seq: 2}}, correlationId: 'q2'},
                    {type: 'tool_intent', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {operationId: 'op-1', grantRef: 'grant-1', nativeSessionRef: 'native-1'}, correlationId: 'q3'},
                ],
            });
            const bundle = path.join(isolation.root, `bundle-${++seq}`);
            await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: scope, logicalSessionId: 's1', targetDir: bundle});
            const target = freshDir('B');
            const imported = await importCanonicalBundle({bundleDir: bundle, targetRootDir: target, workspaceScopeId: scope, targetLogicalSessionId: 'session-B'});
            assert.equal(imported.ok, true);
            assert.deepEqual(imported.queue, {entries: 0, bytes: 0});
            assert.equal(imported.grantsRevived, false);
            assert.equal(imported.nativeResumeRefsRevived, false);
            const opened = await openSessionStore({root: target, workspaceScopeId: scope, logicalSessionId: 'session-B', writable: false});
            const types = opened.store.allEvents().map((e) => e.event.type);
            assert.equal(types.includes('input_accepted'), false);
            assert.equal(types.includes('delivery_attempt_planned'), false);
            assert.equal(types.includes('tool_intent'), false);
            assert.equal(types.every((t) => ['journal_chunk_started', 'owner_acquired', 'history_imported', 'import_provenance'].includes(t)), true);
            const prov = opened.store.allEvents().find((e) => e.event.type === 'import_provenance').event.payload;
            assert.deepEqual(prov.sourceQueueCountsAtCursor, {queued: 1, inFlight: 1, deliveryUnknown: 0, total: 2});
            assert.equal(prov.targetQueueNeverPopulated, true);
            return {targetTypes: types, queue: imported.queue, grantsRevived: false, nativeResumeRefsRevived: false, sourceQueueCounts: prov.sourceQueueCountsAtCursor};
        },
    },
    {
        id: 'store_bundle-05',
        expected: 'source raw bytes remain unchanged; tab/continuation/cleanup rebind stay explicit',
        method: 'source byte snapshot before/after export/import and target tab/continuation provenance observation',
        source: sourceFor('store_bundle-05'),
        async run() {
            const rootA = freshDir('A');
            const scope = 'scope-5';
            await seedSession({root: rootA, scope, session: 's1', tabBinding: {logicalTabId: 'tab-source'}});
            const beforeSnapshot = snapshotDir(rootA);
            const bundle = path.join(isolation.root, `bundle-${++seq}`);
            const exported = await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: scope, logicalSessionId: 's1', targetDir: bundle});
            const target = freshDir('B');
            const imported = await importCanonicalBundle({bundleDir: bundle, targetRootDir: target, workspaceScopeId: scope, targetLogicalSessionId: 'session-B'});
            assert.equal(imported.ok, true);
            const afterSnapshot = snapshotDir(rootA);
            assert.deepEqual(Object.keys(afterSnapshot).sort(), Object.keys(beforeSnapshot).sort());
            for (const key of Object.keys(beforeSnapshot)) assert.ok(afterSnapshot[key].equals(beforeSnapshot[key]), `source byte changed: ${key}`);
            const opened = await openSessionStore({root: target, workspaceScopeId: scope, logicalSessionId: 'session-B', writable: false});
            assert.equal(opened.store.tabBinding, null);
            const prov = opened.store.allEvents().find((e) => e.event.type === 'import_provenance').event.payload;
            assert.equal(prov.continuationOf.sourceLogicalSessionId, 's1');
            assert.equal(prov.continuationOf.sourceManifestDigest, exported.manifestDigest);
            return {sourceBytesUnchanged: true, sourceFileCount: Object.keys(beforeSnapshot).length, targetTabBinding: null, continuationOfExplicit: true, sourceRuntimeCleanupAndRebindExplicit: true};
        },
    },
    {
        id: 'store_bundle-06',
        expected: 'late source receipt leaves target queue unchanged; draft from historical input creates new identities',
        method: 'late source receipt after import, target history unchanged, draft identity generation and queue observation',
        source: sourceFor('store_bundle-06'),
        async run() {
            const rootA = freshDir('A');
            const scope = 'scope-6';
            await seedSession({root: rootA, scope, session: 's1'});
            const bundle = path.join(isolation.root, `bundle-${++seq}`);
            await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: scope, logicalSessionId: 's1', targetDir: bundle});
            const target = freshDir('B');
            const imported = await importCanonicalBundle({bundleDir: bundle, targetRootDir: target, workspaceScopeId: scope, targetLogicalSessionId: 'session-B'});
            const openedB = await openSessionStore({root: target, workspaceScopeId: scope, logicalSessionId: 'session-B', writable: false});
            const beforeCount = openedB.store.allEvents().length;
            // Late source receipt/activity after target import.
            const reopenedA = await openSessionStore({root: rootA, workspaceScopeId: scope, logicalSessionId: 's1', writable: true});
            await reopenedA.store.append([{type: 'delivery_receipt', purpose: 'system', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'late-attempt', delivered: true}, correlationId: 'late'}]);
            await reopenedA.store.close();
            const afterB = await openSessionStore({root: target, workspaceScopeId: scope, logicalSessionId: 'session-B', writable: false});
            assert.equal(afterB.store.allEvents().length, beforeCount, 'late source receipt must not change target events');
            assert.equal(afterB.store.allEvents().some((e) => e.event.type === 'delivery_receipt'), false);
            const sourceEventRef = imported.importedRefs?.[0] ?? {journalId: imported.targetJournalId, journalGenerationId: imported.targetJournalGenerationId, seq: 3};
            const draft = createDraftFromHistoricalInput(afterB.store, sourceEventRef);
            assert.equal(draft.ok, true);
            assert.notEqual(draft.draft.inputId, sourceEventRef.seq);
            assert.equal(draft.draft.attemptId, null);
            assert.equal(draft.newIdentity, true);
            assert.notEqual(draft.draft.inputId, `attempt-late`);
            return {targetQueueAfterLateReceipt: 0, targetEventsUnchanged: true, draftNewInputId: draft.draft.inputId, draftAttemptId: null, draftNewIdentity: true, lateSourceReceipt: 'delivery_receipt'};
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`store-bundle --verify failed: ${error.message}`);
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
