import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {
    Guardian,
    GuardianError,
    RecoveryGuardian,
    connectRecoveryGuardian,
    createGuardian,
} from '../../../runtime/unified/services/guardian.mjs';
import {openProviderControl} from '../../../runtime/unified/services/provider-control.mjs';
import {getWinLocksProvider} from '../../../runtime/unified/services/win-locks.mjs';
import {getWinProcessProvider, quoteWindowsArg} from '../../../runtime/unified/services/win-process.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'win_guardian_ipc';
const IDS = [
    'win_guardian_ipc-01',
    'win_guardian_ipc-02',
    'win_guardian_ipc-03',
    'win_guardian_ipc-04',
    'win_guardian_ipc-05',
    'win_guardian_ipc-06',
];
const GUARDIAN = 'runtime/unified/services/guardian.mjs';
const HELPER = 'runtime/unified/services/guardian-helper.mjs';
const PROCESS = 'runtime/unified/services/win-process.mjs';
const PC = 'runtime/unified/services/provider-control.mjs';
const LOCK = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/acceptance/win-guardian-ipc.mjs';
const SOURCE_PATHS = [GUARDIAN, HELPER, PROCESS, PC, LOCK, SELF];
const sourceFor = (caseId) => ({...sourceOf([GUARDIAN, HELPER, PROCESS, PC, LOCK]), caseId});
const isolation = createIsolatedRoot('win-guardian-ipc');
let seq = 0;
const MODULE_URLS = {
    providerControl: pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/services/provider-control.mjs')).href,
    winProcess: pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/services/win-process.mjs')).href,
    guardian: pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/services/guardian.mjs')).href,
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

function waitFileJson(filePath, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            return JSON.parse(readFileSync(filePath, 'utf8'));
        } catch {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    throw new Error(`file not ready: ${filePath}`);
}

const caseSpecs = [
    {
        id: 'win_guardian_ipc-01',
        expected: 'before-create/handshake crash windows abort by exact helper identity, never by wildcard PID kill',
        method: 'bootstrap fault injection at every phase and exact process identity cleanup observation',
        source: sourceFor('win_guardian_ipc-01'),
        async run() {
            const p = provider();
            const observed = {};
            // Failure before any helper creation: invalid provider rejected without spawning.
            let preCreate = null;
            try {
                await createGuardian({provider: {}, control: openControl(freshBase('pre'))});
            } catch (error) {
                preCreate = error;
            }
            assert.ok(preCreate instanceof GuardianError);
            assert.equal(preCreate.code, 'INVALID_ARGUMENT');
            observed.beforeCreate = preCreate.code;
            for (const phase of ['afterSpawnBeforeIdentity', 'afterIdentity', 'afterConnect', 'afterHandshake']) {
                const control = openControl(freshBase(`fault-${phase}`));
                let recorded = null;
                let caught = null;
                try {
                    await createGuardian({
                        provider: p,
                        control,
                        fault(phaseName, info) {
                            if (phaseName !== phase) return null;
                            recorded = {...info, phaseName};
                            return 'throw';
                        },
                    });
                } catch (error) {
                    caught = error;
                }
                assert.ok(caught instanceof GuardianError, `${phase}: expected GuardianError`);
                assert.equal(caught.code, 'BOOTSTRAP_ABORTED', `${phase}: ${caught.message}`);
                assert.equal(caught.detail.cleanup.terminatedExactIdentity, true);
                assert.ok(recorded?.pid);
                assert.equal(await waitGone(p, recorded.pid, 3000), true, `${phase}: helper must be gone`);
                observed[phase] = {code: caught.code, pid: recorded.pid, exactIdentityCleanup: true};
            }
            return observed;
        },
    },
    {
        id: 'win_guardian_ipc-02',
        expected: 'ACK completes the transfer pin while EH keeps the original Job handle until verified cleanup',
        method: 'real guardian receiver-pull registration, ACK status change, original job handle and cleanup observation',
        source: sourceFor('win_guardian_ipc-02'),
        async run() {
            const p = provider();
            const control = openControl(freshBase('ack'));
            const job = p.createJob();
            const proc = p.launch({job, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], stdio: 'ignore'});
            const guardian = await createGuardian({provider: p, control});
            try {
                const transferId = 'transfer-1';
                const reg = await guardian.registerJob({
                    job,
                    runtimeId: 'runtime-ack-1',
                    generation: 1,
                    launchRef: {seq: 1},
                    transferId,
                });
                assert.equal(reg.ok, true);
                assert.equal(reg.mode, 'receiver_pull_duplicate');
                const before = await guardian.status();
                assert.equal(before.jobs[0].transferPinAcked, false);
                const ack = await guardian.ackTransfer(transferId);
                assert.equal(ack.ok, true);
                const after = await guardian.status();
                assert.equal(after.jobs[0].transferPinAcked, true);
                assert.equal(job.isOpen(), true, 'EH must retain original Job handle');
                assert.equal(proc.wholeRuntimeDead(), false);
                const cleanup = proc.cleanup({timeoutMs: 3000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(cleanup.activeProcesses, 0);
                assert.equal(job.isOpen(), true, 'original handle retained until verified cleanup');
                return {
                    transferAccepted: true,
                    pinBeforeAck: before.jobs[0].transferPinAcked,
                    pinAfterAck: after.jobs[0].transferPinAcked,
                    ehRetainsOriginalJobHandle: true,
                    cleanupCleaned: cleanup.cleaned,
                };
            } finally {
                await guardian.shutdown().catch(() => guardian.destroy().catch(() => {}));
                job.release();
            }
        },
    },
    {
        id: 'win_guardian_ipc-03',
        expected: 'guardian crash after ACK before cleanup is closed through the surviving original EH Job handle',
        method: 'real guardian termination with surviving EH job handle cleanup verification',
        source: sourceFor('win_guardian_ipc-03'),
        async run() {
            const p = provider();
            const control = openControl(freshBase('crash-guardian'));
            const job = p.createJob();
            const proc = p.launch({job, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], stdio: 'ignore'});
            const guardian = await createGuardian({provider: p, control});
            try {
                const reg = await guardian.registerJob({job, runtimeId: 'runtime-crash-1', generation: 1, launchRef: {seq: 1}, transferId: 'tr'});
                assert.equal(reg.ok, true);
                await guardian.ackTransfer('tr');
                const killed = p.terminateExactProcess(guardian.describe().helperIdentity, {timeoutMs: 3000});
                assert.equal(killed.ok, true);
                assert.equal(await waitGone(p, guardian.helperPid, 3000), true);
                assert.equal(job.isOpen(), true);
                const cleanup = proc.cleanup({timeoutMs: 3000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(cleanup.activeProcesses, 0);
                assert.equal(proc.wholeRuntimeDead(), true);
                return {guardianExactKill: killed.reason, survivingOriginalHandleCleaned: true, activeProcesses: cleanup.activeProcesses};
            } finally {
                job.release();
            }
        },
    },
    {
        id: 'win_guardian_ipc-04',
        expected: 'a grandchild spawned with bInheritHandles=TRUE does not inherit Job/lease handles',
        method: 'real raw CreateProcessW(bInheritHandles=TRUE) from inside a managed job, lease reacquisition while grandchild alive',
        source: sourceFor('win_guardian_ipc-04'),
        async run() {
            const p = provider();
            const lp = lockProvider();
            const base = freshBase('inherit');
            const slotPath = path.join(base, '00.lease');
            writeFileSync(slotPath, '');
            const leaseIdentity = lp.getFileIdentity(slotPath);
            const lease = lp.acquireLeaseSlot(slotPath, leaseIdentity);
            const job = p.createJob();
            const outPath = path.join(base, 'grandchild.json');
            const grandCommand = `${quoteWindowsArg(process.execPath)} ${quoteWindowsArg('-e')} ${quoteWindowsArg('setTimeout(() => {}, 60000)')}`;
            const script = `
const fs = require('node:fs');
const koffi = require('koffi');
const SI = koffi.struct('T_INH_SI', { cb: 'uint32', lpReserved: 'str16', lpDesktop: 'str16', lpTitle: 'str16', dwX: 'uint32', dwY: 'uint32', dwXSize: 'uint32', dwYSize: 'uint32', dwXCountChars: 'uint32', dwYCountChars: 'uint32', dwFillAttribute: 'uint32', dwFlags: 'uint32', wShowWindow: 'uint16', cbReserved2: 'uint16', lpReserved2: 'void *', hStdInput: 'void *', hStdOutput: 'void *', hStdError: 'void *' });
const PI = koffi.struct('T_INH_PI', { hProcess: 'void *', hThread: 'void *', dwProcessId: 'uint32', dwThreadId: 'uint32' });
const k32 = koffi.load('kernel32.dll');
const CreateProcessW = k32.func('bool CreateProcessW(str16, _Inout_ str16, void *, void *, bool, uint32, void *, str16, _Inout_ T_INH_SI *, _Out_ T_INH_PI *)');
const CloseHandle = k32.func('bool CloseHandle(void *)');
const si = { cb: koffi.sizeof(SI), lpReserved: null, lpDesktop: null, lpTitle: null, dwX: 0, dwY: 0, dwXSize: 0, dwYSize: 0, dwXCountChars: 0, dwYCountChars: 0, dwFillAttribute: 0, dwFlags: 0, wShowWindow: 0, cbReserved2: 0, lpReserved2: null, hStdInput: 0n, hStdOutput: 0n, hStdError: 0n };
const pi = {};
const created = CreateProcessW(${JSON.stringify(process.execPath)}, [${JSON.stringify(grandCommand)}], null, null, true, 0x8, null, null, si, pi);
const result = { created: created === true, grandchildPid: created ? Number(pi.dwProcessId) : null };
if (created) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(result));
process.exit(0);
`;
            try {
                const owner = p.launch({job, file: process.execPath, args: ['-e', script], stdio: 'pipe', cwd: process.cwd()});
                const wait = owner.waitForExit(5000);
                assert.equal(wait.exited, true);
                owner.releasePipes();
                const info = waitFileJson(outPath, 3000);
                assert.equal(info.created, true);
                assert.ok(info.grandchildPid > 0);
                assert.ok(p.getProcessIdentity(info.grandchildPid));
                assert.equal(p.isJobHandleInheritable(job), false);
                assert.equal(lease.inheritable, false);
                assert.equal(lease.release(), true);
                // If the grandchild had inherited the lease handle, share=0 would keep it busy.
                const reacquired = lp.acquireLeaseSlot(slotPath, leaseIdentity);
                assert.equal(reacquired.isHeld(), true);
                reacquired.release();
                owner.cleanup({timeoutMs: 3000});
                p.terminateExactProcess({pid: info.grandchildPid, creationTime: p.getProcessIdentity(info.grandchildPid)?.creationTime || '0'.repeat(16)}, {timeoutMs: 2000});
                assert.equal(await waitGone(p, info.grandchildPid, 3000), true);
                return {
                    grandchildPid: info.grandchildPid,
                    spawnInheritHandlesTrue: true,
                    jobHandleInheritable: false,
                    leaseHandleInheritable: false,
                    leaseReacquiredWhileGrandchildAlive: true,
                };
            } finally {
                try {
                    lease.release();
                } catch {}
                job.release();
            }
        },
    },
    {
        id: 'win_guardian_ipc-05',
        expected: 'recovery EH authenticates without the old nonce, reads status/receipt/ACK and cannot launch or adopt',
        method: 'real EH child death, draining guardian survives and writes receipt; new EH recovery handshake and command boundary',
        source: sourceFor('win_guardian_ipc-05'),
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
const reg = await g.registerJob({job, runtimeId: 'runtime-recover', generation: 1, launchRef: {seq: 1}, transferId: 'tr-recover'});
await g.ackTransfer('tr-recover');
console.log(JSON.stringify({ready: true, guardianInstanceId: g.guardianInstanceId, helperPid: g.helperPid, helperIdentity: g.describe().helperIdentity, rootId: cr.control.rootId, childPid: proc.pid, reg}));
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
                const timer = setTimeout(() => reject(new Error(`EH startup timeout: ${err.slice(0, 300)}`)), 10000);
                eh.stdout.on('data', (c) => {
                    out += c.toString();
                    const line = out.split(/\r?\n/).find((l) => l.startsWith('{'));
                    if (line) {
                        clearTimeout(timer);
                        try {
                            resolve(JSON.parse(line));
                        } catch (error) {
                            reject(error);
                        }
                    }
                });
                eh.on('exit', (code) => {
                    if (!out.includes('{')) reject(new Error(`EH exited ${code}: ${err.slice(0, 300)}`));
                });
            });
            try {
                eh.kill('SIGKILL');
                await new Promise((resolve) => eh.once('exit', resolve));
                const control = openControl(base);
                // Wait until guardian observes owner death and publishes the receipt.
                let status = null;
                const deadline = Date.now() + 5000;
                const recovery = await connectRecoveryGuardian({
                    guardianInstanceId: info.guardianInstanceId,
                    hostAuthority: 'host-guardian',
                    installBinding: 'install-guardian',
                    providerControlRootId: info.rootId,
                    provider: p,
                });
                try {
                    while (Date.now() < deadline) {
                        status = await recovery.status();
                        if (status.receipts.length > 0) break;
                        await new Promise((r) => setTimeout(r, 50));
                    }
                    assert.equal(status.ownerAlive, false);
                    assert.equal(status.mode, 'draining');
                    assert.equal(status.receipts.length, 1);
                    const receipt = (await recovery.getReceipt('runtime-recover')).receipt;
                    assert.ok(receipt);
                    assert.equal(receipt.runtimeId, 'runtime-recover');
                    assert.equal(receipt.predicateId, 'ActiveProcessesZero');
                    assert.equal(receipt.activeProcesses, 0);
                    const persisted = control.readReceipt(info.guardianInstanceId, 'runtime-recover');
                    assert.deepEqual(persisted, receipt);
                    const ack = {
                        schemaVersion: 1,
                        receiptId: receipt.receiptId,
                        acceptedByEhInstanceId: 'recovery-eh-1',
                        canonicalEventRef: {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 9},
                    };
                    control.writeAck(receipt.receiptId, ack);
                    assert.deepEqual(control.readAck(receipt.receiptId), ack);
                    const denied = [];
                    for (const type of ['register_job', 'adopt', 'resume']) {
                        const response = await recovery.request({
                            type,
                            transferId: 'denied',
                            sourceHandle: '0',
                            runtimeId: 'runtime-new',
                            generation: 1,
                            launchRef: {seq: 2},
                        });
                        assert.equal(response.ok, false);
                        assert.equal(response.error, 'RECOVERY_ONLY');
                        denied.push(type);
                    }
                    assert.equal(await waitGone(p, info.childPid, 2000), true);
                    return {
                        ownerAlive: status.ownerAlive,
                        mode: status.mode,
                        receiptPredicate: receipt.predicateId,
                        receiptPersisted: true,
                        ackReadable: true,
                        deniedCommands: denied,
                        helperPid: info.helperPid,
                        helperIdentity: info.helperIdentity,
                    };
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
    },
    {
        id: 'win_guardian_ipc-06',
        expected: 'renderer does not receive pipe or duplicate authority; PROCESS_DUP_HANDLE is described honestly',
        method: 'exported API/object surface inspection and describe() contract review',
        source: sourceFor('win_guardian_ipc-06'),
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
                const proto = Object.getOwnPropertyNames(Guardian.prototype);
                assert.equal(proto.some((name) => /pipe|handle|duplicate/i.test(name)), false);
                const json = JSON.stringify(guardian);
                assert.equal(json.includes('pipe'), false);
                assert.equal(json.includes('\\\\\\\\.\\\\pipe'), false);
                // Recovery object surface exposes only safe commands and no pipe/handle.
                const recProto = Object.getOwnPropertyNames(RecoveryGuardian.prototype).sort();
                assert.deepEqual(recProto, ['close', 'constructor', 'describe', 'getReceipt', 'request', 'status']);
                const providerKeys = Object.keys(p);
                assert.equal(providerKeys.some((key) => /namedpipe|pipename|duplicate/i.test(key)), false);
                assert.ok(providerKeys.includes('exportJobHandleForTrustedTransfer'));
                const providerDesc = p.describe();
                assert.equal(providerDesc.nativeAbi, 'node-api');
                return {
                    guardianVisibleKeys: keys,
                    guardianDescribe: desc,
                    guardianJsonHasPipe: false,
                    recoveryPrototype: recProto,
                    providerApiKeys: providerKeys,
                };
            } finally {
                await guardian.shutdown().catch(() => guardian.destroy().catch(() => {}));
            }
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`win-guardian-ipc --verify failed: ${error.message}`);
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
