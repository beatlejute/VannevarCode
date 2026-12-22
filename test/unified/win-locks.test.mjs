import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {getWinLocksProvider} from '../../runtime/unified/services/win-locks.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'win_locks_AUTO';
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/win-locks.test.mjs';
const SOURCE_PATHS = [LOCKS, SELF];
const source = () => sourceOf([LOCKS, SELF]);
const LOCKS_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/unified/services/win-locks.mjs')).href;
const isolation = createIsolatedRoot('win-locks-auto');
const cases = [];

function provider() {
    const loaded = getWinLocksProvider();
    assert.equal(loaded.ok, true, JSON.stringify(loaded.error));
    return loaded.provider;
}

function runChild(body, cfg = {}) {
    const code = `
const mod = await import(${JSON.stringify(LOCKS_URL)});
const loaded = mod.getWinLocksProvider();
if (!loaded.ok) { console.log(JSON.stringify({provider: loaded.error})); process.exit(2); }
const provider = loaded.provider;
const cfg = ${JSON.stringify(cfg)};
${body}
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split(/\r?\n/).filter(Boolean).pop());
}

windowsTest('win_locks_AUTO-01 two actual processes cannot both hold the session lock', async () => {
    await recordCase(cases, {
        id: 'win_locks_AUTO-01',
        expected: 'a second process receives RESOURCE_BUSY while the first holds the session lock',
        method: 'Win32 LockFileEx through provider in parent and child processes',
        source: source(),
        run() {
            const p = provider();
            const lockPath = path.join(isolation.root, 'auto-01', 'session.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const held = p.openSessionLock(lockPath, {create: true});
            const blocked = runChild(
                `try { const l = provider.openSessionLock(cfg.lockPath, {create: true}); l.release(); console.log(JSON.stringify({ok: true})); } catch (e) { console.log(JSON.stringify({ok: false, code: e.code})); }`,
                {lockPath},
            );
            assert.equal(blocked.ok, false);
            assert.equal(blocked.code, 'RESOURCE_BUSY');
            held.release();
            const allowed = runChild(
                `try { const l = provider.openSessionLock(cfg.lockPath, {create: true}); l.release(); console.log(JSON.stringify({ok: true})); } catch (e) { console.log(JSON.stringify({ok: false, code: e.code})); }`,
                {lockPath},
            );
            assert.equal(allowed.ok, true);
            return {blocked: blocked.code, allowedAfterRelease: allowed.ok};
        },
    });
});

windowsTest('win_locks_AUTO-02 owner close/death releases lock; timestamp does not steal', async () => {
    await recordCase(cases, {
        id: 'win_locks_AUTO-02',
        expected: 'lock survives mtime changes and wait, releases on owner exit/death, double release is harmless',
        method: 'in-process lock, mtime touch, spawned holder killed',
        source: source(),
        async run() {
            const p = provider();
            const lockPath = path.join(isolation.root, 'auto-02', 'lifetime.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const held = p.openSessionLock(lockPath, {create: true});
            utimesSync(lockPath, new Date(), new Date(Date.now() + 10_000));
            await new Promise((r) => setTimeout(r, 50));
            let busy = null;
            try {
                p.openSessionLock(lockPath, {create: true});
            } catch (error) {
                busy = error.code;
            }
            assert.equal(busy, 'RESOURCE_BUSY');
            assert.equal(held.release(), true);
            assert.equal(held.release(), false);
            const childCode = `
const mod = await import(${JSON.stringify(LOCKS_URL)});
const loaded = mod.getWinLocksProvider();
const lock = loaded.provider.openSessionLock(${JSON.stringify(lockPath)}, {create: true});
console.log(JSON.stringify({ready: true}));
await new Promise((r) => setTimeout(r, 60000));
`;
            const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
            const ready = await new Promise((resolve, reject) => {
                let out = '';
                const timer = setTimeout(() => reject(new Error('holder timeout')), 10000);
                child.stdout.on('data', (c) => {
                    out += c.toString('utf8');
                    if (out.includes('{')) {
                        clearTimeout(timer);
                        resolve(true);
                    }
                });
                child.on('error', (e) => {
                    clearTimeout(timer);
                    reject(e);
                });
            });
            assert.equal(ready, true);
            let aliveBusy = null;
            try {
                p.openSessionLock(lockPath, {create: true});
            } catch (error) {
                aliveBusy = error.code;
            }
            assert.equal(aliveBusy, 'RESOURCE_BUSY');
            child.kill('SIGKILL');
            await new Promise((resolve) => {
                if (child.exitCode !== null || child.signalCode !== null) return resolve();
                child.once('exit', resolve);
                setTimeout(resolve, 3000);
            });
            const afterDeath = p.openSessionLock(lockPath, {create: true});
            afterDeath.release();
            return {mtimeBusy: busy, aliveBusy, acquiredAfterDeath: true};
        },
    });
});

windowsTest('win_locks_AUTO-03 handles are non-inheritable and opaque', async () => {
    await recordCase(cases, {
        id: 'win_locks_AUTO-03',
        expected: 'handle reports non-inheritable, exposes no raw handle in keys/JSON, grandchild does not retain lock',
        method: 'handle flag/JSON inspection and spawned owner with long-lived grandchild',
        source: source(),
        run() {
            const p = provider();
            const lockPath = path.join(isolation.root, 'auto-03', 'inherit.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const held = p.openSessionLock(lockPath, {create: true});
            assert.equal(held.inheritable, false);
            assert.deepEqual(Object.keys(held), []);
            const json = JSON.parse(JSON.stringify(held));
            assert.equal(Object.hasOwn(json, 'handle'), false);
            held.release();
            const code = `
const mod = await import(${JSON.stringify(LOCKS_URL)});
const loaded = mod.getWinLocksProvider();
const lock = loaded.provider.openSessionLock(${JSON.stringify(lockPath)}, {create: true});
const { spawn } = await import('node:child_process');
const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
await new Promise((resolve) => gc.once('spawn', resolve));
console.log(JSON.stringify({grandchildPid: gc.pid, inheritable: lock.inheritable}));
setTimeout(() => process.exit(0), 100);
`;
            const owner = spawnSync(process.execPath, ['--input-type=module', '-e', code], {encoding: 'utf8', timeout: 10000, windowsHide: true});
            assert.equal(owner.status, 0, owner.stderr);
            const info = JSON.parse(owner.stdout.trim().split(/\r?\n/).filter(Boolean).pop());
            assert.equal(info.inheritable, false);
            const acquired = p.openSessionLock(lockPath, {create: true});
            acquired.release();
            spawnSync('taskkill', ['/pid', String(info.grandchildPid), '/T', '/F'], {windowsHide: true});
            return {inheritable: held.inheritable, keys: Object.keys(held).length, acquiredWithGrandchildAlive: true};
        },
    });
});

windowsTest('win_locks_AUTO-04 missing or replaced lease identity does not grant capacity', async () => {
    await recordCase(cases, {
        id: 'win_locks_AUTO-04',
        expected: 'lease occupancy comes from share=0 handle; missing or replaced slot identity is typed refusal',
        method: 'real slot files, FileIdInfo identity, replacement, control lock preserve check',
        source: source(),
        run() {
            const p = provider();
            const dir = path.join(isolation.root, 'auto-04', 'slots');
            mkdirSync(dir, {recursive: true});
            const slot = path.join(dir, '00.lease');
            writeFileSync(slot, 'slot');
            const identity = p.getFileIdentity(slot);
            const lease = p.acquireLeaseSlot(slot, identity);
            let busy = null;
            try {
                p.acquireLeaseSlot(slot, identity);
            } catch (error) {
                busy = error.code;
            }
            assert.equal(busy, 'RESOURCE_BUSY');
            lease.release();
            const missing = path.join(dir, '01.lease');
            let missingCode = null;
            try {
                p.acquireLeaseSlot(missing, identity);
            } catch (error) {
                missingCode = error.code;
            }
            assert.equal(missingCode, 'LEASE_MISSING');
            assert.equal(existsSync(missing), false);
            rmSync(slot);
            writeFileSync(slot, 'slot');
            let mismatch = null;
            try {
                p.acquireLeaseSlot(slot, identity);
            } catch (error) {
                mismatch = error.code;
            }
            assert.equal(mismatch, 'IDENTITY_MISMATCH');
            assert.notDeepEqual(p.getFileIdentity(slot), identity);
            const controlPath = path.join(isolation.root, 'auto-04', 'control.lock');
            writeFileSync(controlPath, 'keep-me');
            const control = p.openControlLock(controlPath, {create: true});
            control.release();
            assert.equal(readFileSync(controlPath, 'utf8'), 'keep-me');
            return {busy, missing: missingCode, mismatch, controlPreserved: true};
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
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
