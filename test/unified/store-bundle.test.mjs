import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {BundleError, createDraftFromHistoricalInput, exportCanonicalBundle, importCanonicalBundle} from '../../runtime/unified/core/bundle.mjs';
import {openSessionStore} from '../../runtime/unified/core/store.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_bundle_AUTO';
const BUNDLE = 'runtime/unified/core/bundle.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const JOURNAL = 'runtime/unified/core/journal.mjs';
const SELF = 'test/unified/store-bundle.test.mjs';
const SOURCE_PATHS = [BUNDLE, STORE, JOURNAL, SELF];
const source = () => sourceOf([BUNDLE, STORE, JOURNAL, SELF]);
const isolation = createIsolatedRoot('store-bundle-auto');
const cases = [];
let seq = 0;

function freshDir(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}
const sha = (b) => createHash('sha256').update(b).digest('hex');
const msg = (text) => ({type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text}, correlationId: `c-${text}-${Math.random()}`});
async function seed({root, scope, session, events = [msg('hello')], tab=null}) {
    const opened = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: session, writable: true});
    assert.equal(opened.ok, true);
    if (events.length) await opened.store.append(events);
    if (tab) await opened.store.setTabBinding(tab);
    await opened.store.close();
}
function addBlob(root, bytes) {
    const digest = sha(bytes);
    const dir = path.join(root, 'blobs', 'objects');
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, digest), bytes);
    return digest;
}

windowsTest('store_bundle_AUTO-01 A→B→new turn/blob→C resolves closure without A exactly once', async () => {
    await recordCase(cases, {
        id: 'store_bundle_AUTO-01',
        expected: 'history and closure survive re-export/import without external source or duplicates',
        method: 'export/import B, append new event/blob, export B, delete A, import C and inspect history/closure',
        source: source(),
        async run() {
            const rootA = freshDir('A');
            const rootB = freshDir('B');
            const rootC = freshDir('C');
            const scope = 's';
            await seed({root: rootA, scope, session: 'A'});
            const digestA = addBlob(rootA, Buffer.from('blob-A'));
            const bundleA = freshDir('bA');
            const expA = await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: scope, logicalSessionId: 'A', targetDir: bundleA});
            const impB = await importCanonicalBundle({bundleDir: bundleA, targetRootDir: rootB, workspaceScopeId: scope, targetLogicalSessionId: 'B'});
            assert.equal(impB.ok, true);
            const openedB = await openSessionStore({root: rootB, workspaceScopeId: scope, logicalSessionId: 'B', writable: true});
            await openedB.store.append([msg('turn-B')]);
            await openedB.store.close();
            const digestB = addBlob(rootB, Buffer.from('blob-B'));
            const bundleB = freshDir('bB');
            const expB = await exportCanonicalBundle({sourceRoot: rootB, workspaceScopeId: scope, logicalSessionId: 'B', targetDir: bundleB});
            rmSync(rootA, {recursive: true, force: true});
            rmSync(bundleA, {recursive: true, force: true});
            const impC = await importCanonicalBundle({bundleDir: bundleB, targetRootDir: rootC, workspaceScopeId: scope, targetLogicalSessionId: 'C'});
            assert.equal(impC.ok, true);
            const openedC = await openSessionStore({root: rootC, workspaceScopeId: scope, logicalSessionId: 'C', writable: false});
            const texts = openedC.store.allEvents().filter((e) => e.event.type === 'history_imported').map((e) => e.event.payload.content?.text);
            assert.deepEqual(texts, ['hello', 'turn-B']);
            assert.ok(existsSync(path.join(bundleB, 'imports', expA.manifestDigest, 'blobs', digestA)));
            assert.ok(existsSync(path.join(rootC, 'imports', expB.manifestDigest, 'imports', expA.manifestDigest)));
            return {texts, closureFiles: readdirSync(path.join(rootC, 'imports', expB.manifestDigest)).length, digestB, closedWithoutA: true};
        },
    });
});

