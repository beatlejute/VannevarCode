import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
    Guardian,
    GuardianError,
    RecoveryGuardian,
    connectRecoveryGuardian,
    createGuardian,
} from '../../runtime/unified/services/guardian.mjs';
import {openProviderControl} from '../../runtime/unified/services/provider-control.mjs';
import {getWinLocksProvider} from '../../runtime/unified/services/win-locks.mjs';
import {getWinProcessProvider, quoteWindowsArg} from '../../runtime/unified/services/win-process.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'win_guardian_ipc_AUTO';
const GUARDIAN = 'runtime/unified/services/guardian.mjs';
const HELPER = 'runtime/unified/services/guardian-helper.mjs';
const PROCESS = 'runtime/unified/services/win-process.mjs';
const PC = 'runtime/unified/services/provider-control.mjs';
const LOCK = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/win-guardian-ipc.test.mjs';
const SOURCE_PATHS = [GUARDIAN, HELPER, PROCESS, PC, LOCK, SELF];
const source = () => sourceOf([GUARDIAN, HELPER, PROCESS, PC, LOCK, SELF]);
const isolation = createIsolatedRoot('win-guardian-ipc-auto');
const cases = [];
let seq = 0;
const MODULE_URLS = {
    providerControl: pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/unified/services/provider-control.mjs')).href,
    winProcess: pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/unified/services/win-process.mjs')).href,
    guardian: pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/unified/services/guardian.mjs')).href,
};

function provider() {
    const loaded = getWinProcessProvider();
    assert.equal(loaded.ok, true, JSON.stringify(loaded.error));
    return loaded.provider;
}

function lockProvider() {
    const loaded = getWinLocksProvider();
    assert.equal(loaded.ok, true, JSON.stringify(loaded.error));
    return loaded.provider;
}

function freshBase(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}

