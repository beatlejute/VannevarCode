import {spawn} from 'node:child_process';
import {readFileSync, existsSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {openSessionStore} from '../../../runtime/unified/core/store.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'core_minimal_store';
const IDS = [
    'core_minimal_store-01',
    'core_minimal_store-02',
    'core_minimal_store-03',
    'core_minimal_store-04',
];
const STORE = 'runtime/unified/core/store.mjs';
const JOURNAL = 'runtime/unified/core/journal.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/acceptance/core-minimal-store.mjs';
const SOURCE_PATHS = [STORE, JOURNAL, CONTRACTS, LOCKS, SELF];
const sourceFor = (caseId) => ({...sourceOf([STORE, JOURNAL, CONTRACTS, LOCKS]), caseId});
const STORE_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/core/store.mjs')).href;

const isolation = createIsolatedRoot('core-minimal-store');

function childCode(mode) {
    return `
const {openSessionStore} = await import(${JSON.stringify(STORE_URL)});
const cfg = JSON.parse(process.env.VC_CHILD_CFG);
if (cfg.mode === 'hold') {
  const r = await openSessionStore({root: cfg.root, workspaceScopeId: 'scope-child', logicalSessionId: 'session-child', writable: true});
  if (!r.ok) { console.log(JSON.stringify({ready: false, error: r.error})); process.exit(1); }
  await r.store.append([{type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text: 'child-holding'}}]);
  console.log(JSON.stringify({ready: true, pid: process.pid, refs: [r.store.nextSeq]}));
  await new Promise((resolve) => setTimeout(resolve, 60000));
  process.exit(0);
}
if (cfg.mode === 'contend') {
  const r = await openSessionStore({root: cfg.root, workspaceScopeId: cfg.workspaceScopeId, logicalSessionId: cfg.logicalSessionId, writable: true});
  if (r.ok) {
    await r.store.close();
    console.log(JSON.stringify({ok: true}));
  } else {
    console.log(JSON.stringify({ok: false, error: r.error}));
  }
} else if (cfg.mode === 'append-close') {
  const r = await openSessionStore({root: cfg.root, workspaceScopeId: cfg.workspaceScopeId, logicalSessionId: cfg.logicalSessionId, writable: true});
  if (!r.ok) { console.log(JSON.stringify({ok: false, error: r.error})); process.exit(1); }
  await r.store.append(cfg.events.map((text) => ({type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text}})));
  await r.store.setTabBinding({logicalTabId: 'tab-child'});
  const epoch = r.store.ownerEpoch;
  await r.store.close();
  console.log(JSON.stringify({ok: true, ownerEpoch: epoch}));
}
`;
}

function runChild(mode, cfg) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childCode(mode)], {
            cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
            env: {...process.env, VC_CHILD_CFG: JSON.stringify({mode, ...cfg})},
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
        });
        const timer = setTimeout(() => {
            try {
                child.kill('SIGKILL');
            } catch {}
            reject(new Error(`child ${mode} timed out; stderr=${stderr.slice(0, 200)}`));
        }, 15000);
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('exit', (code, signal) => {
            clearTimeout(timer);
            const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
            let parsed = null;
            try {
                parsed = line ? JSON.parse(line) : null;
            } catch {}
            resolve({code, signal, stdout, stderr, json: parsed});
        });
    });
}

