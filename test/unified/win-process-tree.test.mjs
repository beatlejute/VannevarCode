import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {getWinProcessProvider} from '../../runtime/unified/services/win-process.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'win_process_tree_AUTO';
const PROCESS = 'runtime/unified/services/win-process.mjs';
const SELF = 'test/unified/win-process-tree.test.mjs';
const SOURCE_PATHS = [PROCESS, SELF];
const source = () => sourceOf([PROCESS, SELF]);
const HOSTNAME = path.join(process.env.SystemRoot || 'C:/Windows','System32','hostname.exe');
const isolation = createIsolatedRoot('win-process-tree-auto');
const cases = [];

function provider() {
    const loaded = getWinProcessProvider();
    assert.equal(loaded.ok, true, JSON.stringify(loaded.error));
    return loaded.provider;
}

function waitGone(p, pid, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (p.getProcessIdentity(pid) === null) return true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return p.getProcessIdentity(pid) === null;
}

windowsTest('win_process_tree_AUTO-01 assignment failure leaves no suspended orphan', async () => {
    await recordCase(cases, {
        id: 'win_process_tree_AUTO-01',
        expected: 'injected job assignment failure terminates the suspended child and cleans all handles',
        method: 'provider.launch with injected assignment failure; OS identity re-query',
        source: source(),
        run() {
            const p = provider();
            const job = p.createJob();
            try {
                let caught = null;
                try {
                    p.launch({job, file: HOSTNAME, args: [], stdio: 'ignore', assign() {
                        throw new Error('fault');
                    }});
                } catch (error) {
                    caught = error;
                }
                assert.equal(caught?.code, 'PROCESS_ASSIGN_FAILED');
                assert.equal(caught.detail.terminated, true);
                assert.equal(caught.detail.cleanupConfirmed, true);
                assert.equal(waitGone(p, caught.detail.pid), true);
                assert.equal(job.query().activeProcesses, 0);
                return {code: caught.code, pid: caught.detail.pid, cleanupConfirmed: caught.detail.cleanupConfirmed, activeProcesses: 0};
            } finally {
                job.release();
            }
        },
    });
});

