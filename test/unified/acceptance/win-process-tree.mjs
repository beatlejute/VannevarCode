import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {
    WinProcessError,
    getWinProcessProvider,
    quoteWindowsArg,
} from '../../../runtime/unified/services/win-process.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'win_process_tree';
const IDS = [
    'win_process_tree-01',
    'win_process_tree-02',
    'win_process_tree-03',
    'win_process_tree-04',
    'win_process_tree-05',
];
const PROCESS = 'runtime/unified/services/win-process.mjs';
const SELF = 'test/unified/acceptance/win-process-tree.mjs';
const SOURCE_PATHS = [PROCESS, 'runtime/unified/services/win-locks.mjs', SELF];
const sourceFor = (caseId) => ({...sourceOf([PROCESS]), caseId});
const isolation = createIsolatedRoot('win-process-tree');
const PROCESS_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/services/win-process.mjs')).href;
const HOSTNAME = 'C:\\Windows\\System32\\hostname.exe';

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

const caseSpecs = [
    {
        id: 'win_process_tree-01',
        expected: 'assignment failure terminates the suspended process and leaves no orphan',
        method: 'real CreateProcessW suspended launch with injected assignment failure; OS identity re-query',
        source: sourceFor('win_process_tree-01'),
        run() {
            const p = provider();
            const job = p.createJob();
            try {
                let failure = null;
                try {
                    p.launch({
                        job,
                        file: HOSTNAME,
                        args: [],
                        stdio: 'ignore',
                        assign() {
                            const error = new Error('injected assignment fault');
                            error.win32Error = 5;
                            throw error;
                        },
                    });
                } catch (error) {
                    failure = error;
                }
                assert.ok(failure instanceof WinProcessError);
                assert.equal(failure.code, 'PROCESS_ASSIGN_FAILED');
                assert.equal(failure.detail.terminated, true);
                assert.equal(failure.detail.cleanupConfirmed, true);
                assert.ok(Number.isInteger(failure.detail.pid) && failure.detail.pid > 0);
                assert.equal(waitGone(p, failure.detail.pid, 2000), true);
                assert.equal(job.query().activeProcesses, 0);
                return {
                    code: failure.code,
                    pid: failure.detail.pid,
                    terminated: failure.detail.terminated,
                    cleanupConfirmed: failure.detail.cleanupConfirmed,
                    exitCode: failure.detail.exitCode,
                    identityGone: p.getProcessIdentity(failure.detail.pid) === null,
                    activeProcesses: job.query().activeProcesses,
                };
            } finally {
                job.release();
            }
        },
    },
    {
        id: 'win_process_tree-02',
        expected: 'root exit with a live descendant does not satisfy whole-runtime completion; job cleanup terminates the tree',
        method: 'real Node root spawning a long-lived descendant; job ActiveProcesses predicate and cleanup',
        source: sourceFor('win_process_tree-02'),
        async run() {
            const p = provider();
            const job = p.createJob();
            const outPath = path.join(isolation.root, 'case-02.json');
            const script = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
child.unref();
fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ childPid: child.pid }));
process.exit(0);
`;
            try {
                const proc = p.launch({
                    job,
                    file: process.execPath,
                    args: ['-e', script],
                    stdio: 'ignore',
                    cwd: process.cwd(),
                });
                const rootExit = proc.waitForExit(5000);
                assert.equal(rootExit.exited, true);
                const deadline = Date.now() + 3000;
                let info = null;
                while (Date.now() < deadline) {
                    try {
                        info = JSON.parse(readFileSync(outPath, 'utf8'));
                        if (info.childPid) break;
                    } catch {}
                    await new Promise((r) => setTimeout(r, 20));
                }
                assert.ok(info?.childPid, 'root recorded descendant pid');
                const accounting = job.query();
                assert.ok(accounting.activeProcesses > 0, 'descendant must keep the job non-empty');
                assert.equal(proc.wholeRuntimeDead(), false);
                const beforeCleanup = p.getProcessIdentity(info.childPid);
                assert.ok(beforeCleanup && beforeCleanup.pid === info.childPid);
                const cleanup = proc.cleanup({timeoutMs: 3000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(cleanup.activeProcesses, 0);
                assert.equal(proc.wholeRuntimeDead(), true);
                assert.equal(waitGone(p, info.childPid, 3000), true);
                return {
                    rootExitCode: rootExit.exitCode,
                    descendantPid: info.childPid,
                    activeProcessesAfterRootExit: accounting.activeProcesses,
                    wholeRuntimeDeadAfterRootExit: false,
                    cleanup,
                    descendantGoneAfterCleanup: true,
                };
            } finally {
                job.release();
            }
        },
    },
    {
        id: 'win_process_tree-03',
        expected: 'PID reuse or a mismatched creation identity never terminates a replacement process',
        method: 'real replacement process identity, mismatched identity refused, exact identity terminated',
        source: sourceFor('win_process_tree-03'),
        async run() {
            const p = provider();
            const job = p.createJob();
            try {
                const replacement = p.launch({
                    job,
                    file: process.execPath,
                    args: ['-e', 'setTimeout(() => {}, 60000)'],
                    stdio: 'ignore',
                });
                const actual = replacement.identity;
                const fakeCreation = (actual.creationTime.slice(0, -1) + (actual.creationTime.endsWith('0') ? '1' : '0')).padStart(16, '0');
                const fake = {pid: actual.pid, creationTime: fakeCreation};
                const refused = p.terminateExactProcess(fake);
                assert.equal(refused.ok, false);
                assert.equal(refused.reason, 'IDENTITY_MISMATCH');
                assert.equal(replacement.rootExited(), false);
                assert.deepEqual(p.getProcessIdentity(actual.pid), actual);
                const terminated = p.terminateExactProcess(actual);
                assert.equal(terminated.ok, true);
                assert.equal(terminated.reason, 'TERMINATED');
                const wait = replacement.waitForExit(3000);
                assert.equal(wait.exited, true);
                replacement.cleanup({timeoutMs: 2000});
                return {
                    pid: actual.pid,
                    refusedReason: refused.reason,
                    replacementStillAliveAfterRefusal: true,
                    terminatedReason: terminated.reason,
                    exitCodeAfterExactTerminate: wait.exitCode,
                };
            } finally {
                job.release();
            }
        },
    },
    {
        id: 'win_process_tree-04',
        expected: 'breakaway is forbidden and job tree accounting stays authoritative for descendants',
        method: 'real job limit query and child CreateProcessW breakaway attempt refused by the job',
        source: sourceFor('win_process_tree-04'),
        run() {
            const p = provider();
            const job = p.createJob();
            const outPath = path.join(isolation.root, 'case-04.json');
            const script = `
