// Bounded completion storage: immutable receipts/ACKs, mutable claims,
// lifecycle obligations, quota accounting, short control-lock serialization
// and receipt/ACK garbage collection. Native lease slots are never GC'd.

import {
    closeSync,
    existsSync,
    fsyncSync,
    linkSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    renameSync,
    statSync,
    unlinkSync,
    writeSync,
} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {
    MAX_ACK_BYTES,
    MAX_CLAIM_BYTES,
    MAX_RECEIPT_BYTES,
} from './provider-control.mjs';

export const COMPLETION_STORAGE_SCHEMA_VERSION = 1;
export const PROVIDER_SPOOL_BYTES = 64 * 1024 * 1024;
export const PROVIDER_SPOOL_RECORDS = 4096;
export const RECOVERY_HEADROOM_BYTES = 1024 * 1024;
export const PENDING_LIFECYCLE_OBLIGATION_BYTES = 100 * 1024;
export const DEFAULT_CONTROL_LOCK_WAIT_MS = 2000;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TERMINAL_CLAIM_STAGES = new Set(['settled', 'retired', 'completed', 'aborted']);

export class CompletionStorageError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'CompletionStorageError';
        this.code = code;
        this.detail = detail;
    }
}

function validateSafeId(value, label) {
    if (typeof value !== 'string' || !SAFE_ID.test(value)) {
        throw new CompletionStorageError('INVALID_ARGUMENT', `${label} must be a safe identifier`, {label});
    }
    return value;
}

function sleepSync(ms) {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
}

function encodeJsonLine(value) {
    return Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
}

function writeTempDurable(dir, bytes) {
    mkdirSync(dir, {recursive: true});
    const temp = path.join(dir, `.${randomUUID()}.tmp`);
    const fd = openSync(temp, 'wx');
    try {
        let written = 0;
        while (written < bytes.length) {
            const n = writeSync(fd, bytes, written, bytes.length - written);
            if (!n) throw new CompletionStorageError('WRITE_FAILED', 'short write');
            written += n;
        }
        fsyncSync(fd);
        closeSync(fd);
        return temp;
    } catch (error) {
        try {
            closeSync(fd);
        } catch {}
        try {
            unlinkSync(temp);
        } catch {}
        throw error;
    }
}

function publishImmutable(dir, targetName, bytes, maxBytes, {lockLabel = 'record', exactConflict = true} = {}) {
    if (bytes.length > maxBytes) {
        throw new CompletionStorageError('OVERSIZE_RECORD', `${lockLabel} exceeds ${maxBytes} bytes`, {bytes: bytes.length});
    }
    mkdirSync(dir, {recursive: true});
    const target = path.join(dir, targetName);
    const temp = writeTempDurable(dir, bytes);
    try {
        linkSync(temp, target);
        unlinkSync(temp);
        return {created: true, bytes: bytes.length, path: target};
    } catch (error) {
        try {
            unlinkSync(temp);
        } catch {}
        if (error?.code === 'EEXIST') {
            const existing = readFileSync(target);
            if (existing.equals(bytes)) return {created: false, existing: true, bytes: bytes.length, path: target};
            if (exactConflict) {
                throw new CompletionStorageError('RECEIPT_CONFLICT', `${lockLabel} already exists with different exact bytes`, {
                    path: target,
                    existingBytes: existing.length,
                    newBytes: bytes.length,
                });
            }
        }
        if (error instanceof CompletionStorageError) throw error;
        throw new CompletionStorageError('PUBLICATION_FAILED', 'atomic immutable publication failed', {reason: error?.code || error?.message});
    }
}

function listJsonFiles(dir) {
    if (!existsSync(dir)) return [];
    const out = [];
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...listJsonFiles(full));
        else if (entry.name.endsWith('.json')) out.push(full);
    }
    return out;
}

export class CompletionStorage {
    #control;
    #lockProvider;
    #lockWaitMs;
    #quotaBytes;
    #quotaRecords;
    #recoveryHeadroomBytes;
    #pendingObligationLimitBytes;

    constructor({
        control,
        lockProvider,
        controlLockWaitMs = DEFAULT_CONTROL_LOCK_WAIT_MS,
        quotaBytes = PROVIDER_SPOOL_BYTES,
        quotaRecords = PROVIDER_SPOOL_RECORDS,
        recoveryHeadroomBytes = RECOVERY_HEADROOM_BYTES,
        pendingLifecycleObligationLimitBytes = PENDING_LIFECYCLE_OBLIGATION_BYTES,
    } = {}) {
        if (!control || typeof control.rootDir !== 'string' || typeof control.lockPath !== 'string') {
            throw new CompletionStorageError('INVALID_ARGUMENT', 'CompletionStorage requires ProviderControl');
        }
        if (!lockProvider || typeof lockProvider.openControlLock !== 'function') {
            throw new CompletionStorageError('INVALID_ARGUMENT', 'CompletionStorage requires the lock provider');
        }
        this.#control = control;
        this.#lockProvider = lockProvider;
        this.#lockWaitMs = controlLockWaitMs;
        this.#quotaBytes = quotaBytes;
        this.#quotaRecords = quotaRecords;
        this.#recoveryHeadroomBytes = recoveryHeadroomBytes;
        this.#pendingObligationLimitBytes = pendingLifecycleObligationLimitBytes;
    }