windowsTest('win_process_tree_AUTO-02 root exit with live descendant is not whole-runtime dead', async () => {
    await recordCase(cases, {
        id: 'win_process_tree_AUTO-02',
        expected: 'job ActiveProcesses remains positive after root exit while a descendant is alive; cleanup terminates tree',
        method: 'real root process spawning a long-lived Node descendant; job account query',
        source: source(),
        async run() {
            const p = provider();
            const job = p.createJob();
            const outPath = path.join(isolation.root, 'auto-02.json');
            const script = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
child.unref();
fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ childPid: child.pid }));
process.exit(0);
`;
            try {
                const proc = p.launch({job, file: process.execPath, args: ['-e', script], stdio: 'ignore', cwd: process.cwd()});
                const wait = proc.waitForExit(5000);
                assert.equal(wait.exited, true);
                let info = null;
                for (let i = 0; i < 100; i++) {
                    try {
                        info = JSON.parse(readFileSync(outPath, 'utf8'));
                        if (info.childPid) break;
                    } catch {}
                    await new Promise((r) => setTimeout(r, 20));
                }
                assert.ok(info?.childPid);
                assert.ok(job.query().activeProcesses > 0);
                assert.equal(proc.wholeRuntimeDead(), false);
                const cleanup = proc.cleanup({timeoutMs: 3000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(cleanup.activeProcesses, 0);
                assert.equal(waitGone(p, info.childPid), true);
                return {rootExitCode: wait.exitCode, descendantPid: info.childPid, activeAfterRootExit: true, cleanupCleaned: cleanup.cleaned};
            } finally {
                job.release();
            }
        },
    });
});

windowsTest('win_process_tree_AUTO-03 PID reuse never kills replacement', async () => {
    await recordCase(cases, {
        id: 'win_process_tree_AUTO-03',
        expected: 'terminateExactProcess rejects a same-PID mismatched creation identity and preserves replacement',
        method: 'real replacement process with mismatched and exact identities',
        source: source(),
        run() {
            const p = provider();
            const job = p.createJob();
            try {
                const replacement = p.launch({job, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], stdio: 'ignore'});
                const actual = replacement.identity;
                const fake = {pid: actual.pid, creationTime: actual.creationTime.slice(0, -1) + (actual.creationTime.endsWith('0') ? '1' : '0')};
                const refused = p.terminateExactProcess(fake);
                assert.equal(refused.ok, false);
                assert.equal(refused.reason, 'IDENTITY_MISMATCH');
                assert.equal(replacement.rootExited(), false);
                assert.deepEqual(p.getProcessIdentity(actual.pid), actual);
                const terminated = p.terminateExactProcess(actual);
                assert.equal(terminated.ok, true);
                replacement.waitForExit(3000);
                replacement.cleanup({timeoutMs: 2000});
                return {pid: actual.pid, refused: refused.reason, stillAlive: true, terminated: terminated.reason};
            } finally {
                job.release();
            }
        },
    });
});

windowsTest('win_process_tree_AUTO-04 breakaway is refused and job tree accounting stays authoritative', async () => {
    await recordCase(cases, {
        id: 'win_process_tree_AUTO-04',
        expected: 'limit flags disable breakaway; child CREATE_BREAKAWAY_FROM_JOB is refused; activeProcesses is authoritative',
        method: 'job limit query and child breakaway CreateProcessW attempt',
        source: source(),
        async run() {
            const p = provider();
            const job = p.createJob();
            const outPath = path.join(isolation.root, 'auto-04.json');
            const script = `
const fs = require('node:fs');
const koffi = require('koffi');
const SI = koffi.struct('T_BA_SI2', { cb: 'uint32', lpReserved: 'str16', lpDesktop: 'str16', lpTitle: 'str16', dwX: 'uint32', dwY: 'uint32', dwXSize: 'uint32', dwYSize: 'uint32', dwXCountChars: 'uint32', dwYCountChars: 'uint32', dwFillAttribute: 'uint32', dwFlags: 'uint32', wShowWindow: 'uint16', cbReserved2: 'uint16', lpReserved2: 'void *', hStdInput: 'void *', hStdOutput: 'void *', hStdError: 'void *' });
const PI = koffi.struct('T_BA_PI2', { hProcess: 'void *', hThread: 'void *', dwProcessId: 'uint32', dwThreadId: 'uint32' });
const k32 = koffi.load('kernel32.dll');
const CreateProcessW = k32.func('bool CreateProcessW(str16, _Inout_ str16, void *, void *, bool, uint32, void *, str16, _Inout_ T_BA_SI2 *, _Out_ T_BA_PI2 *)');
const GetLastError = k32.func('uint32 GetLastError()');
const TerminateProcess = k32.func('bool TerminateProcess(void *, uint32)');
const CloseHandle = k32.func('bool CloseHandle(void *)');
const si = { cb: koffi.sizeof(SI), lpReserved: null, lpDesktop: null, lpTitle: null, dwX: 0, dwY: 0, dwXSize: 0, dwYSize: 0, dwXCountChars: 0, dwYCountChars: 0, dwFillAttribute: 0, dwFlags: 0, wShowWindow: 0, cbReserved2: 0, lpReserved2: null, hStdInput: 0n, hStdOutput: 0n, hStdError: 0n };
const pi = {};
const created = CreateProcessW('C:\\\\Windows\\\\System32\\\\hostname.exe', ['hostname.exe'], null, null, false, 0x01000000, null, null, si, pi);
const result = { breakawayCreated: created === true, win32Error: created ? 0 : GetLastError() };
if (created) { TerminateProcess(pi.hProcess, 1); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(result));
process.exit(0);
`;
            try {
                const limits = job.queryLimits();
                assert.equal(limits.killOnJobClose, true);
                assert.equal(limits.breakawayAllowed, false);
                const proc = p.launch({job, file: process.execPath, args: ['-e', script], stdio: 'ignore', cwd: process.cwd()});
                const wait = proc.waitForExit(5000);
                assert.equal(wait.exited, true);
                const result = JSON.parse(readFileSync(outPath, 'utf8'));
                assert.equal(result.breakawayCreated, false);
                assert.equal(result.win32Error, 5);
                const cleanup = proc.cleanup({timeoutMs: 2000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(job.query().activeProcesses, 0);
                return {limitFlags: limits.limitFlags, breakawayAllowed: false, breakawayWin32Error: result.win32Error, cleanupCleaned: true};
            } finally {
                job.release();
            }
        },
    });
});

windowsTest('win_process_tree_AUTO-05 1000 bounded spawn/close cycles explain resource trend', async () => {
    await recordCase(cases, {
        id: 'win_process_tree_AUTO-05',
        expected: '1000 cycles all complete, job activeProcesses returns to zero, RSS delta is bounded and recorded',
        method: 'real suspended CreateProcessW/Job/exit/close cycles with RSS and job accounting',
        source: source(),
        run() {
            const p = provider();
            const job = p.createJob();
            const before = process.memoryUsage().rss;
            const started = Date.now();
            try {
                for (let i = 0; i < 1000; i++) {
                    const proc = p.launch({job, file: HOSTNAME, args: [], stdio: 'ignore'});
                    const wait = proc.waitForExit(15000);
                    assert.equal(wait.exited, true, `Process did not exit in cycle ${i}`);
                    assert.equal(wait.exitCode, 0);
                    const cleanup = proc.cleanup({timeoutMs: 2000});
                    assert.equal(cleanup.cleaned, true);
                }
                const accounting = job.query();
                assert.equal(accounting.activeProcesses, 0);
                const after = process.memoryUsage().rss;
                assert.ok(after - before < 100 * 1024 * 1024, 'RSS growth should be bounded');
                return {cycles: 1000, elapsedMs: Date.now() - started, rssDeltaBytes: after - before, activeProcesses: 0, totalProcesses: accounting.totalProcesses};
            } finally {
                job.release();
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
        conclusion: cases.length === 5 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
