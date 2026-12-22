// Windows lock provider: lifetime session locks, short control locks and
// exclusive lease slots backed by Win32 CreateFileW/LockFileEx/FileIdInfo.
// Native handles stay private to opaque objects and are never serialised.

import path from 'node:path';
import {createRequire} from 'node:module';

export const PROVIDER_NAME = 'vannevar-win-locks';
export const PROVIDER_VERSION = '1.0.0';
export const PROVIDER_API_VERSION = 1;
export const SUPPORTED_ARCHITECTURES = Object.freeze(['x64']);

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x1;
const FILE_SHARE_WRITE = 0x2;
const FILE_SHARE_DELETE = 0x4;
const OPEN_EXISTING = 3;
const OPEN_ALWAYS = 4;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const LOCKFILE_FAIL_IMMEDIATELY = 0x1;
const LOCKFILE_EXCLUSIVE_LOCK = 0x2;
const FILE_ID_INFO_CLASS = 18;
const HANDLE_FLAG_INHERIT = 0x1;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

const WIN32 = Object.freeze({
    ERROR_FILE_NOT_FOUND: 2,
    ERROR_PATH_NOT_FOUND: 3,
    ERROR_ACCESS_DENIED: 5,
    ERROR_INVALID_HANDLE: 6,
    ERROR_SHARING_VIOLATION: 32,
    ERROR_LOCK_VIOLATION: 33,
    ERROR_INVALID_PARAMETER: 87,
    ERROR_ALREADY_EXISTS: 183,
});

const MAX_PATH_UNITS = 32767;

export class WinLockError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'WinLockError';
        this.code = code;
        this.detail = detail;
    }
}

function typedUnavailable(reason, detail = {}) {
    return Object.freeze({
        ok: false,
        error: Object.freeze({
            code: 'PROVIDER_UNAVAILABLE',
            reason,
            detail: Object.freeze({...detail}),
        }),
    });
}

function validatePath(filePath, label = 'path') {
    if (typeof filePath !== 'string' || filePath.length === 0) {
        throw new WinLockError('INVALID_ARGUMENT', `${label} must be a non-empty string`, {label});
    }
    if (filePath.includes('\0')) {
        throw new WinLockError('INVALID_ARGUMENT', `${label} contains NUL`, {label});
    }
    if (filePath.length > MAX_PATH_UNITS) {
        throw new WinLockError('INVALID_ARGUMENT', `${label} exceeds ${MAX_PATH_UNITS} UTF-16 units`, {label});
    }
    if (!path.isAbsolute(filePath)) {
        throw new WinLockError('INVALID_ARGUMENT', `${label} must be absolute`, {label});
    }
    return path.resolve(filePath);
}

function validateExpectedIdentity(identity, label = 'expectedIdentity') {
    if (identity === undefined || identity === null) return null;
    if (typeof identity !== 'object' || Array.isArray(identity)) {
        throw new WinLockError('INVALID_ARGUMENT', `${label} must be an object`, {label});
    }
    const allowed = new Set(['volumeSerial', 'fileId']);
    for (const key of Object.keys(identity)) {
        if (!allowed.has(key)) {
            throw new WinLockError('INVALID_ARGUMENT', `${label}.${key} is not a supported field`);
        }
    }
    if (typeof identity.volumeSerial !== 'string' || !/^[0-9a-f]{1,16}$/i.test(identity.volumeSerial)) {
        throw new WinLockError('INVALID_ARGUMENT', `${label}.volumeSerial must be hex`, {label});
    }
    if (typeof identity.fileId !== 'string' || !/^[0-9a-f]{32}$/i.test(identity.fileId)) {
        throw new WinLockError('INVALID_ARGUMENT', `${label}.fileId must be 32 hex characters`, {label});
    }
    return Object.freeze({
        volumeSerial: identity.volumeSerial.toLowerCase(),
        fileId: identity.fileId.toLowerCase(),
    });
}

function identitiesEqual(a, b) {
    return (
        a &&
        b &&
        a.volumeSerial.toLowerCase() === b.volumeSerial.toLowerCase() &&
        a.fileId.toLowerCase() === b.fileId.toLowerCase()
    );
}