    get rootDir() {
        return this.#control.rootDir;
    }

    get limits() {
        return Object.freeze({
            quotaBytes: this.#quotaBytes,
            quotaRecords: this.#quotaRecords,
            recoveryHeadroomBytes: this.#recoveryHeadroomBytes,
            pendingLifecycleObligationLimitBytes: this.#pendingObligationLimitBytes,
            controlLockWaitMs: this.#lockWaitMs,
        });
    }

    #receiptsDir() {
        return path.join(this.rootDir, 'receipts');
    }

    #acksDir() {
        return path.join(this.rootDir, 'acks');
    }

    #claimsDir() {
        return path.join(this.rootDir, 'claims');
    }

    usage() {
        let immutableBytes = 0;
        let pendingClaimBytes = 0;
        let pendingClaims = 0;
        let terminalClaims = 0;
        let records = 0;
        const receipts = listJsonFiles(this.#receiptsDir());
        const acks = listJsonFiles(this.#acksDir());
        const claims = listJsonFiles(this.#claimsDir());
        for (const file of [...receipts, ...acks]) {
            immutableBytes += statSync(file).size;
            records += 1;
        }
        for (const file of claims) {
            records += 1;
            const size = statSync(file).size;
            let stage = 'unknown';
            try {
                const parsed = JSON.parse(readFileSync(file, 'utf8'));
                if (typeof parsed?.stage === 'string') stage = parsed.stage;
            } catch {
                stage = 'unknown';
            }
            if (TERMINAL_CLAIM_STAGES.has(stage)) terminalClaims += 1;
            else {
                pendingClaims += 1;
                pendingClaimBytes += size;
            }
        }
        const usedBytes = immutableBytes + pendingClaimBytes;
        return Object.freeze({
            usedBytes,
            immutableBytes,
            pendingClaimBytes,
            pendingClaims,
            terminalClaims,
            records,
            receiptFiles: receipts.length,
            ackFiles: acks.length,
            claimFiles: claims.length,
            usedPlusHeadroomBytes: usedBytes + this.#recoveryHeadroomBytes,
            quotaBytes: this.#quotaBytes,
            quotaRecords: this.#quotaRecords,
            recoveryHeadroomBytes: this.#recoveryHeadroomBytes,
            pendingLifecycleObligationLimitBytes: this.#pendingObligationLimitBytes,
        });
    }

    #quotaState(usage) {
        if (usage.records >= this.#quotaRecords) return 'QUOTA_RECORDS_FULL';
        if (usage.usedBytes + this.#recoveryHeadroomBytes >= this.#quotaBytes) return 'QUOTA_BYTES_FULL';
        return 'ok';
    }

    advisoryQuotaHint() {
        const usage = this.usage();
        const state = this.#quotaState(usage);
        return Object.freeze({
            authoritative: false,
            state: state === 'ok' ? 'ok' : 'known_full',
            reason: state === 'ok' ? null : state,
            usage,
        });
    }

    #acquireControlLock(timeoutMs = this.#lockWaitMs) {
        const started = Date.now();
        const deadline = started + timeoutMs;
        for (;;) {
            try {
                const lock = this.#lockProvider.openControlLock(this.#control.lockPath, {
                    create: false,
                    expectedIdentity: this.#control.controlLockIdentity,
                });
                return {ok: true, lock, waitedMs: Date.now() - started};
            } catch (error) {
                if (error?.code === 'RESOURCE_BUSY') {
                    const remaining = deadline - Date.now();
                    if (remaining <= 0) {
                        return {
                            ok: false,
                            error: {
                                code: 'PROVIDER_CONTROL_BUSY',
                                pending: true,
                                waitedMs: Date.now() - started,
                                reason: 'CONTROL_LOCK_BUSY',
                            },
                        };
                    }
                    sleepSync(Math.min(10, remaining));
                    continue;
                }
                return {
                    ok: false,
                    error: {
                        code: 'PROVIDER_CONTROL_UNAVAILABLE',
                        pending: false,
                        waitedMs: Date.now() - started,
                        reason: error?.code || 'LOCK_FAILED',
                    },
                };
            }
        }
    }

    #withLock(fn, {timeoutMs = this.#lockWaitMs} = {}) {
        const acquired = this.#acquireControlLock(timeoutMs);
        if (!acquired.ok) return Object.freeze({ok: false, error: Object.freeze({...acquired.error})});
        try {
            const value = fn(acquired.waitedMs);
            return Object.freeze({ok: true, value, lockWaitedMs: acquired.waitedMs});
        } catch (error) {
            if (error instanceof CompletionStorageError) {
                return Object.freeze({
                    ok: false,
                    error: Object.freeze({code: error.code, reason: error.message, detail: error.detail, pending: false}),
                });
            }
            return Object.freeze({
                ok: false,
                error: Object.freeze({code: 'STORAGE_FAILED', reason: error?.message || 'unknown', pending: false}),
            });
        } finally {
            try {
                acquired.lock.release();
            } catch {}
        }
    }

    #checkAdmission(usage, additionalBytes, additionalRecords, {pendingDelta = 0} = {}) {
        if (usage.records + additionalRecords > this.#quotaRecords) {
            return {ok: false, code: 'QUOTA_RECORDS_FULL'};
        }
        if (usage.usedBytes + additionalBytes + this.#recoveryHeadroomBytes > this.#quotaBytes) {
            return {ok: false, code: 'QUOTA_BYTES_FULL'};
        }
        if (usage.pendingClaimBytes + pendingDelta > this.#pendingObligationLimitBytes) {
            return {ok: false, code: 'PENDING_OBLIGATION_LIMIT'};
        }
        return {ok: true};
    }

    publishReceipt({guardianInstanceId, runtimeId, receipt, bytes} = {}, options = {}) {
        validateSafeId(guardianInstanceId, 'guardianInstanceId');
        validateSafeId(runtimeId, 'runtimeId');
        const payload = bytes !== undefined ? (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)) : encodeJsonLine(receipt);
        if (payload.length > MAX_RECEIPT_BYTES) {
            return Object.freeze({ok: false, error: Object.freeze({code: 'OVERSIZE_RECORD', reason: `receipt exceeds ${MAX_RECEIPT_BYTES} bytes`, pending: false})});
        }
        const dir = path.join(this.#receiptsDir(), guardianInstanceId);
        const targetPath = path.join(dir, `${runtimeId}.json`);
        const alreadyExists = existsSync(targetPath);
        return this.#withLock(
            () => {
                const usage = this.usage();
                if (!alreadyExists) {
                    const check = this.#checkAdmission(usage, payload.length, 1);
                    if (!check.ok) {
                        throw new CompletionStorageError(check.code, 'admission rejected under control lock', {usage});
                    }
                }
                const result = publishImmutable(dir, `${runtimeId}.json`, payload, MAX_RECEIPT_BYTES, {
                    lockLabel: 'receipt',
                });
                return {...result, usage: this.usage(), authoritativeRecheck: true};
            },
            {timeoutMs: options.timeoutMs ?? this.#lockWaitMs},
        );
    }

    publishAck(receiptId, ack, options = {}) {
        validateSafeId(receiptId, 'receiptId');
        const payload = Buffer.isBuffer(ack?.bytes) ? ack.bytes : encodeJsonLine(ack);
        if (payload.length > MAX_ACK_BYTES) {
            return Object.freeze({ok: false, error: Object.freeze({code: 'OVERSIZE_RECORD', reason: `ack exceeds ${MAX_ACK_BYTES} bytes`})});
        }
        try {
            const result = publishImmutable(this.#acksDir(), `${receiptId}.json`, payload, MAX_ACK_BYTES, {lockLabel: 'ack'});
            return Object.freeze({ok: true, value: {...result, helperRequired: false, lockRequired: false}});
        } catch (error) {
            if (error instanceof CompletionStorageError) {
                return Object.freeze({ok: false, error: Object.freeze({code: error.code, reason: error.message, detail: error.detail})});
            }
            return Object.freeze({ok: false, error: Object.freeze({code: 'STORAGE_FAILED', reason: error?.message})});
        }
    }

    readAck(receiptId) {
        validateSafeId(receiptId, 'receiptId');
        const file = path.join(this.#acksDir(), `${receiptId}.json`);
        if (!existsSync(file)) return null;
        try {
            return JSON.parse(readFileSync(file, 'utf8'));
        } catch {
            return null;
        }
    }

    writeClaim(claim, options = {}) {
        if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
            throw new CompletionStorageError('INVALID_ARGUMENT', 'claim must be an object');
        }
        validateSafeId(claim.runtimeId, 'claim.runtimeId');
        if (typeof claim.stage !== 'string' || !claim.stage) {
            throw new CompletionStorageError('INVALID_RECORD', 'claim requires stage');
        }
        const bytes = encodeJsonLine(claim);
        if (bytes.length > MAX_CLAIM_BYTES) {
            throw new CompletionStorageError('OVERSIZE_RECORD', 'claim exceeds max bytes', {bytes: bytes.length});
        }
        const dir = this.#claimsDir();
        const target = path.join(dir, `${claim.runtimeId}.json`);
        return this.#withLock(
            () => {
                const usage = this.usage();
                let previousSize = 0;
                let previousPending = false;
                let existed = false;
                if (existsSync(target)) {
                    existed = true;
                    previousSize = statSync(target).size;
                    try {
                        const previous = JSON.parse(readFileSync(target, 'utf8'));
                        previousPending = !TERMINAL_CLAIM_STAGES.has(previous?.stage);
                    } catch {
                        previousPending = true;
                    }
                }
                const newPending = !TERMINAL_CLAIM_STAGES.has(claim.stage);
                const deltaBytes = newPending ? bytes.length - (previousPending ? previousSize : 0) : -(previousPending ? previousSize : 0);
                const pendingDelta = deltaBytes;
                const additionalRecords = existed ? 0 : 1;
                const check = this.#checkAdmission(usage, deltaBytes, additionalRecords, {pendingDelta});
                if (!check.ok) {
                    throw new CompletionStorageError(check.code, 'claim admission rejected under control lock', {usage});
                }
                mkdirSync(dir, {recursive: true});
                const temp = writeTempDurable(dir, bytes);
                try {
                    renameSync(temp, target);
                } catch (error) {
                    try {
                        unlinkSync(temp);
                    } catch {}
                    throw error;
                }
                return {bytes: bytes.length, previousSize, deltaBytes, usage: this.usage()};
            },
            {timeoutMs: options.timeoutMs ?? this.#lockWaitMs},
        );
    }

    readClaim(runtimeId) {
        validateSafeId(runtimeId, 'runtimeId');
        const file = path.join(this.#claimsDir(), `${runtimeId}.json`);
        if (!existsSync(file)) return null;
        return JSON.parse(readFileSync(file, 'utf8'));
    }

    settleClaim(runtimeId, settlement) {
        const existing = this.readClaim(runtimeId);
        if (!existing) throw new CompletionStorageError('CLAIM_MISSING', 'claim does not exist');
        if (!settlement || typeof settlement !== 'object') {
            throw new CompletionStorageError('INVALID_ARGUMENT', 'settlement proof is required');
        }
        const updated = {
            ...existing,
            stage: 'settled',
            settledAt: new Date().toISOString(),
            settlement,
        };
        const result = this.writeClaim(updated);
        if (!result.ok) return result;
        return Object.freeze({ok: true, value: {...result.value, obligationClosed: true, claim: updated}});
    }

    gc() {
        return this.#withLock(() => {
            const removedReceipts = [];
            const retainedUnacked = [];
            const removedClaims = [];
            const retainedUnknownClaims = [];
            const removedAcks = [];
            for (const receiptFile of listJsonFiles(this.#receiptsDir())) {
                let receiptId = null;
                try {
                    const parsed = JSON.parse(readFileSync(receiptFile, 'utf8'));
                    if (typeof parsed?.receiptId === 'string') receiptId = parsed.receiptId;
                } catch {
                    receiptId = null;
                }
                const ackFile = receiptId ? path.join(this.#acksDir(), `${receiptId}.json`) : null;
                const hasAck = Boolean(ackFile && existsSync(ackFile));
                if (!receiptId || !hasAck) {
                    retainedUnacked.push(path.relative(this.#receiptsDir(), receiptFile));
                    continue;
                }
                unlinkSync(receiptFile);
                unlinkSync(ackFile);
                removedReceipts.push(receiptId);
                removedAcks.push(receiptId);
            }
            for (const claimFile of listJsonFiles(this.#claimsDir())) {
                let claim = null;
                try {
                    claim = JSON.parse(readFileSync(claimFile, 'utf8'));
                } catch {
                    claim = null;
                }
                const terminal = Boolean(claim && TERMINAL_CLAIM_STAGES.has(claim.stage));
                const settled = terminal && claim.stage === 'settled' && claim.settlement !== undefined && claim.settlement !== null;
                if (settled) {
                    unlinkSync(claimFile);
                    removedClaims.push(claim.runtimeId ?? path.basename(claimFile));
                } else {
                    retainedUnknownClaims.push(claim?.runtimeId ?? path.basename(claimFile));
                }
            }
            // Stable OS lease slots and root/locator/guard are never touched by GC.
            return {
                removedReceipts,
                retainedUnacked,
                removedClaims,
                retainedUnknownClaims,
                removedAcks,
                slotsTouched: false,
                usage: this.usage(),
            };
        });
    }
}
