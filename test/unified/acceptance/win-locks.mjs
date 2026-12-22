import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {getWinLocksProvider, WinLockError} from '../../../runtime/unified/services/win-locks.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'win_locks';
const IDS = ['win_locks-01', 'win_locks-02', 'win_locks-03', 'win_locks-04'];
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/acceptance/win-locks.mjs';
const SOURCE_PATHS = [LOCKS, SELF];
const sourceFor = (caseId) => ({...sourceOf([LOCKS]), caseId});
const LOCKS_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/services/win-locks.mjs')).href;
const isolation = createIsolatedRoot('win-locks');

function provider() {
    const loaded = getWinLocksProvider();
    assert.equal(loaded.ok, true, JSON.stringify(loaded.error));
    return loaded.provider;
}

function childScript(body) {
    return `
const mod = await import(${JSON.stringify(LOCKS_URL)});
const loaded = mod.getWinLocksProvider();
if (!loaded.ok) { console.log(JSON.stringify({provider: loaded.error})); process.exit(2); }
const provider = loaded.provider;
const cfg = JSON.parse(process.env.VC_LOCK_CFG);
${body}
`;
}

function runChild(body, cfg) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', childScript(body)], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
        env: {...process.env, VC_LOCK_CFG: JSON.stringify(cfg)},
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
    });
    assert.equal(result.status, 0, `child failed code=${result.status} stderr=${result.stderr}`);
    const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    return JSON.parse(line);
}