async function spawnHolder(settings) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode('hold')], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
        env: {...process.env, VC_CHILD_CFG: JSON.stringify({mode: 'hold', ...settings})},
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (c) => {
        stderr += c.toString('utf8');
    });
    const ready = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`holder did not become ready; stderr=${stderr.slice(0, 200)}`));
        }, 10000);
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
            const line = stdout.trim().split(/\r?\n/).find((l) => l.startsWith('{'));
            if (line) {
                clearTimeout(timer);
                try {
                    resolve(JSON.parse(line));
                } catch (error) {
                    reject(error);
                }
            }
        });
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('exit', (code) => {
            if (!stdout.includes('{')) {
                clearTimeout(timer);
                reject(new Error(`holder exited before ready: code=${code} stderr=${stderr.slice(0, 200)}`));
            }
        });
    });
    return {
        child,
        ready,
        async kill() {
            if (child.exitCode === null && child.signalCode === null) {
                try {
                    child.kill('SIGKILL');
                } catch {}
            }
            await new Promise((resolve) => {
                if (child.exitCode !== null || child.signalCode !== null) return resolve();
                const timer = setTimeout(resolve, 3000);
                child.once('exit', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        },
    };
}

const caseSpecs = [
    {
        id: 'core_minimal_store-01',
        expected: 'two actual processes contend for one session and cannot write simultaneously; owner death releases OS lock',
        method: 'real Win32 lock provider across spawned Node processes (hold + contend + kill)',
        source: sourceFor('core_minimal_store-01'),
        async run() {
            const root = path.join(isolation.root, 'case-01');
            const settings = {root, workspaceScopeId: 'scope-child', logicalSessionId: 'session-child'};
            const holder = await spawnHolder(settings);
            let contender;
            try {
                assert.equal(holder.ready.ready, true);
                contender = await runChild('contend', settings);
                assert.equal(contender.code, 0);
                assert.equal(contender.json.ok, false);
                assert.equal(contender.json.error.code, 'RESOURCE_BUSY');
                // Read-only history is available while the live holder owns the writer lock.
                const readOnly = await openSessionStore({...settings, writable: false});
                assert.equal(readOnly.ok, true);
                assert.equal(readOnly.mode, 'read-only');
                assert.ok(readOnly.store.allEvents().some((e) => e.event.payload?.text === 'child-holding'));
            } finally {
                await holder.kill();
            }
            const afterDeath = await openSessionStore({...settings, writable: true});
            assert.equal(afterDeath.ok, true, JSON.stringify(afterDeath.error));
            assert.equal(afterDeath.mode, 'read-write');
            await afterDeath.store.append([{type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text: 'after-death'}}]);
            await afterDeath.store.close();
            return {
                contenderCode: contender.json.error.code,
                readOnlyWhileHeld: true,
                acquisitionAfterOwnerDeath: true,
                ownerEpochAfterDeath: afterDeath.store.ownerEpoch,
            };
        },
    },
    {
        id: 'core_minimal_store-02',
        expected: 'fixture history and session-tab binding replay through Store open after close and after writer death',
        method: 'real Store create/append/close/reopen plus child-process write-and-close with a second writer epoch',
        source: sourceFor('core_minimal_store-02'),
        async run() {
            const root = path.join(isolation.root, 'case-02');
            const settings = {root, workspaceScopeId: 'scope-history', logicalSessionId: 'session-history'};
            const opened = await openSessionStore({...settings, writable: true});
            assert.equal(opened.ok, true);
            await opened.store.append(['one', 'two', 'three'].map((text) => ({
                type: 'message',
                purpose: 'user',
                visibility: 'conversation',
                contentPolicy: 'original',
                payload: {text},
            })));
            await opened.store.setTabBinding({logicalTabId: 'tab-main', selectedEngine: 'test/fixture-alpha'});
            await opened.store.close();
            const reopened = await openSessionStore({...settings, writable: false});
            assert.equal(reopened.ok, true);
            assert.equal(reopened.mode, 'read-only');
            const texts = reopened.store.allEvents().filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
            assert.deepEqual(texts, ['one', 'two', 'three']);
            assert.deepEqual(reopened.store.tabBinding, {logicalTabId: 'tab-main', selectedEngine: 'test/fixture-alpha'});
            assert.equal(reopened.store.diagnosis, null);
            const child = await runChild('append-close', {
                ...settings,
                events: ['four-from-child'],
            });
            assert.equal(child.code, 0, child.stderr);
            assert.equal(child.json.ok, true);
            const finalRead = await openSessionStore({...settings, writable: false});
            assert.equal(finalRead.ok, true);
            const finalTexts = finalRead.store.allEvents().filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
            assert.deepEqual(finalTexts, ['one', 'two', 'three', 'four-from-child']);
            const source = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/core/store.mjs'), 'utf8');
            assert.equal(/child_process/.test(source), false, 'opening history must not launch a CLI');
            return {
                replayTexts: texts,
                tabBindingReplayed: reopened.store.tabBinding.logicalTabId,
                childOwnerEpoch: child.json.ownerEpoch,
                finalTexts,
                cliLaunchOnOpen: false,
            };
        },
    },
    {
        id: 'core_minimal_store-03',
        expected: 'unknown newer storage schema opens read-only and never writes or truncates bytes',
        method: 'real Store file bytes snapshotted before/after writable open attempt on schemaVersion=2 metadata',
        source: sourceFor('core_minimal_store-03'),
        async run() {
            const root = path.join(isolation.root, 'case-03');
            const settings = {root, workspaceScopeId: 'scope-schema', logicalSessionId: 'session-schema'};
            const created = await openSessionStore({...settings, writable: true});
            assert.equal(created.ok, true);
            await created.store.append([{type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text: 'before-upgrade'}}]);
            await created.store.close();
            const metaPath = path.join(root, 'scopes', 'scope-schema', 'sessions', 'session-schema', 'meta.json');
            const chunkPath = path.join(root, 'scopes', 'scope-schema', 'sessions', 'session-schema', '0000000000.vcj');
            const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
            const futureMeta = {...meta, storageSchemaVersion: 2};
            writeFileSync(metaPath, `${JSON.stringify(futureMeta, null, 2)}\n`, 'utf8');
            const beforeMeta = readFileSync(metaPath);
            const beforeChunk = readFileSync(chunkPath);
            const opened = await openSessionStore({...settings, writable: true});
            assert.equal(opened.ok, true);
            assert.equal(opened.mode, 'read-only');
            assert.equal(opened.store.writable, false);
            assert.equal(opened.diagnosis.code, 'UNKNOWN_NEWER_SCHEMA');
            let appendError = null;
            try {
                await opened.store.append([{type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text: 'must-not-write'}}]);
            } catch (error) {
                appendError = error;
            }
            assert.equal(appendError?.code, 'STORE_READ_ONLY');
            await opened.store.close().catch(() => {});
            assert.ok(readFileSync(metaPath).equals(beforeMeta));
            assert.ok(readFileSync(chunkPath).equals(beforeChunk));
            const readOnly = await openSessionStore({...settings, writable: false});
            assert.equal(readOnly.ok, true);
            assert.equal(readOnly.mode, 'read-only');
            assert.equal(readOnly.diagnosis.code, 'UNKNOWN_NEWER_SCHEMA');
            return {
                mode: opened.mode,
                diagnosis: opened.diagnosis.code,
                appendRejected: appendError.code,
                metaBytesUnchanged: true,
                chunkBytesUnchanged: true,
            };
        },
    },
    {
        id: 'core_minimal_store-04',
        expected: 'provider unavailable/read-only is not bypassed by any fixture or fallback mode',
        method: 'Store open writable with explicit unavailable provider and with missing provider methods; filesystem check',
        source: sourceFor('core_minimal_store-04'),
        async run() {
            const root = path.join(isolation.root, 'case-04');
            const settings = {root, workspaceScopeId: 'scope-provider', logicalSessionId: 'session-provider'};
            const sessionDir = path.join(root, 'scopes', 'scope-provider', 'sessions', 'session-provider');
            const unavailable = await openSessionStore({
                ...settings,
                writable: true,
                provider: {ok: false, error: {code: 'PROVIDER_UNAVAILABLE', reason: 'TEST_FAULT'}},
            });
            assert.equal(unavailable.ok, false);
            assert.equal(unavailable.error.code, 'PROVIDER_UNAVAILABLE');
            assert.equal(unavailable.error.reason, 'TEST_FAULT');
            assert.equal(existsSync(sessionDir), false, 'no session directory may be created without provider');
            const badProvider = await openSessionStore({...settings, writable: true, provider: {}});
            assert.equal(badProvider.ok, false);
            assert.equal(badProvider.error.code, 'PROVIDER_UNAVAILABLE');
            const nullProvider = await openSessionStore({...settings, writable: true, provider: null});
            assert.equal(nullProvider.ok, false);
            assert.equal(nullProvider.error.code, 'PROVIDER_UNAVAILABLE');
            // Positive control: with the real provider the same settings open for writing.
            const normal = await openSessionStore({...settings, writable: true});
            assert.equal(normal.ok, true);
            assert.equal(normal.mode, 'read-write');
            await normal.store.close();
            const readOnly = await openSessionStore({...settings, writable: false});
            assert.equal(readOnly.ok, true);
            assert.equal(readOnly.mode, 'read-only');
            return {
                unavailable: unavailable.error.code,
                badProvider: badProvider.error.code,
                nullProvider: nullProvider.error.code,
                noDirectoryWithoutProvider: true,
                positiveControlMode: normal.mode,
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
        console.error(`core-minimal-store --verify failed: ${error.message}`);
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
                before: {rootExisted: true},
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
