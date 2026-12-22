// Trusted guardian helper process: owns duplicated Job handles outside the
// Extension Host job, authenticates owner/recovery peers, terminates owned
// Jobs when the original owner dies and publishes bounded completion receipts.

import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync, writeSync} from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);

function emergencyLog(label, error) {
    try {
        mkdirSync(receiptsDir, {recursive: true});
        writeFileSync(path.join(receiptsDir, 'guardian-error.log'), `${label}: ${error?.stack || error}\n`, 'utf8');
    } catch {}
}
process.on('uncaughtException', (error) => {
    emergencyLog('uncaughtException', error);
    process.exit(10);
});
process.on('unhandledRejection', (error) => {
    emergencyLog('unhandledRejection', error);
    process.exit(11);
});
const koffi = require('koffi');

const FILE_HEADER_UNUSED = 0;
const PROCESS_DUP_HANDLE = 0x0040;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x00100000;
const JOB_OBJECT_QUERY_TERMINATE = 0x000c;
const WAIT_OBJECT_0 = 0;
const JobObjectBasicAccountingInformation = 1;
const PROTOCOL_VERSION = 1;

const [pipeSuffix, ownerEhInstanceId, ownerPidRaw, ownerCreationTime, guardianInstanceId, hostAuthority, installBinding, providerControlRootId, receiptsDir] =
    process.argv.slice(2);
const ownerPid = Number(ownerPidRaw);

const ACCOUNTING = koffi.struct('G_JOBOBJECT_BASIC_ACCOUNTING_INFORMATION', {
    TotalUserTime: 'int64',
    TotalKernelTime: 'int64',
    ThisPeriodTotalUserTime: 'int64',
    ThisPeriodTotalKernelTime: 'int64',
    TotalPageFaultCount: 'uint32',
    TotalProcesses: 'uint32',
    ActiveProcesses: 'uint32',
    TotalTerminatedProcesses: 'uint32',
});
const FILETIME = koffi.struct('G_FILETIME', {dwLowDateTime: 'uint32', dwHighDateTime: 'uint32'});
const k32 = koffi.load('kernel32.dll');
const api = {
    OpenProcess: k32.func('void *OpenProcess(uint32, bool, uint32)'),
    GetProcessTimes: k32.func(
        'bool GetProcessTimes(void *, _Out_ G_FILETIME *, _Out_ G_FILETIME *, _Out_ G_FILETIME *, _Out_ G_FILETIME *)',
    ),
    DuplicateHandle: k32.func(
        'bool DuplicateHandle(void *, void *, void *, _Out_ void **, uint32, bool, uint32)',
    ),
    GetCurrentProcess: k32.func('void *GetCurrentProcess()'),
    CloseHandle: k32.func('bool CloseHandle(void *)'),
    TerminateJobObject: k32.func('bool TerminateJobObject(void *, uint32)'),
    QueryInformationJobObject: k32.func(
        'bool QueryInformationJobObject(void *, int, _Out_ void *, uint32, _Out_ uint32 *)',
    ),
    WaitForSingleObject: k32.func('uint32 WaitForSingleObject(void *, uint32)'),
    GetLastError: k32.func('uint32 GetLastError()'),
};

function lastError() {
    try {
        return api.GetLastError();
    } catch {
        return 0;
    }
}

function ftHex(ft) {
    const low = BigInt(ft.dwLowDateTime ?? 0);
    const high = BigInt(ft.dwHighDateTime ?? 0);
    return ((high << 32n) | low).toString(16).padStart(16, '0');
}

function processCreation(handle) {
    const c = {};
    const e = {};
    const k = {};
    const u = {};
    if (!api.GetProcessTimes(handle, c, e, k, u)) return null;
    return ftHex(c);
}

function activeProcesses(handle) {
    const buffer = Buffer.alloc(koffi.sizeof(ACCOUNTING));
    const ok = api.QueryInformationJobObject(handle, JobObjectBasicAccountingInformation, buffer, buffer.length, null);
    if (!ok) return null;
    const info = koffi.decode(buffer, 'G_JOBOBJECT_BASIC_ACCOUNTING_INFORMATION');
    return Number(info.ActiveProcesses);
}

function closeHandle(handle) {
    if (handle === undefined || handle === null || handle === 0n) return;
    try {
        api.CloseHandle(handle);
    } catch {}
}

if (!pipeSuffix || !ownerEhInstanceId || !Number.isSafeInteger(ownerPid) || !ownerCreationTime || !guardianInstanceId || !receiptsDir) {
    process.exit(2);
}

const ownerProcessHandle = api.OpenProcess(
    PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
    false,
    ownerPid,
);
if (!ownerProcessHandle || ownerProcessHandle === 0xffffffffffffffffn) {
    process.exit(3);
}
const observedOwnerCreation = processCreation(ownerProcessHandle);
if (observedOwnerCreation !== ownerCreationTime.toLowerCase()) {
    closeHandle(ownerProcessHandle);
    process.exit(4);
}

