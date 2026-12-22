// Windows process containment provider: suspended CreateProcessW, Job Object
// assignment, exact process identity, bounded job cleanup and basic stdio pipes.
// Native handles remain private to opaque objects and are never serialised.

import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';

export const PROVIDER_NAME = 'vannevar-win-process';
export const PROVIDER_VERSION = '1.0.0';
export const PROVIDER_API_VERSION = 1;
export const DEFAULT_CLEANUP_TIMEOUT_MS = 3000;
export const MAX_COMMAND_LINE_UNITS = 32767;

const CREATE_SUSPENDED = 0x4;
const DETACHED_PROCESS = 0x8;
const STARTF_USESTDHANDLES = 0x100;
const HANDLE_FLAG_INHERIT = 1;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x00100000;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;
const ERROR_BROKEN_PIPE = 109;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_ACCESS_DENIED = 5;

const JobObjectExtendedLimitInformation = 9;
const JobObjectBasicAccountingInformation = 1;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x0800;
const JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x1000;

const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

export class WinProcessError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'WinProcessError';
        this.code = code;
        this.detail = detail;
    }
}

function typedUnavailable(reason, detail = {}) {
    return Object.freeze({
        ok: false,
        error: Object.freeze({code: 'PROVIDER_UNAVAILABLE', reason, detail: Object.freeze({...detail})}),
    });
}

function safeReason(error) {
    if (!error) return 'unknown';
    return (typeof error.message === 'string' ? error.message : String(error)).slice(0, 200);
}

function validateNonEmptyString(value, label, max = 65536) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new WinProcessError('INVALID_ARGUMENT', `${label} must be a non-empty string`, {label});
    }
    if (value.includes('\0')) throw new WinProcessError('INVALID_ARGUMENT', `${label} contains NUL`, {label});
    if (value.length > max) throw new WinProcessError('INVALID_ARGUMENT', `${label} exceeds ${max} UTF-16 units`, {label});
    return value;
}