const fs = require('node:fs');
const koffi = require('koffi');
const SI = koffi.struct('T_BA_SI', { cb: 'uint32', lpReserved: 'str16', lpDesktop: 'str16', lpTitle: 'str16', dwX: 'uint32', dwY: 'uint32', dwXSize: 'uint32', dwYSize: 'uint32', dwXCountChars: 'uint32', dwYCountChars: 'uint32', dwFillAttribute: 'uint32', dwFlags: 'uint32', wShowWindow: 'uint16', cbReserved2: 'uint16', lpReserved2: 'void *', hStdInput: 'void *', hStdOutput: 'void *', hStdError: 'void *' });
const PI = koffi.struct('T_BA_PI', { hProcess: 'void *', hThread: 'void *', dwProcessId: 'uint32', dwThreadId: 'uint32' });
const k32 = koffi.load('kernel32.dll');
const CreateProcessW = k32.func('bool CreateProcessW(str16, _Inout_ str16, void *, void *, bool, uint32, void *, str16, _Inout_ T_BA_SI *, _Out_ T_BA_PI *)');
const GetLastError = k32.func('uint32 GetLastError()');
const TerminateProcess = k32.func('bool TerminateProcess(void *, uint32)');
const CloseHandle = k32.func('bool CloseHandle(void *)');
const si = { cb: koffi.sizeof(SI), lpReserved: null, lpDesktop: null, lpTitle: null, dwX: 0, dwY: 0, dwXSize: 0, dwYSize: 0, dwXCountChars: 0, dwYCountChars: 0, dwFillAttribute: 0, dwFlags: 0, wShowWindow: 0, cbReserved2: 0, lpReserved2: null, hStdInput: 0n, hStdOutput: 0n, hStdError: 0n };
const pi = {};
const created = CreateProcessW('C:\\\\Windows\\\\System32\\\\hostname.exe', ['hostname.exe'], null, null, false, 0x01000000, null, null, si, pi);
const result = { breakawayCreated: created === true, win32Error: created ? 0 : GetLastError() };
if (created) {
  TerminateProcess(pi.hProcess, 1);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
}
fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(result));
process.exit(0);
`;
            try {
                const limits = job.queryLimits();
                assert.equal(limits.killOnJobClose, true);
                assert.equal(limits.breakawayAllowed, false);
                const proc = p.launch({
                    job,
                    file: process.execPath,
                    args: ['-e', script],
                    stdio: 'ignore',
                    cwd: process.cwd(),
                });
                const wait = proc.waitForExit(5000);
                assert.equal(wait.exited, true);
                const result = JSON.parse(readFileSync(outPath, 'utf8'));
                assert.equal(result.breakawayCreated, false);
                assert.equal(result.win32Error, 5);
                // Root exits normally; the job becomes empty (authoritative accounting).
                const cleanup = proc.cleanup({timeoutMs: 2000});
                assert.equal(cleanup.cleaned, true);
                assert.equal(job.query().activeProcesses, 0);
                return {
                    limitFlags: limits.limitFlags,
                    killOnJobClose: limits.killOnJobClose,
                    breakawayAllowed: limits.breakawayAllowed,
                    breakawayAttempt: result,
                    activeProcessesAfterCleanup: 0,
                    nestedAccountingNote: 'Job basic accounting ActiveProcesses covers the managed job tree; no child/job coverage gap is inferred from nesting.',
                };
            } finally {
                job.release();
            }
        },
    },
    {
        id: 'win_process_tree-05',
        expected: 'at least 1000 bounded spawn/close cycles show an explained resource trend with no leaked job processes',
        method: '1000 real suspended CreateProcessW -> Job assignment -> resume/exit -> close cycles; RSS and job accounting observed',
        source: sourceFor('win_process_tree-05'),
        run() {
            const p = provider();
            const job = p.createJob();
            const before = process.memoryUsage();
            const started = Date.now();
            let completed = 0;
            try {
                for (let i = 0; i < 1000; i++) {
                    const proc = p.launch({job, file: HOSTNAME, args: [], stdio: 'ignore'});
                    const wait = proc.waitForExit(5000);
                    if (!wait.exited || wait.exitCode !== 0) {
                        throw new Error(`cycle ${i} failed: ${JSON.stringify(wait)}`);
                    }
                    const cleanup = proc.cleanup({timeoutMs: 2000});
                    if (!cleanup.cleaned) throw new Error(`cycle ${i} cleanup unknown`);
                    completed++;
                }
                const elapsedMs = Date.now() - started;
                const after = process.memoryUsage();
                const accounting = job.query();
                assert.equal(completed, 1000);
                assert.equal(accounting.activeProcesses, 0);
                assert.equal(accounting.totalTerminatedProcesses, 0);
                return {
                    cycles: completed,
                    elapsedMs,
                    rssBeforeBytes: before.rss,
                    rssAfterBytes: after.rss,
                    rssDeltaBytes: after.rss - before.rss,
                    activeProcesses: accounting.activeProcesses,
                    totalProcesses: accounting.totalProcesses,
                    trend: 'bounded process count per cycle; activeProcesses returns to 0 after each close; no forced terminations',
                };
            } finally {
                job.release();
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
        console.error(`win-process-tree --verify failed: ${error.message}`);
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