let ownerAlive = true;
let draining = false;
const jobs = new Map();
const receipts = new Map();
let shuttingDown = false;

const server = net.createServer((socket) => {
    let mode = null;
    let challenge = randomUUID();
    let buffer = '';
    socket.write(
        `${JSON.stringify({type: 'challenge', challenge, guardianInstanceId, protocolVersion: PROTOCOL_VERSION})}\n`,
    );
    const send = (message) => {
        try {
            socket.write(`${JSON.stringify(message)}\n`);
        } catch {}
    };
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (;;) {
            const idx = buffer.indexOf('\n');
            if (idx < 0) break;
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (!line.trim()) continue;
            let message;
            try {
                message = JSON.parse(line);
            } catch {
                send({type: 'error', ok: false, error: 'INVALID_JSON'});
                continue;
            }
            handleMessage(message, socket, send, challenge, () => mode, (nextMode) => {
                mode = nextMode;
            });
        }
    });
    socket.on('close', () => {});
});

function handleMessage(message, socket, send, challenge, getMode, setMode) {
    if (!message || typeof message !== 'object') {
        send({type: 'error', ok: false, error: 'INVALID_MESSAGE'});
        return;
    }
    if (message.type === 'handshake') {
        if (message.challenge !== challenge) {
            send({type: 'handshake_failed', error: 'CHALLENGE_MISMATCH'});
            return;
        }
        if (
            message.hostAuthority !== hostAuthority ||
            message.installBinding !== installBinding ||
            message.providerControlRootId !== providerControlRootId
        ) {
            send({type: 'handshake_failed', error: 'BINDING_MISMATCH'});
            return;
        }
        if (message.mode === 'owner') {
            setMode('owner');
            send({
                type: 'handshake_ok',
                mode: 'owner',
                guardianInstanceId,
                protocolVersion: PROTOCOL_VERSION,
                ownerAlive,
            });
            return;
        }
        if (message.mode === 'recovery') {
            if (!Number.isSafeInteger(message.pid) || message.pid <= 0 || typeof message.creationTime !== 'string') {
                send({type: 'handshake_failed', error: 'RECOVERY_IDENTITY_INVALID'});
                return;
            }
            const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, message.pid);
            if (!handle || handle === 0xffffffffffffffffn) {
                send({type: 'handshake_failed', error: 'RECOVERY_IDENTITY_UNAVAILABLE'});
                return;
            }
            const actual = processCreation(handle);
            closeHandle(handle);
            if (actual !== message.creationTime.toLowerCase()) {
                send({type: 'handshake_failed', error: 'RECOVERY_IDENTITY_MISMATCH'});
                return;
            }
            setMode('recovery');
            send({
                type: 'handshake_ok',
                mode: 'recovery',
                guardianInstanceId,
                protocolVersion: PROTOCOL_VERSION,
                ownerAlive,
            });
            return;
        }
        send({type: 'handshake_failed', error: 'MODE_INVALID'});
        return;
    }
    if (message.type === 'status') {
        send({
            type: 'status',
            ok: true,
            guardianInstanceId,
            ownerAlive,
            mode: ownerAlive ? 'owner' : 'draining',
            jobs: [...jobs.values()].map((job) => ({
                runtimeId: job.runtimeId,
                generation: job.generation,
                transferId: job.transferId,
                transferPinAcked: job.transferPinAcked,
                activeProcesses: activeProcesses(job.handle),
            })),
            receipts: [...receipts.values()],
        });
        return;
    }
    if (message.type === 'get_receipt') {
        const receipt = receipts.get(message.runtimeId) ?? null;
        send({type: 'receipt', ok: true, receipt});
        return;
    }
    if (getMode() === 'recovery' && ['register_job', 'adopt', 'resume', 'ack_transfer'].includes(message.type)) {
        send({type: 'error', ok: false, error: 'RECOVERY_ONLY'});
        return;
    }
    if (getMode() !== 'owner') {
        send({type: 'error', ok: false, error: 'OWNER_ONLY'});
        return;
    }
    if (message.type === 'register_job') {
        const transferId = message.transferId;
        if (typeof transferId !== 'string' || !transferId || typeof message.sourceHandle !== 'string') {
            send({type: 'job_registered', ok: false, error: 'INVALID_TRANSFER'});
            return;
        }
        const existing = [...jobs.values()].find((j) => j.transferId === transferId);
        if (existing) {
            if (existing.runtimeId !== message.runtimeId) {
                send({type: 'job_registered', ok: false, error: 'TRANSFER_CONFLICT'});
                return;
            }
            send({type: 'job_registered', ok: true, transferId, duplicate: true});
            return;
        }
        if (!Number.isSafeInteger(message.generation) || typeof message.runtimeId !== 'string' || !message.launchRef) {
            send({type: 'job_registered', ok: false, error: 'INVALID_BINDING'});
            return;
        }
        let sourceHandle;
        try {
            sourceHandle = BigInt(message.sourceHandle);
        } catch {
            send({type: 'job_registered', ok: false, error: 'INVALID_SOURCE_HANDLE'});
            return;
        }
        const targetOut = [0n];
        const duplicated = api.DuplicateHandle(
            ownerProcessHandle,
            sourceHandle,
            api.GetCurrentProcess(),
            targetOut,
            JOB_OBJECT_QUERY_TERMINATE,
            false,
            0,
        );
        if (!duplicated || !targetOut[0]) {
            send({type: 'job_registered', ok: false, error: 'DUPLICATE_FAILED', win32Error: lastError()});
            return;
        }
        if (activeProcesses(targetOut[0]) === null) {
            closeHandle(targetOut[0]);
            send({type: 'job_registered', ok: false, error: 'TARGET_NOT_JOB'});
            return;
        }
        jobs.set(message.runtimeId, {
            handle: targetOut[0],
            runtimeId: message.runtimeId,
            generation: message.generation,
            launchRef: message.launchRef,
            transferId,
            transferPinAcked: false,
        });
        send({type: 'job_registered', ok: true, transferId, mode: 'receiver_pull_duplicate'});
        return;
    }
    if (message.type === 'ack_transfer') {
        const job = [...jobs.values()].find((j) => j.transferId === message.transferId);
        if (!job) {
            send({type: 'ack_reply', ok: false, error: 'UNKNOWN_TRANSFER'});
            return;
        }
        job.transferPinAcked = true;
        send({type: 'ack_reply', ok: true, transferId: message.transferId});
        return;
    }
    if (message.type === 'shutdown') {
        send({type: 'shutdown_ok'});
        shuttingDown = true;
        setTimeout(() => stopHelper(), 10);
        return;
    }
    send({type: 'error', ok: false, error: 'UNKNOWN_COMMAND'});
}