function nativeIdentity(info) {
    const volumeSerial = BigInt(info.VolumeSerialNumber).toString(16).padStart(16, '0');
    const fileId = Array.from(info.FileId, (byte) => Number(byte).toString(16).padStart(2, '0')).join('');
    return Object.freeze({volumeSerial, fileId});
}

function classifyWin32Error(errorCode) {
    if (errorCode === WIN32.ERROR_SHARING_VIOLATION || errorCode === WIN32.ERROR_LOCK_VIOLATION) {
        return 'RESOURCE_BUSY';
    }
    if (errorCode === WIN32.ERROR_ACCESS_DENIED) return 'ACCESS_DENIED';
    if (errorCode === WIN32.ERROR_FILE_NOT_FOUND || errorCode === WIN32.ERROR_PATH_NOT_FOUND) return 'NOT_FOUND';
    if (errorCode === WIN32.ERROR_INVALID_HANDLE) return 'INVALID_HANDLE';
    if (errorCode === WIN32.ERROR_INVALID_PARAMETER) return 'INVALID_ARGUMENT';
    return 'IO_ERROR';
}

const INSPECT = Symbol.for('nodejs.util.inspect.custom');

export class OpaqueLockHandle {
    #handle;
    #closed = false;
    #kind;
    #identity;
    #filePath;
    #release;
    #inheritable;

    constructor({handle, kind, identity, filePath, inheritable, release}) {
        this.#release = release;
        this.#handle = handle;
        this.#kind = kind;
        this.#identity = Object.freeze({...identity});
        this.#filePath = filePath;
        this.#inheritable = inheritable;
        Object.freeze(this);
    }

    get kind() {
        return this.#kind;
    }

    get identity() {
        return this.#identity;
    }

    get closed() {
        return this.#closed;
    }

    get inheritable() {
        return this.#inheritable;
    }

    get filePath() {
        return this.#filePath;
    }

    isHeld() {
        return !this.#closed;
    }