windowsTest('store_bundle_AUTO-02 missing mandatory blob/proof/prefix yields partial, not writable-ready', async () => {
    await recordCase(cases, {
        id: 'store_bundle_AUTO-02',
        expected: 'partial bundle reports exact reasons and creates no writable target',
        method: 'delete mandatory blob/proof members and verified_prefix_only export, observe import partial',
        source: source(),
        async run() {
            const rootA = freshDir('A');
            await seed({root: rootA, scope: 's', session: 's1'});
            addBlob(rootA, Buffer.from('mandatory'));
            const bundle = freshDir('bundle');
            await exportCanonicalBundle({
                sourceRoot: rootA,
                workspaceScopeId: 's',
                logicalSessionId: 's1',
                targetDir: bundle,
                terminalProofs: [{sourceRef: {seq: 1}, envelope: {schemaVersion: 1}, artifact: {a: 1}}],
            });
            const manifest = JSON.parse(readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
            const copy = freshDir('copy');
            cpSync(bundle, copy, {recursive: true});
            unlinkSync(path.join(copy, 'blobs', manifest.blobs[0].sha256));
            unlinkSync(path.join(copy, manifest.terminalProofs[0].artifact.memberRef));
            const target = freshDir('target');
            const partial = await importCanonicalBundle({bundleDir: copy, targetRootDir: target, workspaceScopeId: 's'});
            assert.equal(partial.ok, false);
            assert.equal(partial.status, 'partial');
            assert.equal(partial.writableReady, false);
            assert.equal(existsSync(path.join(target, 'scopes')), false);
            const prefix = freshDir('prefix');
            await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: 's', logicalSessionId: 's1', targetDir: prefix, completeness: 'verified_prefix_only'});
            const prefixResult = await importCanonicalBundle({bundleDir: prefix, targetRootDir: target, workspaceScopeId: 's'});
            assert.equal(prefixResult.status, 'partial');
            return {reasons: partial.reasons.map((r) => r.code), prefix: prefixResult.reasons[0].code, writableReady: false};
        },
    });
});

windowsTest('store_bundle_AUTO-03 hash and path escape mismatches are rejected without repair', async () => {
    await recordCase(cases, {
        id: 'store_bundle_AUTO-03',
        expected: 'tampered member hash and unsafe relative path throw typed errors and leave target absent',
        method: 'tamper journal bytes and inject ../ member path into manifest',
        source: source(),
        async run() {
            const rootA = freshDir('A');
            await seed({root: rootA, scope: 's', session: 's1'});
            const bundle = freshDir('bundle');
            await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: 's', logicalSessionId: 's1', targetDir: bundle});
            const copy = freshDir('tamper');
            cpSync(bundle, copy, {recursive: true});
            const jfile = path.join(copy, 'journal', readdirSync(path.join(copy, 'journal'))[0]);
            const bytes = readFileSync(jfile);
            bytes[bytes.length - 1] ^= 0xff;
            writeFileSync(jfile, bytes);
            const target = freshDir('target');
            let hashError = null;
            try {
                await importCanonicalBundle({bundleDir: copy, targetRootDir: target, workspaceScopeId: 's'});
            } catch (error) {
                hashError = error;
            }
            assert.ok(hashError instanceof BundleError);
            assert.equal(hashError.code, 'HASH_MISMATCH');
            const escape = freshDir('escape');
            cpSync(bundle, escape, {recursive: true});
            const mpath = path.join(escape, 'manifest.json');
            const manifest = JSON.parse(readFileSync(mpath, 'utf8'));
            manifest.members.push({relativePath: '../escape', size: 1, sha256: 'a'.repeat(64)});
            writeFileSync(mpath, JSON.stringify(manifest));
            let pathError = null;
            try {
                await importCanonicalBundle({bundleDir: escape, targetRootDir: target, workspaceScopeId: 's'});
            } catch (error) {
                pathError = error;
            }
            assert.equal(pathError?.code, 'PATH_ESCAPE');
            assert.equal(existsSync(path.join(target, 'scopes')), false);
            return {hash: hashError.code, path: pathError.code, targetAbsent: true};
        },
    });
});

windowsTest('store_bundle_AUTO-04 target authority state/queue is empty after import', async () => {
    await recordCase(cases, {
        id: 'store_bundle_AUTO-04',
        expected: 'queue entries/bytes zero; grants/permits/attempts/receipts/runtime/native resume are not revived',
        method: 'export source with active queue/intents/grants, import, inspect target event types and queue counts',
        source: source(),
        async run() {
            const rootA = freshDir('A');
            await seed({
                root: rootA,
                scope: 's',
                session: 's1',
                events: [
                    msg('input'),
                    {type: 'input_accepted', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {inputId: 'i1'}, correlationId: 'c1'},
                    {type: 'delivery_attempt_planned', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'a1'}, correlationId: 'c2'},
                    {type: 'tool_intent', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {operationId: 'o1', grantRef: 'g1'}, correlationId: 'c3'},
                ],
            });
            const bundle = freshDir('bundle');
            await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: 's', logicalSessionId: 's1', targetDir: bundle});
            const target = freshDir('B');
            const imported = await importCanonicalBundle({bundleDir: bundle, targetRootDir: target, workspaceScopeId: 's', targetLogicalSessionId: 'B'});
            assert.deepEqual(imported.queue, {entries: 0, bytes: 0});
            assert.equal(imported.grantsRevived, false);
            assert.equal(imported.nativeResumeRefsRevived, false);
            const opened = await openSessionStore({root: target, workspaceScopeId: 's', logicalSessionId: 'B', writable: false});
            const types = opened.store.allEvents().map((e) => e.event.type);
            assert.equal(types.some((t) => ['input_accepted', 'delivery_attempt_planned', 'tool_intent'].includes(t)), false);
            const prov = opened.store.allEvents().find((e) => e.event.type === 'import_provenance').event.payload;
            assert.equal(prov.targetQueueNeverPopulated, true);
            return {queue: imported.queue, grantsRevived: false, nativeResumeRefsRevived: false, targetTypes: types, sourceQueueCounts: prov.sourceQueueCountsAtCursor};
        },
    });
});