function stopHelper() {
    for (const job of jobs.values()) closeHandle(job.handle);
    jobs.clear();
    closeHandle(ownerProcessHandle);
    try {
        server.close();
    } catch {}
    setTimeout(() => process.exit(0), 20);
}

function writeReceipt(receipt) {
    mkdirSync(receiptsDir, {recursive: true});
    const target = path.join(receiptsDir, `${receipt.runtimeId}.json`);
    const temp = `${target}.${randomUUID()}.tmp`;
    const bytes = Buffer.from(`${JSON.stringify(receipt)}\n`, 'utf8');
    const fd = openSync(temp, 'wx');
    try {
        let written = 0;
        while (written < bytes.length) {
            const n = writeSync(fd, bytes, written, bytes.length - written);
            if (!n) throw new Error('short write');
            written += n;
        }
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    renameSync(temp, target);
}

function drainJobs() {
    if (draining) return;
    draining = true;
    for (const job of jobs.values()) {
        try {
            api.TerminateJobObject(job.handle, 1);
        } catch {}
        const deadline = Date.now() + 3000;
        let active = activeProcesses(job.handle);
        const buffer = new Int32Array(new SharedArrayBuffer(4));
        while (active !== 0 && active !== null && Date.now() < deadline) {
            Atomics.wait(buffer, 0, 0, 20);
            active = activeProcesses(job.handle);
        }
        if (active === 0) {
            const receipt = {
                schemaVersion: 1,
                receiptId: randomUUID(),
                guardianInstanceId,
                runtimeId: job.runtimeId,
                generation: job.generation,
                launchRef: job.launchRef,
                originalOwnerEhInstanceId: ownerEhInstanceId,
                hostAuthority,
                installBinding,
                providerControlRootId,
                transferId: job.transferId,
                transferPinAcked: job.transferPinAcked,
                proofClass: 'retained_original_job_handle',
                predicateId: 'ActiveProcessesZero',
                predicateVersion: 1,
                coverage: {scope: 'managed_job_tree', nestedAccounting: true, assignmentsFenced: true},
                observedOutcome: 'clean',
                activeProcesses: 0,
                observedAt: new Date().toISOString(),
            };
            writeReceipt(receipt);
            receipts.set(receipt.runtimeId, receipt);
        }
        closeHandle(job.handle);
        jobs.delete(job.runtimeId);
    }
}

const monitor = setInterval(() => {
    if (!ownerAlive) return;
    if (api.WaitForSingleObject(ownerProcessHandle, 0) === WAIT_OBJECT_0) {
        ownerAlive = false;
        drainJobs();
    }
}, 20);
monitor.unref?.();

server.listen(`\\\\.\\pipe\\${pipeSuffix}`, () => {
    // Ready for owner/recovery clients.
});

process.on('SIGTERM', () => {
    stopHelper();
});
