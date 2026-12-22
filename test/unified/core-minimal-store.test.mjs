import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {openSessionStore} from '../../runtime/unified/core/store.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'core_minimal_store_AUTO';
const STORE = 'runtime/unified/core/store.mjs';
const JOURNAL = 'runtime/unified/core/journal.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/core-minimal-store.test.mjs';
const SOURCE_PATHS = [STORE, JOURNAL, CONTRACTS, LOCKS, SELF];
const source = () => sourceOf([STORE, JOURNAL, CONTRACTS, LOCKS, SELF]);
const isolation = createIsolatedRoot('core-minimal-store-auto');
const cases = [];
const STORE_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/unified/core/store.mjs')).href;

function runChild(settings) {
    const code = `
const {openSessionStore} = await import(${JSON.stringify(STORE_URL)});
const cfg = JSON.parse(process.env.VC_CHILD_CFG);
const r = await openSessionStore({root: cfg.root, workspaceScopeId: cfg.workspaceScopeId, logicalSessionId: cfg.logicalSessionId, writable: true});
if (r.ok) { await r.store.append([{type:'message', purpose:'user', visibility:'conversation', contentPolicy:'original', payload:{text:'from-child'}}]); await r.store.close(); console.log(JSON.stringify({ok:true})); }
else { console.log(JSON.stringify({ok:false, error:r.error})); }
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
        env: {...process.env, VC_CHILD_CFG: JSON.stringify(settings)},
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    return JSON.parse(line);
}

windowsTest('core_minimal_store_AUTO-01 two actual processes contend and never write simultaneously', async () => {
    await recordCase(cases, {
        id: 'core_minimal_store_AUTO-01',
        expected: 'second writer gets RESOURCE_BUSY; after first writer closes the second can write',
        method: 'real Store writer lock held by parent while spawned Node process attempts the same session',
        source: source(),
        async run() {
            const root = path.join(isolation.root, 'auto-01');
            const settings = {root, workspaceScopeId: 'scope-a', logicalSessionId: 'session-a'};
            const first = await openSessionStore({...settings, writable: true});
            assert.equal(first.ok, true);
            const blocked = runChild(settings);
            assert.equal(blocked.ok, false);
            assert.equal(blocked.error.code, 'RESOURCE_BUSY');
            await first.store.close();
            const allowed = runChild(settings);
            assert.equal(allowed.ok, true);
            const reopened = await openSessionStore({...settings, writable: false});
            assert.equal(reopened.ok, true);
            const texts = reopened.store.allEvents().filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
            assert.deepEqual(texts, ['from-child']);
            return {blocked: blocked.error.code, allowedAfterClose: allowed.ok, texts};
        },
    });
});

windowsTest('core_minimal_store_AUTO-02 history and tab binding replay after close', async () => {
    await recordCase(cases, {
        id: 'core_minimal_store_AUTO-02',
        expected: 'three fixture messages and tab binding replay exactly once in order after close/open',
        method: 'Store append, close, read-only reopen and pagination',
        source: source(),
        async run() {
            const root = path.join(isolation.root, 'auto-02');
            const settings = {root, workspaceScopeId: 'scope-b', logicalSessionId: 'session-b'};
            const opened = await openSessionStore({...settings, writable: true});
            await opened.store.append(['first', 'second', 'third'].map((text) => ({
                type: 'message',
                purpose: 'user',
                visibility: 'conversation',
                contentPolicy: 'original',
                payload: {text},
            })));
            await opened.store.setTabBinding({logicalTabId: 'tab-b'});
            await opened.store.close();
            const reopened = await openSessionStore({...settings, writable: false});
            assert.equal(reopened.ok, true);
            const page = reopened.store.readPage({afterSeq: 0, limit: 2});
            assert.equal(page.events.length, 2);
            assert.equal(page.hasMore, true);
            const page2 = reopened.store.readPage({afterSeq: page.nextCursor.afterSeq, limit: 200});
            assert.equal(page2.hasMore, false);
            const allRefs = [...page.events, ...page2.events];
            const texts = allRefs.filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
            assert.deepEqual(texts, ['first', 'second', 'third']);
            assert.equal(reopened.store.tabBinding.logicalTabId, 'tab-b');
            return {texts, tabBinding: reopened.store.tabBinding.logicalTabId, pageSizes: [page.events.length, page2.events.length]};
        },
    });
});

windowsTest('core_minimal_store_AUTO-03 unknown newer schema is read-only and leaves bytes unchanged', async () => {
    await recordCase(cases, {
        id: 'core_minimal_store_AUTO-03',
        expected: 'storageSchemaVersion=2 cannot be written or truncated; typed UNKNOWN_NEWER_SCHEMA read-only',
        method: 'Store open writable against modified metadata, byte snapshots',
        source: source(),
        async run() {
            const root = path.join(isolation.root, 'auto-03');
            const settings = {root, workspaceScopeId: 'scope-c', logicalSessionId: 'session-c'};
            const created = await openSessionStore({...settings, writable: true});
            await created.store.close();
            const dir = path.join(root, 'scopes', 'scope-c', 'sessions', 'session-c');
            const metaPath = path.join(dir, 'meta.json');
            const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
            writeFileSync(metaPath, JSON.stringify({...meta, storageSchemaVersion: 99}));
            const beforeMeta = readFileSync(metaPath);
            const beforeChunk = readFileSync(path.join(dir, '0000000000.vcj'));
            const opened = await openSessionStore({...settings, writable: true});
            assert.equal(opened.ok, true);
            assert.equal(opened.mode, 'read-only');
            assert.equal(opened.diagnosis.code, 'UNKNOWN_NEWER_SCHEMA');
            assert.equal(opened.store.writable, false);
            await opened.store.close();
            assert.ok(readFileSync(metaPath).equals(beforeMeta));
            assert.ok(readFileSync(path.join(dir, '0000000000.vcj')).equals(beforeChunk));
            return {mode: opened.mode, diagnosis: opened.diagnosis.code, bytesUnchanged: true};
        },
    });
});

test('core_minimal_store_AUTO-04 provider unavailable is not bypassed', async () => {
    await recordCase(cases, {
        id: 'core_minimal_store_AUTO-04',
        expected: 'writable open refuses without a working provider and creates no session directory',
        method: 'Store open with unavailable/empty/null provider and filesystem presence check',
        source: source(),
        async run() {
            const root = path.join(isolation.root, 'auto-04');
            const settings = {root, workspaceScopeId: 'scope-d', logicalSessionId: 'session-d'};
            const dir = path.join(root, 'scopes', 'scope-d', 'sessions', 'session-d');
            const fault = await openSessionStore({...settings, writable: true, provider: {ok: false, error: {code: 'PROVIDER_UNAVAILABLE', reason: 'TEST'}}});
            assert.equal(fault.ok, false);
            assert.equal(fault.error.code, 'PROVIDER_UNAVAILABLE');
            assert.equal(existsSync(dir), false);
            const empty = await openSessionStore({...settings, writable: true, provider: {}});
            assert.equal(empty.ok, false);
            assert.equal(empty.error.code, 'PROVIDER_UNAVAILABLE');
            const positive = await openSessionStore({...settings, writable: true});
            if (process.platform !== 'win32') {
                assert.equal(positive.ok, false);
                assert.equal(positive.error.code, 'PROVIDER_UNAVAILABLE');
                assert.equal(existsSync(dir), false);
                return {unsupported: true};
            }
            assert.equal(positive.ok, true);
            await positive.store.close();
            return {fault: fault.error.code, empty: empty.error.code, noDirCreated: true, positiveControl: positive.mode};
        },
    });
});

after(() => {
    const cleanup = isolation.cleanup();
    if (process.platform !== 'win32') return;
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