    release() {
        if (this.#closed) return false;
        // Mark closed before native calls so a throw cannot make a dead handle
        // look reusable; release is idempotent from the caller's point of view.
        this.#closed = true;
        this.#release(this.#handle, this.#kind);
        this.#handle = 0n;
        return true;
    }

    toJSON() {
        return Object.freeze({
            opaque: true,
            kind: this.#kind,
            identity: this.#identity,
            closed: this.#closed,
        });
    }

    [INSPECT]() {
        return `OpaqueLockHandle<${this.#kind}, closed=${this.#closed}>`;
    }
}

const providerCache = new WeakMap();

function buildProvider(koffi) {
    if (providerCache.has(koffi)) return providerCache.get(koffi);

    let types;
    try {
        const FileId128 = koffi.array('uint8', 16, 'Array');
        types = {
            OVERLAPPED: koffi.struct('VC_OVERLAPPED', {
                Internal: 'uintptr',
                InternalHigh: 'uintptr',
                Offset: 'uint32',
                OffsetHigh: 'uint32',
                hEvent: 'void *',
            }),
            FILE_ID_INFO: koffi.struct('VC_FILE_ID_INFO', {
                VolumeSerialNumber: 'uint64',
                FileId: FileId128,
            }),
        };
    } catch (error) {
        throw new WinLockError('PROVIDER_LOAD_FAILED', 'cannot declare Win32 structures', {
            reason: safeReason(error),
        });
    }

    let kernel32;
    let api;
    try {
        kernel32 = koffi.load('kernel32.dll');
        api = {
            CreateFileW: kernel32.func(
                'void *CreateFileW(str16 lpFileName, uint32 dwDesiredAccess, uint32 dwShareMode, void *lpSecurityAttributes, uint32 dwCreationDisposition, uint32 dwFlagsAndAttributes, void *hTemplateFile)',
            ),
            LockFileEx: kernel32.func(
                'bool LockFileEx(void *hFile, uint32 dwFlags, uint32 dwReserved, uint32 nNumberOfBytesToLockLow, uint32 nNumberOfBytesToLockHigh, _Inout_ VC_OVERLAPPED *lpOverlapped)',
            ),
            UnlockFileEx: kernel32.func(
                'bool UnlockFileEx(void *hFile, uint32 dwReserved, uint32 nNumberOfBytesToUnlockLow, uint32 nNumberOfBytesToUnlockHigh, _Inout_ VC_OVERLAPPED *lpOverlapped)',
            ),
            CloseHandle: kernel32.func('bool CloseHandle(void *hObject)'),
            GetLastError: kernel32.func('uint32 GetLastError()'),
            GetFileInformationByHandleEx: kernel32.func(
                'bool GetFileInformationByHandleEx(void *hFile, uint32 FileInformationClass, _Out_ VC_FILE_ID_INFO *lpFileInformation, uint32 dwBufferSize)',
            ),
            GetHandleInformation: kernel32.func(
                'bool GetHandleInformation(void *hObject, _Out_ uint32 *lpdwFlags)',
            ),
        };
    } catch (error) {
        throw new WinLockError('PROVIDER_LOAD_FAILED', 'cannot bind kernel32 entry points', {
            reason: safeReason(error),
        });
    }

    function lastError() {
        try {
            return api.GetLastError();
        } catch {
            return 0;
        }
    }

    function openNative(filePath, desiredAccess, shareMode, creationDisposition) {
        const handle = api.CreateFileW(
            filePath,
            desiredAccess,
            shareMode,
            null,
            creationDisposition,
            FILE_ATTRIBUTE_NORMAL,
            null,
        );
        if (handle === INVALID_HANDLE_VALUE || handle === undefined || handle === null) {
            const win32Error = lastError();
            throw new WinLockError(classifyWin32Error(win32Error), 'CreateFileW failed', {
                win32Error,
                filePath,
            });
        }
        return handle;
    }

    function queryIdentity(handle) {
        const info = {};
        const ok = api.GetFileInformationByHandleEx(
            handle,
            FILE_ID_INFO_CLASS,
            info,
            koffi.sizeof(types.FILE_ID_INFO),
        );
        if (!ok) {
            const win32Error = lastError();
            throw new WinLockError(classifyWin32Error(win32Error), 'FileIdInfo query failed', {win32Error});
        }
        return nativeIdentity(info);
    }

    function queryInheritable(handle) {
        const flags = [null];
        const ok = api.GetHandleInformation(handle, flags);
        if (!ok) {
            const win32Error = lastError();
            throw new WinLockError('SANITIZATION_FAILED', 'GetHandleInformation failed', {win32Error});
        }
        const value = Number(flags[0]);
        return (value & HANDLE_FLAG_INHERIT) !== 0;
    }

    function closeNative(handle) {
        try {
            api.CloseHandle(handle);
        } catch {
            // Closing is best effort; the OS reaps the handle on process exit.
        }
    }

    function lockExclusiveNonBlocking(handle) {
        const overlapped = {Internal: 0n, InternalHigh: 0n, Offset: 0, OffsetHigh: 0, hEvent: null};
        const ok = api.LockFileEx(
            handle,
            LOCKFILE_FAIL_IMMEDIATELY | LOCKFILE_EXCLUSIVE_LOCK,
            0,
            1,
            0,
            overlapped,
        );
        if (!ok) {
            const win32Error = lastError();
            throw new WinLockError(classifyWin32Error(win32Error), 'LockFileEx failed', {win32Error});
        }
    }

    function unlockNative(handle) {
        const overlapped = {Internal: 0n, InternalHigh: 0n, Offset: 0, OffsetHigh: 0, hEvent: null};
        try {
            api.UnlockFileEx(handle, 0, 1, 0, overlapped);
        } catch {
            // CloseHandle below also releases the lock; do not mask close errors.
        }
    }

    function releaseHandle(handle, kind) {
        if (kind === 'session_lock' || kind === 'control_lock') unlockNative(handle);
        closeNative(handle);
    }

    function openLocked({filePath, kind, create, expectedIdentity}) {
        const safePath = validatePath(filePath);
        const expected = validateExpectedIdentity(expectedIdentity);
        let handle;
        try {
            handle = openNative(
                safePath,
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                create ? OPEN_ALWAYS : OPEN_EXISTING,
            );
            if (queryInheritable(handle)) {
                throw new WinLockError('SANITIZATION_FAILED', 'opened lock handle is inheritable');
            }
            const identity = queryIdentity(handle);
            if (expected && !identitiesEqual(identity, expected)) {
                throw new WinLockError('IDENTITY_MISMATCH', 'published lock file identity does not match', {
                    expected,
                    actual: identity,
                });
            }
            lockExclusiveNonBlocking(handle);
            return new OpaqueLockHandle({
                handle,
                kind,
                identity,
                filePath: safePath,
                inheritable: false,
                release: releaseHandle,
            });
        } catch (error) {
            if (handle !== undefined && handle !== INVALID_HANDLE_VALUE) closeNative(handle);
            throw error;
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
        openSessionLock(filePath, options = {}) {
            const create = options.create !== false;
            return openLocked({
                filePath,
                kind: 'session_lock',
                create,
                expectedIdentity: options.expectedIdentity,
            });
        },
        openControlLock(filePath, options = {}) {
            const create = options.create !== false;
            return openLocked({
                filePath,
                kind: 'control_lock',
                create,
                expectedIdentity: options.expectedIdentity,
            });
        },
        acquireLeaseSlot(filePath, expectedIdentity) {
            const safePath = validatePath(filePath);
            const expected = validateExpectedIdentity(expectedIdentity);
            let handle;
            try {
                handle = openNative(safePath, GENERIC_READ | GENERIC_WRITE, 0, OPEN_EXISTING);
                if (queryInheritable(handle)) {
                    throw new WinLockError('SANITIZATION_FAILED', 'opened lease handle is inheritable');
                }
                const identity = queryIdentity(handle);
                if (expected && !identitiesEqual(identity, expected)) {
                    throw new WinLockError('IDENTITY_MISMATCH', 'lease slot identity does not match manifest', {
                        expected,
                        actual: identity,
                    });
                }
                return new OpaqueLockHandle({
                    handle,
                    kind: 'lease_slot',
                    identity,
                    filePath: safePath,
                    inheritable: false,
                    release: releaseHandle,
                });
            } catch (error) {
                if (handle !== undefined && handle !== INVALID_HANDLE_VALUE) closeNative(handle);
                if (error instanceof WinLockError && error.code === 'NOT_FOUND') {
                    throw new WinLockError('LEASE_MISSING', 'published lease slot file is missing', {
                        win32Error: error.detail?.win32Error,
                        filePath: safePath,
                    });
                }
                throw error;
            }
        },
        getFileIdentity(filePath) {
            const safePath = validatePath(filePath);
            let handle;
            try {
                handle = openNative(safePath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, OPEN_EXISTING);
                return queryIdentity(handle);
            } finally {
                if (handle !== undefined && handle !== INVALID_HANDLE_VALUE) closeNative(handle);
            }
        },
        // Exposed only for bounded negative probes; not used by runtime code.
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

function safeReason(error) {
    if (!error) return 'unknown';
    const message = typeof error.message === 'string' ? error.message : String(error);
    return message.slice(0, 200);
}

export function checkProviderSupport({platform = process.platform, arch = process.arch} = {}) {
    if (platform !== 'win32') return typedUnavailable('UNSUPPORTED_PLATFORM', {platform});
    if (!SUPPORTED_ARCHITECTURES.includes(arch)) return typedUnavailable('UNSUPPORTED_ARCHITECTURE', {platform, arch});
    return Object.freeze({ok: true});
}

export function getWinLocksProvider({koffiLoader} = {}) {
    const support = checkProviderSupport();
    if (!support.ok) return support;
    let koffi;
    try {
        if (typeof koffiLoader === 'function') {
            koffi = koffiLoader();
        } else {
            const require = createRequire(import.meta.url);
            koffi = require('koffi');
        }
    } catch (error) {
        return typedUnavailable('PROVIDER_LOAD_FAILED', {reason: safeReason(error)});
    }
    if (!koffi || typeof koffi.load !== 'function') {
        return typedUnavailable('PROVIDER_LOAD_FAILED', {reason: 'koffi module has no load()'});
    }
    try {
        return Object.freeze({ok: true, provider: buildProvider(koffi)});
    } catch (error) {
        if (error instanceof WinLockError) {
            return typedUnavailable(error.code === 'PROVIDER_LOAD_FAILED' ? error.detail?.reason || 'PROVIDER_LOAD_FAILED' : error.code, {
                reason: error.message,
            });
        }
        return typedUnavailable('PROVIDER_LOAD_FAILED', {reason: safeReason(error)});
    }
}