function spawnHolder(lockPath) {
    const code = childScript(`
const lock = provider.openSessionLock(cfg.lockPath, {create: true});
console.log(JSON.stringify({ready: true, identity: lock.identity, pid: process.pid}));
await new Promise((resolve) => setTimeout(resolve, 60000));
`);
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
        env: {...process.env, VC_LOCK_CFG: JSON.stringify({lockPath})},
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (c) => {
        stderr += c.toString('utf8');
    });
    const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`holder timeout; stderr=${stderr.slice(0, 200)}`)), 10000);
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
        id: 'win_locks-01',
        expected: 'two actual processes cannot hold the same session lock; second gets RESOURCE_BUSY',
        method: 'Win32 LockFileEx via provider in parent and spawned Node process',
        source: sourceFor('win_locks-01'),
        async run() {
            const p = provider();
            const lockPath = path.join(isolation.root, 'locks', 'session.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const held = p.openSessionLock(lockPath, {create: true});
            const blocked = runChild(
                `
try {
  const lock = provider.openSessionLock(cfg.lockPath, {create: true});
  lock.release();
  console.log(JSON.stringify({ok: true}));
} catch (error) {
  console.log(JSON.stringify({ok: false, code: error.code, win32Error: error.detail?.win32Error}));
}
`,
                {lockPath},
            );
            assert.equal(blocked.ok, false);
            assert.equal(blocked.code, 'RESOURCE_BUSY');
            assert.equal(blocked.win32Error, 33);
            assert.equal(held.isHeld(), true);
            held.release();
            const allowed = runChild(
                `
try {
  const lock = provider.openSessionLock(cfg.lockPath, {create: true});
  const held = lock.isHeld();
  lock.release();
  console.log(JSON.stringify({ok: true, held}));
} catch (error) {
  console.log(JSON.stringify({ok: false, code: error.code}));
}
`,
                {lockPath},
            );
            assert.equal(allowed.ok, true);
            assert.equal(allowed.held, true);
            return {blockedCode: blocked.code, blockedWin32: blocked.win32Error, allowedAfterRelease: allowed.ok};
        },
    },
    {
        id: 'win_locks-02',
        expected: 'owner close/death releases the OS lock; timestamp changes and waiting do not permit steal',
        method: 'Win32 lock held in-process and in a killed child process; mtime touch and wait while held',
        source: sourceFor('win_locks-02'),
        async run() {
            const p = provider();
            const lockPath = path.join(isolation.root, 'locks', 'lifetime.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const lock = p.openSessionLock(lockPath, {create: true});
            let secondCode = null;
            try {
                p.openSessionLock(lockPath, {create: true});
            } catch (error) {
                secondCode = error.code;
            }
            assert.equal(secondCode, 'RESOURCE_BUSY');
            utimesSync(lockPath, new Date(), new Date(Date.now() + 5000));
            await new Promise((resolve) => setTimeout(resolve, 80));
            let afterTouchCode = null;
            try {
                p.openSessionLock(lockPath, {create: true});
            } catch (error) {
                afterTouchCode = error.code;
            }
            assert.equal(afterTouchCode, 'RESOURCE_BUSY');
            assert.equal(lock.release(), true);
            assert.equal(lock.release(), false);
            const reacquired = p.openSessionLock(lockPath, {create: true});
            reacquired.release();
            // Owner death: a live child holds the lock; killing it releases the OS lock.
            const holder = await spawnHolder(lockPath);
            const holderReady = await holder.ready;
            assert.equal(holderReady.ready, true);
            let whileAliveCode = null;
            try {
                p.openSessionLock(lockPath, {create: true});
            } catch (error) {
                whileAliveCode = error.code;
            }
            assert.equal(whileAliveCode, 'RESOURCE_BUSY');
            await holder.kill();
            const afterDeath = p.openSessionLock(lockPath, {create: true});
            assert.equal(afterDeath.isHeld(), true);
            afterDeath.release();
            return {
                secondHandle: secondCode,
                afterTimestampTouch: afterTouchCode,
                doubleReleaseReturnsFalse: true,
                whileOwnerAlive: whileAliveCode,
                acquiredAfterOwnerDeath: true,
            };
        },
    },
    {
        id: 'win_locks-03',
        expected: 'lock handles are non-inheritable and a live grandchild does not retain the lock',
        method: 'Win32 handle flag inspection plus spawned owner that spawns a long-lived grandchild and exits',
        source: sourceFor('win_locks-03'),
        async run() {
            const p = provider();
            const lockPath = path.join(isolation.root, 'locks', 'inherit.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const held = p.openSessionLock(lockPath, {create: true});
            assert.equal(held.inheritable, false);
            const json = JSON.parse(JSON.stringify(held));
            assert.equal(Object.hasOwn(json, 'handle'), false);
            assert.equal(Object.keys(held).length, 0);
            held.release();
            const ownerCode = childScript(`
const { spawn } = await import('node:child_process');
const lock = provider.openSessionLock(cfg.lockPath, {create: true});
const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
await new Promise((resolve) => grandchild.once('spawn', resolve));
console.log(JSON.stringify({ ready: true, grandchildPid: grandchild.pid, inheritable: lock.inheritable, ownerPid: process.pid }));
// Exit while still holding the native handle; only non-inheritance prevents the grandchild from keeping it.
setTimeout(() => process.exit(0), 100);
`);
            const owner = spawnSync(process.execPath, ['--input-type=module', '-e', ownerCode], {
                cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
                env: {...process.env, VC_LOCK_CFG: JSON.stringify({lockPath})},
                encoding: 'utf8',
                timeout: 10000,
                windowsHide: true,
            });
            assert.equal(owner.status, 0, owner.stderr);
            const line = owner.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
            const info = JSON.parse(line);
            assert.equal(info.inheritable, false);
            const acquired = p.openSessionLock(lockPath, {create: true});
            assert.equal(acquired.isHeld(), true);
            acquired.release();
            spawnSync('taskkill', ['/pid', String(info.grandchildPid), '/T', '/F'], {windowsHide: true, encoding: 'utf8'});
            return {
                inheritableFlag: held.inheritable,
                serialisedRawHandle: Object.hasOwn(json, 'handle'),
                grandchildAliveWhileAcquired: info.grandchildPid > 0,
                acquiredWhileGrandchildAlive: true,
            };
        },
    },
    {
        id: 'win_locks-04',
        expected: 'missing or replaced published lease identity never grants capacity; slot occupancy is authoritative',
        method: 'real lease files with FileIdInfo identity checks, exclusive share=0 open, rename/replacement',
        source: sourceFor('win_locks-04'),
        async run() {
            const p = provider();
            const slotsDir = path.join(isolation.root, 'provider-root', 'slots');
            mkdirSync(slotsDir, {recursive: true});
            const slotPath = path.join(slotsDir, '00.lease');
            writeFileSync(slotPath, '');
            const identity = p.getFileIdentity(slotPath);
            assert.match(identity.volumeSerial, /^[0-9a-f]{16}$/);
            assert.match(identity.fileId, /^[0-9a-f]{32}$/);
            const lease = p.acquireLeaseSlot(slotPath, identity);
            let busyCode = null;
            try {
                p.acquireLeaseSlot(slotPath, identity);
            } catch (error) {
                busyCode = error.code;
            }
            assert.equal(busyCode, 'RESOURCE_BUSY');
            lease.release();
            const again = p.acquireLeaseSlot(slotPath, identity);
            again.release();
            const missingPath = path.join(slotsDir, '01.lease');
            let missingCode = null;
            try {
                p.acquireLeaseSlot(missingPath, identity);
            } catch (error) {
                missingCode = error.code;
            }
            assert.equal(missingCode, 'LEASE_MISSING');
            assert.equal(existsSync(missingPath), false, 'missing slot must not be recreated');
            // Replace the published slot file with a freshly created file at the same path.
            rmSync(slotPath);
            writeFileSync(slotPath, '');
            let mismatchCode = null;
            try {
                p.acquireLeaseSlot(slotPath, identity);
            } catch (error) {
                mismatchCode = error.code;
            }
            assert.equal(mismatchCode, 'IDENTITY_MISMATCH');
            const replacedIdentity = p.getFileIdentity(slotPath);
            assert.notDeepEqual(replacedIdentity, identity);
            const controlPath = path.join(isolation.root, 'provider-root', 'provider-control.lock');
            const controlPayload = Buffer.from('existing-control-bytes', 'utf8');
            writeFileSync(controlPath, controlPayload);
            const control = p.openControlLock(controlPath, {create: true});
            const controlIdentity = control.identity;
            let controlBusy = null;
            try {
                p.openControlLock(controlPath, {create: true});
            } catch (error) {
                controlBusy = error.code;
            }
            assert.equal(controlBusy, 'RESOURCE_BUSY');
            control.release();
            assert.ok(readFileSync(controlPath).equals(controlPayload), 'control lock must not truncate existing file');
            const controlAgain = p.openControlLock(controlPath, {create: false, expectedIdentity: controlIdentity});
            controlAgain.release();
            return {
                leaseIdentity: identity,
                busySecondAcquire: busyCode,
                missingSlot: missingCode,
                missingSlotCreated: existsSync(missingPath),
                replacedMismatch: mismatchCode,
                controlBusy,
                controlPreserved: true,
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
        console.error(`win-locks --verify failed: ${error.message}`);
        process.exit(1);
    }
} else if (process.platform !== 'win32') {
    console.error('win-locks requires win32');
    process.exit(2);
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