function openControl(base) {
    const result = openProviderControl({
        globalStorageDir: base,
        hostAuthority: 'host-guardian',
        installBinding: 'install-guardian',
        canonicalGuard: {status: 'fresh'},
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.control;
}

async function waitGone(p, pid, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (p.getProcessIdentity(pid) === null) return true;
        await new Promise((r) => setTimeout(r, 25));
    }
    return p.getProcessIdentity(pid) === null;
}

windowsTest('win_guardian_ipc_AUTO-01 bootstrap crash windows clean up by exact identity', async () => {
    await recordCase(cases, {
        id: 'win_guardian_ipc_AUTO-01',
        expected: 'faults before/after spawn/connect/handshake abort via exact helper identity, not wildcard kill',
        method: 'createGuardian fault injection at each phase with OS identity checks',
        source: source(),
        async run() {
            const p = provider();
            let invalid = null;
            try {
                await createGuardian({provider: {}, control: openControl(freshBase('pre'))});
            } catch (error) {
                invalid = error;
            }
            assert.equal(invalid?.code, 'INVALID_ARGUMENT');
            const phases = {};
            for (const phase of ['afterSpawnBeforeIdentity', 'afterIdentity', 'afterConnect', 'afterHandshake']) {
                const control = openControl(freshBase(`f-${phase}`));
                let pid = null;
                let caught = null;
                try {
                    await createGuardian({
                        provider: p,
                        control,
                        fault(name, info) {
                            if (name !== phase) return null;
                            pid = info.pid;
                            return 'throw';
                        },
                    });
                } catch (error) {
                    caught = error;
                }
                assert.ok(caught instanceof GuardianError);
                assert.equal(caught.code, 'BOOTSTRAP_ABORTED');
                assert.equal(caught.detail.cleanup.terminatedExactIdentity, true);
                assert.equal(caught.detail.cleanup.exited, true);
                assert.equal(await waitGone(p, pid), true);
                phases[phase] = {pid, cleanup: 'exact_identity'};
            }
            return {beforeCreate: invalid.code, phases};
        },
    });
});

windowsTest('win_guardian_ipc_AUTO-02 ACK completes transfer pin and EH keeps original Job handle', async () => {
    await recordCase(cases, {
        id: 'win_guardian_ipc_AUTO-02',
        expected: 'transfer pin false before ACK, true after ACK; original Job handle stays open until cleanup',
        method: 'real register/ack/status with managed process and job handle observation',
        source: source(),
        async run() {
            const p = provider();
            const control = openControl(freshBase('ack'));
            const job = p.createJob();
            const proc = p.launch({job, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], stdio: 'ignore'});
            const guardian = await createGuardian({provider: p, control});
            try {
                const reg = await guardian.registerJob({job, runtimeId: 'r1', generation: 1, launchRef: {seq: 1}, transferId: 't1'});
                assert.equal(reg.ok, true);
                assert.equal((await guardian.status()).jobs[0].transferPinAcked, false);
                assert.equal((await guardian.ackTransfer('t1')).ok, true);
                assert.equal((await guardian.status()).jobs[0].transferPinAcked, true);
                assert.equal(job.isOpen(), true);
                const cleanup = proc.cleanup({timeoutMs: 3000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(job.isOpen(), true);
                return {pinBefore: false, pinAfter: true, originalHandleOpen: true, cleanupCleaned: cleanup.cleaned};
            } finally {
                await guardian.shutdown().catch(() => guardian.destroy().catch(() => {}));
                job.release();
            }
        },
    });
});

windowsTest('win_guardian_ipc_AUTO-03 guardian crash after ACK is handled by surviving EH handle', async () => {
    await recordCase(cases, {
        id: 'win_guardian_ipc_AUTO-03',
        expected: 'after guardian exact termination the original EH Job handle cleans the runtime',
        method: 'real guardian termination then EH cleanup',
        source: source(),
        async run() {
            const p = provider();
            const control = openControl(freshBase('gcrash'));
            const job = p.createJob();
            const proc = p.launch({job, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], stdio: 'ignore'});
            const guardian = await createGuardian({provider: p, control});
            try {
                await guardian.registerJob({job, runtimeId: 'r2', generation: 1, launchRef: {seq: 1}, transferId: 't2'});
                await guardian.ackTransfer('t2');
                const killed = p.terminateExactProcess(guardian.describe().helperIdentity, {timeoutMs: 3000});
                assert.equal(killed.ok, true);
                assert.equal(await waitGone(p, guardian.helperPid), true);
                assert.equal(job.isOpen(), true);
                const cleanup = proc.cleanup({timeoutMs: 3000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(cleanup.activeProcesses, 0);
                return {guardianKilled: killed.reason, survivingHandleCleaned: true};
            } finally {
                job.release();
            }
        },
    });
});

windowsTest('win_guardian_ipc_AUTO-04 bInheritHandles=TRUE grandchild does not inherit Job or lease handles', async () => {
    await recordCase(cases, {
        id: 'win_guardian_ipc_AUTO-04',
        expected: 'raw inheritHandles child does not retain lease or expose inheritable job handle',
        method: 'raw CreateProcessW with inherit handles from inside managed job and lease reacquisition',
        source: source(),
        async run() {
            const p = provider();
            const lp = lockProvider();
            const base = freshBase('inh');
            const slotPath = path.join(base, '00.lease');
            writeFileSync(slotPath, '');
            const identity = lp.getFileIdentity(slotPath);
            const lease = lp.acquireLeaseSlot(slotPath, identity);
            const job = p.createJob();
            const outPath = path.join(base, 'gc.json');
            const grandCommand = `${quoteWindowsArg(process.execPath)} ${quoteWindowsArg('-e')} ${quoteWindowsArg('setTimeout(() => {}, 60000)')}`;
            const script = `
const fs = require('node:fs');
const koffi = require('koffi');
const SI = koffi.struct('T_AINH_SI', { cb: 'uint32', lpReserved: 'str16', lpDesktop: 'str16', lpTitle: 'str16', dwX: 'uint32', dwY: 'uint32', dwXSize: 'uint32', dwYSize: 'uint32', dwXCountChars: 'uint32', dwYCountChars: 'uint32', dwFillAttribute: 'uint32', dwFlags: 'uint32', wShowWindow: 'uint16', cbReserved2: 'uint16', lpReserved2: 'void *', hStdInput: 'void *', hStdOutput: 'void *', hStdError: 'void *' });
const PI = koffi.struct('T_AINH_PI', { hProcess: 'void *', hThread: 'void *', dwProcessId: 'uint32', dwThreadId: 'uint32' });
const k32 = koffi.load('kernel32.dll');
const CP = k32.func('bool CreateProcessW(str16, _Inout_ str16, void *, void *, bool, uint32, void *, str16, _Inout_ T_AINH_SI *, _Out_ T_AINH_PI *)');
const CloseHandle = k32.func('bool CloseHandle(void *)');
const si = { cb: koffi.sizeof(SI), lpReserved: null, lpDesktop: null, lpTitle: null, dwX: 0, dwY: 0, dwXSize: 0, dwYSize: 0, dwXCountChars: 0, dwYCountChars: 0, dwFillAttribute: 0, dwFlags: 0, wShowWindow: 0, cbReserved2: 0, lpReserved2: null, hStdInput: 0n, hStdOutput: 0n, hStdError: 0n };
const pi = {};
const created = CP(${JSON.stringify(process.execPath)}, [${JSON.stringify(grandCommand)}], null, null, true, 0x8, null, null, si, pi);
fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({created, pid: created ? Number(pi.dwProcessId) : null}));
if (created) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
process.exit(0);
`;
            try {
                const owner = p.launch({job, file: process.execPath, args: ['-e', script], stdio: 'pipe', cwd: process.cwd()});
                owner.waitForExit(5000);
                owner.releasePipes();
                const info = JSON.parse(readFileSync(outPath, 'utf8'));
                assert.equal(info.created, true);
                assert.ok(p.getProcessIdentity(info.pid));
                assert.equal(p.isJobHandleInheritable(job), false);
                assert.equal(lease.inheritable, false);
                lease.release();
                const reacquired = lp.acquireLeaseSlot(slotPath, identity);
                reacquired.release();
                owner.cleanup({timeoutMs: 3000});
                assert.equal(await waitGone(p, info.pid), true);
                return {grandchildPid: info.pid, jobInheritable: false, leaseInheritable: false, leaseReacquired: true};
            } finally {
                try {
                    lease.release();
                } catch {}
                job.release();
            }
        },
    });
});

windowsTest('win_guardian_ipc_AUTO-05 recovery EH reads status/receipt/ACK and cannot launch or adopt', async () => {
    await recordCase(cases, {
        id: 'win_guardian_ipc_AUTO-05',
        expected: 'draining guardian authenticates new EH without old nonce; receipt/ACK readable; owner commands rejected',
        method: 'real old EH process termination, guardian drain receipt, recovery handshake and command rejection',
        source: source(),
        async run() {
            const p = provider();
            const base = freshBase('recovery');
            const ehCode = `
import {openProviderControl} from ${JSON.stringify(MODULE_URLS.providerControl)};
import {getWinProcessProvider} from ${JSON.stringify(MODULE_URLS.winProcess)};
import {createGuardian} from ${JSON.stringify(MODULE_URLS.guardian)};
const cr = openProviderControl({globalStorageDir: process.env.G_ROOT, hostAuthority: 'host-guardian', installBinding: 'install-guardian', canonicalGuard: {status: 'fresh'}});
if (!cr.ok) throw new Error(JSON.stringify(cr.error));
const p = getWinProcessProvider().provider;
const job = p.createJob();
const proc = p.launch({job, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], stdio: 'ignore'});
const g = await createGuardian({provider: p, control: cr.control});
await g.registerJob({job, runtimeId: 'rr', generation: 1, launchRef: {seq: 1}, transferId: 'tr'});
await g.ackTransfer('tr');
console.log(JSON.stringify({ready: true, guardianInstanceId: g.guardianInstanceId, helperPid: g.helperPid, helperIdentity: g.describe().helperIdentity, rootId: cr.control.rootId, childPid: proc.pid}));
setTimeout(() => {}, 60000);
`;
            const eh = spawn(process.execPath, ['--input-type=module', '-e', ehCode], {
                env: {...process.env, G_ROOT: base},
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
            let out = '';
            let err = '';
            eh.stderr.on('data', (c) => {
                err += c.toString();
            });
            const info = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`EH timeout ${err.slice(0, 200)}`)), 10000);
                eh.stdout.on('data', (c) => {
                    out += c.toString();
                    const line = out.split(/\r?\n/).find((l) => l.startsWith('{'));
                    if (line) {
                        clearTimeout(timer);
                        resolve(JSON.parse(line));
                    }
                });
                eh.on('exit', (code) => {
                    if (!out.includes('{')) reject(new Error(`EH exit ${code} ${err.slice(0, 200)}`));
                });
            });
            try {
                eh.kill('SIGKILL');
                await new Promise((resolve) => eh.once('exit', resolve));
                const control = openControl(base);
                const recovery = await connectRecoveryGuardian({
                    guardianInstanceId: info.guardianInstanceId,
                    hostAuthority: 'host-guardian',
                    installBinding: 'install-guardian',
                    providerControlRootId: info.rootId,
                    provider: p,
                });
                try {
                    let status = null;
                    const deadline = Date.now() + 5000;
                    while (Date.now() < deadline) {
                        status = await recovery.status();
                        if (status.receipts.length > 0) break;
                        await new Promise((r) => setTimeout(r, 50));
                    }
                    assert.equal(status.ownerAlive, false);
                    assert.equal(status.mode, 'draining');
                    const receipt = (await recovery.getReceipt('rr')).receipt;
                    assert.equal(receipt.predicateId, 'ActiveProcessesZero');
                    assert.deepEqual(control.readReceipt(info.guardianInstanceId, 'rr'), receipt);
                    const ack = {schemaVersion: 1, receiptId: receipt.receiptId, acceptedByEhInstanceId: 'rec-1'};
                    control.writeAck(receipt.receiptId, ack);
                    assert.deepEqual(control.readAck(receipt.receiptId), ack);
                    for (const type of ['register_job', 'adopt', 'resume']) {
                        const response = await recovery.request({type, transferId: 'x', sourceHandle: '0', runtimeId: 'new', generation: 1, launchRef: {seq: 2}});
                        assert.equal(response.ok, false);
                        assert.equal(response.error, 'RECOVERY_ONLY');
                    }
                    assert.equal(await waitGone(p, info.childPid), true);
                    return {ownerAlive: false, mode: 'draining', receipt: receipt.predicateId, ackRead: true, denied: ['register_job', 'adopt', 'resume']};
                } finally {
                    recovery.close();
                    try {
                        p.terminateExactProcess(info.helperIdentity, {timeoutMs: 2000});
                    } catch {}
                }
            } finally {
                if (eh.exitCode === null && eh.signalCode === null) eh.kill('SIGKILL');
            }
        },
    });
});