export function quoteWindowsArg(value) {
    if (typeof value !== 'string') throw new WinProcessError('INVALID_ARGUMENT', 'argument must be a string');
    if (value !== '' && !/[\s"]/.test(value)) return value;
    let out = '"';
    let backslashes = 0;
    for (const ch of value) {
        if (ch === '\\') {
            backslashes++;
            continue;
        }
        if (ch === '"') out += '\\'.repeat(backslashes * 2 + 1) + '"';
        else out += '\\'.repeat(backslashes) + ch;
        backslashes = 0;
    }
    out += '\\'.repeat(backslashes * 2) + '"';
    return out;
}

function buildCommandLine({file, args, commandLine}) {
    if (commandLine !== undefined) {
        validateNonEmptyString(commandLine, 'commandLine', MAX_COMMAND_LINE_UNITS);
        return commandLine;
    }
    validateNonEmptyString(file, 'file', 32767);
    if (args !== undefined && !Array.isArray(args)) throw new WinProcessError('INVALID_ARGUMENT', 'args must be an array');
    const parts = [quoteWindowsArg(file), ...(args ?? []).map(quoteWindowsArg)];
    const line = parts.join(' ');
    if (line.length > MAX_COMMAND_LINE_UNITS) {
        throw new WinProcessError('INVALID_ARGUMENT', `command line exceeds ${MAX_COMMAND_LINE_UNITS} UTF-16 units`);
    }
    return line;
}

function normalizeIdentity(identity) {
    if (!identity || typeof identity !== 'object') {
        throw new WinProcessError('INVALID_ARGUMENT', 'process identity must be an object');
    }
    const allowed = new Set(['pid', 'creationTime']);
    for (const key of Object.keys(identity)) {
        if (!allowed.has(key)) throw new WinProcessError('INVALID_ARGUMENT', `unsupported identity field ${key}`);
    }
    if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0) {
        throw new WinProcessError('INVALID_ARGUMENT', 'identity.pid must be a positive integer');
    }
    if (typeof identity.creationTime !== 'string' || !/^[0-9a-f]{16}$/i.test(identity.creationTime)) {
        throw new WinProcessError('INVALID_ARGUMENT', 'identity.creationTime must be 16 hex characters');
    }
    return Object.freeze({pid: identity.pid, creationTime: identity.creationTime.toLowerCase()});
}

function identitiesEqual(a, b) {
    return a && b && a.pid === b.pid && a.creationTime.toLowerCase() === b.creationTime.toLowerCase();
}

function sleepSync(ms) {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
}

export class OpaqueJob {
    #closed = false;
    #provider;
    #release;
    #native;

    constructor({provider, release, native}) {
        this.#provider = provider;
        this.#release = release;
        this.#native = native;
        Object.freeze(this);
    }

    get closed() {
        return this.#closed;
    }

    isOpen() {
        return !this.#closed;
    }

    query() {
        if (this.#closed) throw new WinProcessError('JOB_CLOSED', 'job is closed');
        return this.#provider._queryJob(this);
    }

    queryLimits() {
        if (this.#closed) throw new WinProcessError('JOB_CLOSED', 'job is closed');
        return this.#provider._queryJobLimits(this);
    }

    release() {
        if (this.#closed) return false;
        this.#closed = true;
        this.#release(this.#native);
        this.#native = 0n;
        return true;
    }

    toJSON() {
        return Object.freeze({opaque: true, kind: 'job', closed: this.#closed});
    }

    [INSPECT]() {
        return `OpaqueJob<closed=${this.#closed}>`;
    }
}

export class ManagedProcess extends EventEmitter {
    #processHandle;
    #job;
    #provider;
    #identity;
    #stdinWrite;
    #stdoutRead;
    #stderrRead;
    #pumpTimer = null;
    #closed = false;
    #released = false;
    #rootExitSeen = false;
    #exitCode = null;

    constructor({provider, processHandle, job, identity, pipes}) {
        super();
        this.#provider = provider;
        this.#processHandle = processHandle;
        this.#job = job;
        this.#identity = identity;
        this.#stdinWrite = pipes.stdinWrite ?? null;
        this.#stdoutRead = pipes.stdoutRead ?? null;
        this.#stderrRead = pipes.stderrRead ?? null;
        if (this.#stdoutRead || this.#stderrRead) this.#startPump();
    }

    get pid() {
        return this.#identity.pid;
    }

    get identity() {
        return this.#identity;
    }

    get closed() {
        return this.#closed;
    }

    get job() {
        return this.#job;
    }

    rootExited() {
        if (this.#closed) return true;
        return this.#provider._isProcessSignaled(this.#processHandle);
    }

    exitCode() {
        if (this.#closed) return this.#exitCode;
        if (!this.rootExited()) return null;
        if (this.#exitCode === null) this.#exitCode = this.#provider._exitCode(this.#processHandle);
        return this.#exitCode;
    }

    waitForExit(timeoutMs = 5000) {
        if (this.#closed) return {exited: true, exitCode: this.#exitCode, timedOut: false};
        const result = this.#provider._waitForSingle(this.#processHandle, timeoutMs);
        if (result === WAIT_OBJECT_0) {
            this.#exitCode = this.#provider._exitCode(this.#processHandle);
            if (!this.#rootExitSeen) {
                this.#rootExitSeen = true;
                this.emit('exit', this.#exitCode);
            }
            return {exited: true, exitCode: this.#exitCode, timedOut: false};
        }
        if (result === WAIT_TIMEOUT) return {exited: false, exitCode: null, timedOut: true};
        throw new WinProcessError('WAIT_FAILED', 'WaitForSingleObject on process failed', {detail: result});
    }

    queryJob() {
        return this.#job.query();
    }

    wholeRuntimeDead() {
        return this.#job.query().activeProcesses === 0;
    }

    terminateJob(exitCode = 1) {
        if (this.#closed) return false;
        return this.#provider._terminateJob(this.#job, exitCode);
    }

    waitForRuntimeEmpty(timeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const active = this.#job.query().activeProcesses;
            if (active === 0) return {empty: true, activeProcesses: 0};
            if (Date.now() >= deadline) return {empty: false, activeProcesses: active};
            sleepSync(10);
        }
    }

    cleanup({timeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS, exitCode = 1} = {}) {
        if (this.#closed) {
            return {cleaned: true, activeProcesses: 0, rootExited: true, rootExitCode: this.#exitCode, alreadyClosed: true};
        }
        let terminateError = null;
        try {
            const initial = this.#job.query().activeProcesses;
            if (initial > 0) {
                if (this.rootExited()) this.waitForRuntimeEmpty(Math.min(100, timeoutMs));
                const remaining = this.#job.query().activeProcesses;
                if (remaining > 0) this.terminateJob(exitCode);
            }
        } catch (error) {
            terminateError = error?.code || error?.message;
        }
        const empty = this.waitForRuntimeEmpty(timeoutMs);
        const rootExited = this.rootExited();
        let rootExitCode = this.#exitCode;
        if (rootExited && rootExitCode === null) rootExitCode = this.#exitCode = this.#provider._exitCode(this.#processHandle);
        if (empty.empty) {
            this.release();
            return {cleaned: true, activeProcesses: 0, rootExited: true, rootExitCode, terminateError};
        }
        this.#closePipes();
        return {
            cleaned: false,
            cleanupUnknown: true,
            activeProcesses: empty.activeProcesses,
            rootExited,
            rootExitCode,
            terminateError,
        };
    }

    writeStdio(data) {
        if (this.#closed || !this.#stdinWrite) return false;
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
        return this.#provider._writePipe(this.#stdinWrite, bytes);
    }

    endStdin() {
        if (this.#stdinWrite) {
            this.#provider._closeNative(this.#stdinWrite);
            this.#stdinWrite = null;
        }
    }

    release() {
        if (this.#released) return false;
        this.#released = true;
        this.#closed = true;
        this.#stopPump();
        this.#closePipes();
        if (this.#processHandle !== 0n) {
            this.#provider._closeNative(this.#processHandle);
            this.#processHandle = 0n;
        }
        this.emit('close', this.#exitCode);
        return true;
    }

    releasePipes() {
        this.#stopPump();
        this.#closePipes();
    }

    #closePipes() {
        if (this.#stdinWrite) {
            this.#provider._closeNative(this.#stdinWrite);
            this.#stdinWrite = null;
        }
        if (this.#stdoutRead) {
            this.#provider._closeNative(this.#stdoutRead);
            this.#stdoutRead = null;
        }
        if (this.#stderrRead) {
            this.#provider._closeNative(this.#stderrRead);
            this.#stderrRead = null;
        }
    }

    #startPump() {
        this.#pumpTimer = setInterval(() => {
            try {
                this.#pump();
            } catch (error) {
                this.emit('pipe-error', error);
                this.#stopPump();
            }
        }, 2);
        this.#pumpTimer.unref?.();
    }

    #stopPump() {
        if (this.#pumpTimer) {
            clearInterval(this.#pumpTimer);
            this.#pumpTimer = null;
        }
    }

    #pump() {
        if (this.#released) return;
        let allEnded = true;
        if (this.#stdoutRead) {
            const chunk = this.#provider._drainPipe(this.#stdoutRead);
            if (chunk === null) {
                this.#stdoutRead = null;
                this.emit('stdout-end');
            } else {
                allEnded = false;
                if (chunk.length > 0) this.emit('stdout', chunk);
            }
        }
        if (this.#stderrRead) {
            const chunk = this.#provider._drainPipe(this.#stderrRead);
            if (chunk === null) {
                this.#stderrRead = null;
                this.emit('stderr-end');
            } else {
                allEnded = false;
                if (chunk.length > 0) this.emit('stderr', chunk);
            }
        }
        if (allEnded) this.#stopPump();
    }

    toJSON() {
        return Object.freeze({
            opaque: true,
            kind: 'process',
            pid: this.#identity.pid,
            identity: this.#identity,
            closed: this.#closed,
        });
    }

    [INSPECT]() {
        return `ManagedProcess<pid=${this.#identity.pid}, closed=${this.#closed}>`;
    }
}

const providerCache = new WeakMap();

function buildProvider(koffi) {
    if (providerCache.has(koffi)) return providerCache.get(koffi);
    let types;
    let api;
    try {
        const FILETIME = koffi.struct('VC_FILETIME', {dwLowDateTime: 'uint32', dwHighDateTime: 'uint32'});
        const SECURITY_ATTRIBUTES = koffi.struct('VC_SECURITY_ATTRIBUTES', {
            nLength: 'uint32',
            lpSecurityDescriptor: 'void *',
            bInheritHandle: 'int32',
        });
        const STARTUPINFOW = koffi.struct('VC_STARTUPINFOW', {
            cb: 'uint32',
            lpReserved: 'str16',
            lpDesktop: 'str16',
            lpTitle: 'str16',
            dwX: 'uint32',
            dwY: 'uint32',
            dwXSize: 'uint32',
            dwYSize: 'uint32',
            dwXCountChars: 'uint32',
            dwYCountChars: 'uint32',
            dwFillAttribute: 'uint32',
            dwFlags: 'uint32',
            wShowWindow: 'uint16',
            cbReserved2: 'uint16',
            lpReserved2: 'void *',
            hStdInput: 'void *',
            hStdOutput: 'void *',
            hStdError: 'void *',
        });
        const PROCESS_INFORMATION = koffi.struct('VC_PROCESS_INFORMATION', {
            hProcess: 'void *',
            hThread: 'void *',
            dwProcessId: 'uint32',
            dwThreadId: 'uint32',
        });
        const JOBOBJECT_BASIC_LIMIT_INFORMATION = koffi.struct('VC_JOBOBJECT_BASIC_LIMIT_INFORMATION', {
            PerProcessUserTimeLimit: 'int64',
            PerJobUserTimeLimit: 'int64',
            LimitFlags: 'uint32',
            MinimumWorkingSetSize: 'uintptr',
            MaximumWorkingSetSize: 'uintptr',
            ActiveProcessLimit: 'uint32',
            Affinity: 'uintptr',
            PriorityClass: 'uint32',
            SchedulingClass: 'uint32',
        });
        const IO_COUNTERS = koffi.struct('VC_IO_COUNTERS', {
            ReadOperationCount: 'uint64',
            WriteOperationCount: 'uint64',
            OtherOperationCount: 'uint64',
            ReadTransferCount: 'uint64',
            WriteTransferCount: 'uint64',
            OtherTransferCount: 'uint64',
        });
        const JOBOBJECT_EXTENDED_LIMIT_INFORMATION = koffi.struct('VC_JOBOBJECT_EXTENDED_LIMIT_INFORMATION', {
            BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
            IoInfo: IO_COUNTERS,
            ProcessMemoryLimit: 'uintptr',
            JobMemoryLimit: 'uintptr',
            PeakProcessMemoryUsed: 'uintptr',
            PeakJobMemoryUsed: 'uintptr',
        });
        const JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = koffi.struct('VC_JOBOBJECT_BASIC_ACCOUNTING_INFORMATION', {
            TotalUserTime: 'int64',
            TotalKernelTime: 'int64',
            ThisPeriodTotalUserTime: 'int64',
            ThisPeriodTotalKernelTime: 'int64',
            TotalPageFaultCount: 'uint32',
            TotalProcesses: 'uint32',
            ActiveProcesses: 'uint32',
            TotalTerminatedProcesses: 'uint32',
        });
        types = {
            FILETIME,
            SECURITY_ATTRIBUTES,
            STARTUPINFOW,
            PROCESS_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        };
        const kernel32 = koffi.load('kernel32.dll');
        api = {
            CreateJobObjectW: kernel32.func('void *CreateJobObjectW(void *lpJobAttributes, str16 lpName)'),
            SetInformationJobObject: kernel32.func(
                'bool SetInformationJobObject(void *hJob, int JobObjectInfoClass, _In_ VC_JOBOBJECT_EXTENDED_LIMIT_INFORMATION *lpJobObjectInfo, uint32 cbJobObjectInfoLength)',
            ),
            QueryInformationJobObject: kernel32.func(
                'bool QueryInformationJobObject(void *hJob, int JobObjectInfoClass, _Out_ void *lpJobObjectInfo, uint32 cbJobObjectInfoLength, _Out_ uint32 *lpReturnLength)',
            ),
            AssignProcessToJobObject: kernel32.func('bool AssignProcessToJobObject(void *hJob, void *hProcess)'),
            TerminateJobObject: kernel32.func('bool TerminateJobObject(void *hJob, uint32 uExitCode)'),
            CreateProcessW: kernel32.func(
                'bool CreateProcessW(str16 lpApplicationName, _Inout_ str16 lpCommandLine, _In_ VC_SECURITY_ATTRIBUTES *lpProcessAttributes, _In_ VC_SECURITY_ATTRIBUTES *lpThreadAttributes, bool bInheritHandles, uint32 dwCreationFlags, void *lpEnvironment, str16 lpCurrentDirectory, _Inout_ VC_STARTUPINFOW *lpStartupInfo, _Out_ VC_PROCESS_INFORMATION *lpProcessInformation)',
            ),
            ResumeThread: kernel32.func('uint32 ResumeThread(void *hThread)'),
            TerminateProcess: kernel32.func('bool TerminateProcess(void *hProcess, uint32 uExitCode)'),
            GetExitCodeProcess: kernel32.func('bool GetExitCodeProcess(void *hProcess, _Out_ uint32 *lpExitCode)'),
            WaitForSingleObject: kernel32.func('uint32 WaitForSingleObject(void *hHandle, uint32 dwMilliseconds)'),
            GetProcessTimes: kernel32.func(
                'bool GetProcessTimes(void *hProcess, _Out_ VC_FILETIME *lpCreationTime, _Out_ VC_FILETIME *lpExitTime, _Out_ VC_FILETIME *lpKernelTime, _Out_ VC_FILETIME *lpUserTime)',
            ),
            GetHandleInformation: kernel32.func('bool GetHandleInformation(void *hObject, _Out_ uint32 *lpdwFlags)'),
            SetHandleInformation: kernel32.func('bool SetHandleInformation(void *hObject, uint32 dwMask, uint32 dwFlags)'),
            OpenProcess: kernel32.func('void *OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'),
            CreatePipe: kernel32.func(
                'bool CreatePipe(_Out_ void **hReadPipe, _Out_ void **hWritePipe, _In_ VC_SECURITY_ATTRIBUTES *lpPipeAttributes, uint32 nSize)',
            ),
            PeekNamedPipe: kernel32.func(
                'bool PeekNamedPipe(void *hNamedPipe, void *lpBuffer, uint32 nBufferSize, _Out_ uint32 *lpBytesRead, _Out_ uint32 *lpTotalBytesAvail, _Out_ uint32 *lpBytesLeftThisMessage)',
            ),
            ReadFile: kernel32.func(
                'bool ReadFile(void *hFile, _Out_ uint8_t *lpBuffer, uint32 nNumberOfBytesToRead, _Out_ uint32 *lpNumberOfBytesRead, void *lpOverlapped)',
            ),
            WriteFile: kernel32.func(
                'bool WriteFile(void *hFile, _In_ uint8_t *lpBuffer, uint32 nNumberOfBytesToWrite, _Out_ uint32 *lpNumberOfBytesWritten, void *lpOverlapped)',
            ),
            CloseHandle: kernel32.func('bool CloseHandle(void *hObject)'),
            GetLastError: kernel32.func('uint32 GetLastError()'),
        };
    } catch (error) {
        throw new WinProcessError('PROVIDER_LOAD_FAILED', 'cannot bind Win32 process entry points', {
            reason: safeReason(error),
        });
    }

    const jobHandles = new WeakMap();

    function lastError() {
        try {
            return api.GetLastError();
        } catch {
            return 0;
        }
    }

    function closeNative(handle) {
        if (handle === undefined || handle === null || handle === INVALID_HANDLE_VALUE || handle === 0n) return;
        try {
            api.CloseHandle(handle);
        } catch {
            // OS releases handles on process exit.
        }
    }

    function filetimeToHex(filetime) {
        const low = BigInt(filetime.dwLowDateTime ?? 0);
        const high = BigInt(filetime.dwHighDateTime ?? 0);
        return ((high << 32n) | low).toString(16).padStart(16, '0');
    }

    function queryProcessIdentity(handle) {
        const creation = {};
        const exitTime = {};
        const kernel = {};
        const user = {};
        const ok = api.GetProcessTimes(handle, creation, exitTime, kernel, user);
        if (!ok) {
            throw new WinProcessError('IDENTITY_UNAVAILABLE', 'GetProcessTimes failed', {win32Error: lastError()});
        }
        return filetimeToHex(creation);
    }

    function isSignaled(handle) {
        return api.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0;
    }

    function exitCodeOf(handle) {
        const out = [null];
        const ok = api.GetExitCodeProcess(handle, out);
        if (!ok) throw new WinProcessError('EXIT_CODE_UNAVAILABLE', 'GetExitCodeProcess failed', {win32Error: lastError()});
        return Number(out[0]);
    }

    function waitForSingle(handle, timeoutMs) {
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
            throw new WinProcessError('INVALID_ARGUMENT', 'timeoutMs must be a non-negative integer');
        }
        return api.WaitForSingleObject(handle, Math.min(timeoutMs, 0xffffffff));
    }

    function queryJob(job) {
        const handle = jobHandles.get(job);
        if (!handle) throw new WinProcessError('INVALID_ARGUMENT', 'unknown or closed job');
        const buffer = Buffer.alloc(koffi.sizeof(types.JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
        const ok = api.QueryInformationJobObject(
            handle,
            JobObjectBasicAccountingInformation,
            buffer,
            buffer.length,
            null,
        );
        if (!ok) throw new WinProcessError('JOB_QUERY_FAILED', 'QueryInformationJobObject accounting failed', {win32Error: lastError()});
        const info = koffi.decode(buffer, 'VC_JOBOBJECT_BASIC_ACCOUNTING_INFORMATION');
        return Object.freeze({
            activeProcesses: Number(info.ActiveProcesses),
            totalProcesses: Number(info.TotalProcesses),
            totalTerminatedProcesses: Number(info.TotalTerminatedProcesses),
            totalUserTime: String(info.TotalUserTime),
            totalKernelTime: String(info.TotalKernelTime),
        });
    }

    function queryJobLimits(job) {
        const handle = jobHandles.get(job);
        if (!handle) throw new WinProcessError('INVALID_ARGUMENT', 'unknown or closed job');
        const buffer = Buffer.alloc(koffi.sizeof(types.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        const ok = api.QueryInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            buffer,
            buffer.length,
            null,
        );
        if (!ok) throw new WinProcessError('JOB_QUERY_FAILED', 'QueryInformationJobObject limits failed', {win32Error: lastError()});
        const info = koffi.decode(buffer, 'VC_JOBOBJECT_EXTENDED_LIMIT_INFORMATION');
        const limitFlags = Number(info.BasicLimitInformation.LimitFlags);
        return Object.freeze({
            limitFlags,
            killOnJobClose: (limitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) !== 0,
            breakawayAllowed:
                (limitFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK) !== 0 ||
                (limitFlags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK) !== 0,
        });
    }

    function terminateJob(job, exitCode = 1) {
        const handle = jobHandles.get(job);
        if (!handle || !job || typeof job.isOpen !== 'function' || !job.isOpen()) {
            throw new WinProcessError('JOB_CLOSED', 'job is closed or unknown');
        }
        const ok = api.TerminateJobObject(handle, exitCode);
        if (!ok) throw new WinProcessError('JOB_TERMINATE_FAILED', 'TerminateJobObject failed', {win32Error: lastError()});
        return true;
    }

    function queryInheritable(handle) {
        const flags = [null];
        const ok = api.GetHandleInformation(handle, flags);
        if (!ok) throw new WinProcessError('SANITIZATION_FAILED', 'GetHandleInformation failed', {win32Error: lastError()});
        return (Number(flags[0]) & HANDLE_FLAG_INHERIT) !== 0;
    }

    function setInheritable(handle, inheritable) {
        const ok = api.SetHandleInformation(handle, HANDLE_FLAG_INHERIT, inheritable ? HANDLE_FLAG_INHERIT : 0);
        if (!ok) throw new WinProcessError('SANITIZATION_FAILED', 'SetHandleInformation failed', {win32Error: lastError()});
    }

    function createPipePair() {
        const readOut = [0n];
        const writeOut = [0n];
        const sa = {
            nLength: koffi.sizeof(types.SECURITY_ATTRIBUTES),
            lpSecurityDescriptor: null,
            bInheritHandle: 1,
        };
        const ok = api.CreatePipe(readOut, writeOut, sa, 0);
        if (!ok) throw new WinProcessError('PIPE_CREATE_FAILED', 'CreatePipe failed', {win32Error: lastError()});
        return {read: readOut[0], write: writeOut[0]};
    }

    function drainPipe(handle) {
        const avail = [null];
        const ok = api.PeekNamedPipe(handle, null, 0, null, avail, null);
        if (!ok) {
            const err = lastError();
            if (err === ERROR_BROKEN_PIPE) return null;
            throw new WinProcessError('PIPE_READ_FAILED', 'PeekNamedPipe failed', {win32Error: err});
        }
        const bytes = Number(avail[0]);
        if (bytes === 0) return Buffer.alloc(0);
        const size = Math.min(bytes, 65536);
        const buffer = Buffer.allocUnsafe(size);
        const read = [null];
        const readOk = api.ReadFile(handle, buffer, size, read, null);
        if (!readOk) {
            const err = lastError();
            if (err === ERROR_BROKEN_PIPE) return null;
            throw new WinProcessError('PIPE_READ_FAILED', 'ReadFile failed', {win32Error: err});
        }
        return buffer.subarray(0, Number(read[0]));
    }

    function writePipe(handle, bytes) {
        const written = [null];
        const ok = api.WriteFile(handle, bytes, bytes.length, written, null);
        if (!ok) throw new WinProcessError('PIPE_WRITE_FAILED', 'WriteFile failed', {win32Error: lastError()});
        return Number(written[0]) === bytes.length;
    }

    function launchManaged(options = {}) {
        const job = options.job;
        if (!job || typeof job !== 'object' || typeof job.isOpen !== 'function') {
            throw new WinProcessError('INVALID_ARGUMENT', 'launch requires an OpaqueJob');
        }
        if (!job.isOpen()) throw new WinProcessError('JOB_CLOSED', 'job is closed');
        const jobHandle = jobHandles.get(job);
        if (!jobHandle) throw new WinProcessError('INVALID_ARGUMENT', 'job does not belong to this provider');
        const commandLine = buildCommandLine(options);
        const applicationPath =
            options.applicationPath !== undefined ? validateNonEmptyString(options.applicationPath, 'applicationPath', 32767) : null;
        const cwd = options.cwd !== undefined ? validateNonEmptyString(options.cwd, 'cwd', 32767) : null;
        const stdio = options.stdio ?? 'pipe';
        if (!['pipe', 'ignore'].includes(stdio)) {
            throw new WinProcessError('INVALID_ARGUMENT', 'stdio must be pipe or ignore');
        }
        const assignHook = options.assign;
        if (assignHook !== undefined && typeof assignHook !== 'function') {
            throw new WinProcessError('INVALID_ARGUMENT', 'assign must be a function when provided');
        }
        let stdin = {read: 0n, write: 0n};
        let stdout = {read: 0n, write: 0n};
        let stderr = {read: 0n, write: 0n};
        let processHandle = 0n;
        let threadHandle = 0n;
        const closeAllPipes = () => {
            for (const pair of [stdin, stdout, stderr]) {
                closeNative(pair.read);
                closeNative(pair.write);
            }
            stdin = {read: 0n, write: 0n};
            stdout = {read: 0n, write: 0n};
            stderr = {read: 0n, write: 0n};
        };
        try {
            let inheritHandles = false;
            let startupFlags = 0;
            if (stdio === 'pipe') {
                stdin = createPipePair();
                stdout = createPipePair();
                stderr = createPipePair();
                setInheritable(stdin.write, false);
                setInheritable(stdout.read, false);
                setInheritable(stderr.read, false);
                inheritHandles = true;
                startupFlags = STARTF_USESTDHANDLES;
            }
            const startup = {
                cb: koffi.sizeof(types.STARTUPINFOW),
                lpReserved: null,
                lpDesktop: null,
                lpTitle: null,
                dwX: 0,
                dwY: 0,
                dwXSize: 0,
                dwYSize: 0,
                dwXCountChars: 0,
                dwYCountChars: 0,
                dwFillAttribute: 0,
                dwFlags: startupFlags,
                wShowWindow: 0,
                cbReserved2: 0,
                lpReserved2: null,
                hStdInput: stdio === 'pipe' ? stdin.read : 0n,
                hStdOutput: stdio === 'pipe' ? stdout.write : 0n,
                hStdError: stdio === 'pipe' ? stderr.write : 0n,
            };
            const processInfo = {};
            const created = api.CreateProcessW(
                applicationPath,
                [commandLine],
                null,
                null,
                inheritHandles,
                CREATE_SUSPENDED | DETACHED_PROCESS,
                null,
                cwd,
                startup,
                processInfo,
            );
            if (!created) {
                const win32Error = lastError();
                closeAllPipes();
                throw new WinProcessError('PROCESS_CREATE_FAILED', 'CreateProcessW failed', {win32Error});
            }
            processHandle = processInfo.hProcess;
            threadHandle = processInfo.hThread;
            const pid = Number(processInfo.dwProcessId);
            // Parent keeps only its own pipe ends; child ends close immediately.
            closeNative(stdin.read);
            stdin.read = 0n;
            closeNative(stdout.write);
            stdout.write = 0n;
            closeNative(stderr.write);
            stderr.write = 0n;
            let creationTime;
            try {
                creationTime = queryProcessIdentity(processHandle);
            } catch (error) {
                api.TerminateProcess(processHandle, 1);
                waitForSingle(processHandle, 1000);
                closeNative(threadHandle);
                closeNative(processHandle);
                closeAllPipes();
                throw error;
            }
            const identity = Object.freeze({pid, creationTime});
            try {
                if (assignHook) {
                    assignHook(processHandle, job);
                } else {
                    const assigned = api.AssignProcessToJobObject(jobHandle, processHandle);
                    if (!assigned) {
                        const win32Error = lastError();
                        const error = new WinProcessError('PROCESS_ASSIGN_FAILED', 'AssignProcessToJobObject failed', {win32Error});
                        error.win32Error = win32Error;
                        throw error;
                    }
                }
            } catch (error) {
                const terminated = api.TerminateProcess(processHandle, 1);
                const wait = waitForSingle(processHandle, 2000);
                let exitCode = null;
                try {
                    if (wait === WAIT_OBJECT_0) exitCode = exitCodeOf(processHandle);
                } catch {
                    // diagnostics only
                }
                closeNative(threadHandle);
                closeNative(processHandle);
                closeAllPipes();
                throw new WinProcessError('PROCESS_ASSIGN_FAILED', 'job assignment failed; suspended process terminated', {
                    pid,
                    identity,
                    terminated: terminated === true,
                    waitResult: wait,
                    exitCode,
                    cleanupConfirmed: wait === WAIT_OBJECT_0,
                    win32Error: error.win32Error,
                });
            }
            const resumed = api.ResumeThread(threadHandle);
            closeNative(threadHandle);
            if (resumed === 0xffffffff) {
                api.TerminateJobObject(jobHandle, 1);
                waitForSingle(processHandle, 2000);
                closeNative(processHandle);
                closeAllPipes();
                throw new WinProcessError('RESUME_FAILED', 'ResumeThread failed', {win32Error: lastError(), identity});
            }
            const pipes = {
                stdinWrite: stdio === 'pipe' ? stdin.write : null,
                stdoutRead: stdio === 'pipe' ? stdout.read : null,
                stderrRead: stdio === 'pipe' ? stderr.read : null,
            };
            return new ManagedProcess({provider, processHandle, job, identity, pipes});
        } catch (error) {
            if (processHandle !== 0n) {
                closeNative(processHandle);
                processHandle = 0n;
            }
            closeNative(threadHandle);
            closeAllPipes();
            if (error instanceof WinProcessError) throw error;
            throw new WinProcessError('PROCESS_LAUNCH_FAILED', safeReason(error));
        }
    }

    const provider = {
        name: PROVIDER_NAME,
        version: PROVIDER_VERSION,
        apiVersion: PROVIDER_API_VERSION,
        platform: process.platform,
        arch: process.arch,
        koffiVersion: typeof koffi.version === 'string' ? koffi.version : 'unknown',
        nativeAbi: 'node-api',
        createJob() {
            const handle = api.CreateJobObjectW(null, null);
            if (!handle || handle === INVALID_HANDLE_VALUE) {
                throw new WinProcessError('JOB_CREATE_FAILED', 'CreateJobObjectW failed', {win32Error: lastError()});
            }
            if (queryInheritable(handle)) {
                closeNative(handle);
                throw new WinProcessError('SANITIZATION_FAILED', 'job handle is inheritable');
            }
            const info = {
                BasicLimitInformation: {
                    PerProcessUserTimeLimit: 0n,
                    PerJobUserTimeLimit: 0n,
                    LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    MinimumWorkingSetSize: 0,
                    MaximumWorkingSetSize: 0,
                    ActiveProcessLimit: 0,
                    Affinity: 0,
                    PriorityClass: 0,
                    SchedulingClass: 0,
                },
                IoInfo: {
                    ReadOperationCount: 0n,
                    WriteOperationCount: 0n,
                    OtherOperationCount: 0n,
                    ReadTransferCount: 0n,
                    WriteTransferCount: 0n,
                    OtherTransferCount: 0n,
                },
                ProcessMemoryLimit: 0,
                JobMemoryLimit: 0,
                PeakProcessMemoryUsed: 0,
                PeakJobMemoryUsed: 0,
            };
            const setOk = api.SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                info,
                koffi.sizeof(types.JOBOBJECT_EXTENDED_LIMIT_INFORMATION),
            );
            if (!setOk) {
                const win32Error = lastError();
                closeNative(handle);
                throw new WinProcessError('JOB_CONFIGURE_FAILED', 'SetInformationJobObject failed', {win32Error});
            }
            const job = new OpaqueJob({
                provider,
                native: handle,
                release: (native) => {
                    jobHandles.delete(job);
                    closeNative(native);
                },
            });
            jobHandles.set(job, handle);
            return job;
        },
        launch(options = {}) {
            return launchManaged(options);
        },
        terminateExactProcess(identity, {timeoutMs = 2000} = {}) {
            const expected = normalizeIdentity(identity);
            let handle;
            try {
                handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, false, expected.pid);
                if (!handle || handle === INVALID_HANDLE_VALUE) {
                    const win32Error = lastError();
                    if (win32Error === ERROR_INVALID_PARAMETER) return {ok: false, reason: 'ABSENT_CONFIRMED'};
                    if (win32Error === ERROR_ACCESS_DENIED) return {ok: false, reason: 'ACCESS_DENIED'};
                    return {ok: false, reason: 'UNAVAILABLE', win32Error};
                }
                const creationTime = queryProcessIdentity(handle);
                const actual = {pid: expected.pid, creationTime};
                if (!identitiesEqual(expected, actual)) {
                    return {ok: false, reason: 'IDENTITY_MISMATCH', expected, actual};
                }
                const terminated = api.TerminateProcess(handle, 1);
                if (!terminated) return {ok: false, reason: 'TERMINATE_FAILED', win32Error: lastError()};
                const wait = waitForSingle(handle, timeoutMs);
                const exitCode = wait === WAIT_OBJECT_0 ? exitCodeOf(handle) : null;
                return {ok: true, reason: 'TERMINATED', exitCode, waitResult: wait};
            } finally {
                closeNative(handle);
            }
        },
        isJobHandleInheritable(job) {
            const handle = jobHandles.get(job);
            if (!handle) throw new WinProcessError('INVALID_ARGUMENT', 'unknown or closed job');
            return queryInheritable(handle);
        },
        exportJobHandleForTrustedTransfer(job) {
            if (!job || typeof job !== 'object' || typeof job.isOpen !== 'function') {
                throw new WinProcessError('INVALID_ARGUMENT', 'expected an OpaqueJob');
            }
            const handle = jobHandles.get(job);
            if (!handle) throw new WinProcessError('INVALID_ARGUMENT', 'unknown or closed job');
            // Trusted host transport only: used to let the guardian pull an exact
            // duplicate from this EH via DuplicateHandle; never given to renderer.
            return handle.toString();
        },
        getProcessIdentity(pid) {
            if (!Number.isSafeInteger(pid) || pid <= 0) {
                throw new WinProcessError('INVALID_ARGUMENT', 'pid must be a positive integer');
            }
            let handle;
            try {
                handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
                if (!handle || handle === INVALID_HANDLE_VALUE) {
                    const win32Error = lastError();
                    if (win32Error === ERROR_INVALID_PARAMETER) return null;
                    throw new WinProcessError('PROCESS_QUERY_FAILED', 'OpenProcess failed', {win32Error});
                }
                return Object.freeze({pid, creationTime: queryProcessIdentity(handle)});
            } finally {
                closeNative(handle);
            }
        },
        _queryJob: queryJob,
        _queryJobLimits: queryJobLimits,
        _terminateJob: terminateJob,
        _isProcessSignaled: isSignaled,
        _exitCode: exitCodeOf,
        _waitForSingle: waitForSingle,
        _closeNative: closeNative,
        _writePipe: writePipe,
        _drainPipe: drainPipe,
        describe() {
            return Object.freeze({
                name: PROVIDER_NAME,
                version: PROVIDER_VERSION,
                apiVersion: PROVIDER_API_VERSION,
                platform: process.platform,
                arch: process.arch,
                koffiVersion: provider.koffiVersion,
                nativeAbi: 'node-api',
            });
        },
    };

    Object.freeze(provider);
    providerCache.set(koffi, provider);
    return provider;
}

export function checkProcessSupport({platform = process.platform, arch = process.arch} = {}) {
    if (platform !== 'win32') return typedUnavailable('UNSUPPORTED_PLATFORM', {platform});
    if (!['x64'].includes(arch)) return typedUnavailable('UNSUPPORTED_ARCHITECTURE', {platform, arch});
    return Object.freeze({ok: true});
}

export function getWinProcessProvider({koffiLoader} = {}) {
    const support = checkProcessSupport();
    if (!support.ok) return support;
    let koffi;
    try {
        if (typeof koffiLoader === 'function') koffi = koffiLoader();
        else koffi = createRequire(import.meta.url)('koffi');
    } catch (error) {
        return typedUnavailable('PROVIDER_LOAD_FAILED', {reason: safeReason(error)});
    }
    if (!koffi || typeof koffi.load !== 'function') {
        return typedUnavailable('PROVIDER_LOAD_FAILED', {reason: 'koffi module has no load()'});
    }
    try {
        return Object.freeze({ok: true, provider: buildProvider(koffi)});
    } catch (error) {
        if (error instanceof WinProcessError) {
            return typedUnavailable(error.code === 'PROVIDER_LOAD_FAILED' ? error.detail?.reason || 'PROVIDER_LOAD_FAILED' : error.code, {
                reason: error.message,
            });
        }
        return typedUnavailable('PROVIDER_LOAD_FAILED', {reason: safeReason(error)});
    }
}