windowsTest('store_bundle_AUTO-05 source bytes unchanged and target tab/continuation explicit', async () => {
    await recordCase(cases, {
        id: 'store_bundle_AUTO-05',
        expected: 'source raw snapshot unchanged; target tab binding null and continuationOf explicit',
        method: 'source before/after byte snapshots and target read-only open',
        source: source(),
        async run() {
            const rootA = freshDir('A');
            await seed({root: rootA, scope: 's', session: 's1', tab: {logicalTabId: 'tab-A'}});
            const snapshot = (dir) => {
                const out = {};
                const walk = (cur, rel) => {
                    for (const entry of readdirSync(cur, {withFileTypes: true})) {
                        const next = rel ? `${rel}/${entry.name}` : entry.name;
                        if (entry.isDirectory()) walk(path.join(cur, entry.name), next);
                        else out[next] = readFileSync(path.join(cur, entry.name));
                    }
                };
                walk(dir, '');
                return out;
            };
            const before = snapshot(rootA);
            const bundle = freshDir('bundle');
            const exported = await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: 's', logicalSessionId: 's1', targetDir: bundle});
            const target = freshDir('B');
            const imported = await importCanonicalBundle({bundleDir: bundle, targetRootDir: target, workspaceScopeId: 's', targetLogicalSessionId: 'B'});
            assert.equal(imported.ok, true);
            const after = snapshot(rootA);
            assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
            for (const key of Object.keys(before)) assert.ok(after[key].equals(before[key]));
            const opened = await openSessionStore({root: target, workspaceScopeId: 's', logicalSessionId: 'B', writable: false});
            assert.equal(opened.store.tabBinding, null);
            const prov = opened.store.allEvents().find((e) => e.event.type === 'import_provenance').event.payload;
            assert.equal(prov.continuationOf.sourceManifestDigest, exported.manifestDigest);
            return {sourceBytesUnchanged: true, sourceFiles: Object.keys(before).length, targetTab: null, continuationOf: true};
        },
    });
});

windowsTest('store_bundle_AUTO-06 late source receipt does not affect target; draft gets new identity', async () => {
    await recordCase(cases, {
        id: 'store_bundle_AUTO-06',
        expected: 'target events unchanged by late source receipt; draft inputId is fresh',
        method: 'import B, append late source receipt, compare target event count, create draft helper',
        source: source(),
        async run() {
            const rootA = freshDir('A');
            await seed({root: rootA, scope: 's', session: 's1'});
            const bundle = freshDir('bundle');
            await exportCanonicalBundle({sourceRoot: rootA, workspaceScopeId: 's', logicalSessionId: 's1', targetDir: bundle});
            const target = freshDir('B');
            const imported = await importCanonicalBundle({bundleDir: bundle, targetRootDir: target, workspaceScopeId: 's', targetLogicalSessionId: 'B'});
            const openedB = await openSessionStore({root: target, workspaceScopeId: 's', logicalSessionId: 'B', writable: false});
            const before = openedB.store.allEvents().length;
            const reopenedA = await openSessionStore({root: rootA, workspaceScopeId: 's', logicalSessionId: 's1', writable: true});
            await reopenedA.store.append([{type: 'delivery_receipt', purpose: 'system', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'late'}, correlationId: 'late'}]);
            await reopenedA.store.close();
            const afterOpen = await openSessionStore({root: target, workspaceScopeId: 's', logicalSessionId: 'B', writable: false});
            assert.equal(afterOpen.store.allEvents().length, before);
            assert.equal(afterOpen.store.allEvents().some((e) => e.event.type === 'delivery_receipt'), false);
            const sourceEventRef = imported.importedRefs[0] ?? {seq: 1};
            const draft = createDraftFromHistoricalInput(afterOpen.store, sourceEventRef);
            assert.equal(draft.ok, true);
            assert.equal(draft.newIdentity, true);
            assert.equal(draft.draft.attemptId, null);
            assert.equal(typeof draft.draft.inputId, 'string');
            return {targetEventsUnchanged: true, queue: imported.queue, draftInputId: draft.draft.inputId, draftNewIdentity: true};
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
    if (process.platform !== 'win32') return;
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