windowsTest('win_guardian_ipc_AUTO-06 renderer gets no pipe/duplicate authority and privilege is described honestly', async () => {
    await recordCase(cases, {
        id: 'win_guardian_ipc_AUTO-06',
        expected: 'guardian/recovery object surfaces hide pipe and duplicate authority; provider privilege description is honest',
        method: 'API surface inspection and describe() contract review',
        source: source(),
        async run() {
            const p = provider();
            const control = openControl(freshBase('surface'));
            const guardian = await createGuardian({provider: p, control});
            try {
                const desc = guardian.describe();
                assert.equal(desc.pipeExposed, false);
                assert.match(desc.duplicatePrivilege, /not a sandbox/i);
                const keys = Object.keys(guardian);
                assert.equal(keys.some((key) => /pipe|handle|duplicate/i.test(key)), false);
                assert.equal(JSON.stringify(guardian).includes('pipe'), false);
                assert.deepEqual(Object.getOwnPropertyNames(RecoveryGuardian.prototype).sort(), [
                    'close',
                    'constructor',
                    'describe',
                    'getReceipt',
                    'request',
                    'status',
                ]);
                const providerKeys = Object.keys(p);
                assert.equal(providerKeys.some((key) => /namedpipe|pipename|duplicate/i.test(key)), false);
                return {guardianKeys: keys, guardianProto: Object.getOwnPropertyNames(Guardian.prototype), pipeExposed: false, duplicatePrivilege: desc.duplicatePrivilege};
            } finally {
                await guardian.shutdown().catch(() => guardian.destroy().catch(() => {}));
            }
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
