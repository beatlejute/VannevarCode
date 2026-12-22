// Provider control root: versioned private root/locator, OS lease slots,
// canonical-guard gated first provisioning, crash recovery and bounded
// self-contained records. Capacity is authoritative from real OS lease handles.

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
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {getWinLocksProvider} from './win-locks.mjs';

export const PROVIDER_CONTROL_SCHEMA_VERSION = 1;
export const PROVIDER_CONTROL_PROTOCOL_VERSION = 1;
export const PROVIDER_CONTROL_PROVIDER_VERSION = '1.0.0';
export const MAX_GUARD_BYTES = 16 * 1024;
export const MAX_OWNER_BYTES = 16 * 1024;
export const MAX_INSTANCE_BYTES = 16 * 1024;
export const MAX_CLAIM_BYTES = 16 * 1024;
export const MAX_RECEIPT_BYTES = 64 * 1024;
export const MAX_ACK_BYTES = 4 * 1024;
export const HELPER_CAPACITY = 8;
export const SLOT_NAMES = Object.freeze(Array.from({length: HELPER_CAPACITY}, (_, i) => `${String(i).padStart(2, '0')}.lease`));
export const ROOT_RELATIVE = 'provider-control/v1';
export const STAGING_PARENT = 'provider-control-staging';
export const LOCATOR_FILE = 'provider-control-root.json';
export const CONTROL_LOCK_FILE = 'provider-control.lock';
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PHASES = new Set(['initializing', 'ready']);

export class ProviderControlError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'ProviderControlError';
        this.code = code;
        this.detail = detail;
    }
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateNonEmptyString(value, label, max = 65536) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new ProviderControlError('INVALID_ARGUMENT', `${label} must be a non-empty string`, {label});
    }
    if (value.length > max) throw new ProviderControlError('INVALID_ARGUMENT', `${label} is too long`, {label});
    if (value.includes('\0')) throw new ProviderControlError('INVALID_ARGUMENT', `${label} contains NUL`, {label});
    return value;
}

function validateSafeId(value, label) {
    if (typeof value !== 'string' || !SAFE_ID.test(value)) {
        throw new ProviderControlError('INVALID_ARGUMENT', `${label} must be a safe identifier`, {label});
    }
    return value;
}

function sha256Bytes(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function readJsonBounded(filePath, maxBytes, {missing = null, corruptCode = 'CORRUPT_RECORD'} = {}) {
    let bytes;
    try {
        bytes = readFileSync(filePath);
    } catch (error) {
        if (error?.code === 'ENOENT') return missing;
        throw new ProviderControlError('READ_FAILED', `cannot read ${path.basename(filePath)}`, {reason: error?.code});
    }
    if (bytes.length > maxBytes) {
        throw new ProviderControlError('OVERSIZE_RECORD', `${path.basename(filePath)} exceeds ${maxBytes} bytes`, {
            bytes: bytes.length,
        });
    }
    let value;
    try {
        value = JSON.parse(bytes.toString('utf8'));
    } catch {
        throw new ProviderControlError(corruptCode, `${path.basename(filePath)} is not valid JSON`);
    }
    return {value, bytes, sha256: sha256Bytes(bytes)};
}

function encodeRecord(value, maxBytes) {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
    if (bytes.length > maxBytes) {
        throw new ProviderControlError('OVERSIZE_RECORD', `record exceeds ${maxBytes} bytes`, {bytes: bytes.length});
    }
    return bytes;
}

function writeDurableTemp(targetPath, bytes) {
    const tempPath = `${targetPath}.${randomUUID()}.tmp`;
    const fd = openSync(tempPath, 'wx');
    try {
        let written = 0;
        while (written < bytes.length) {
            const n = writeSync(fd, bytes, written, bytes.length - written);
            if (!n) throw new ProviderControlError('WRITE_FAILED', 'short write');
            written += n;
        }
        fsyncSync(fd);
        closeSync(fd);
        return tempPath;
    } catch (error) {
        try {
            closeSync(fd);
        } catch {}
        try {
            unlinkSync(tempPath);
        } catch {}
        throw error;
    }
}

function publishJson(targetPath, value, {maxBytes, noOverwrite = false} = {}) {
    const bytes = encodeRecord(value, maxBytes);
    mkdirSync(path.dirname(targetPath), {recursive: true});
    const tempPath = writeDurableTemp(targetPath, bytes);
    try {
        if (noOverwrite) {
            try {
                linkSync(tempPath, targetPath);
            } catch (error) {
                if (error?.code === 'EEXIST') throw new ProviderControlError('ALREADY_EXISTS', 'target already exists');
                throw error;
            }
            unlinkSync(tempPath);
        } else {
            renameSync(tempPath, targetPath);
        }
    } catch (error) {
        try {
            unlinkSync(tempPath);
        } catch {}
        if (error instanceof ProviderControlError) throw error;
        throw new ProviderControlError('PUBLICATION_FAILED', 'atomic publication failed', {reason: error?.code || error?.message});
    }
    return {bytes: bytes.length, sha256: sha256Bytes(bytes)};
}

function validateIdentityRecord(identity, label) {
    if (!isObject(identity)) throw new ProviderControlError('INVALID_ARGUMENT', `${label} must be an object`);
    if (typeof identity.volumeSerial !== 'string' || !/^[0-9a-f]{16}$/i.test(identity.volumeSerial)) {
        throw new ProviderControlError('INVALID_ARGUMENT', `${label}.volumeSerial must be 16 hex`);
    }
    if (typeof identity.fileId !== 'string' || !/^[0-9a-f]{32}$/i.test(identity.fileId)) {
        throw new ProviderControlError('INVALID_ARGUMENT', `${label}.fileId must be 32 hex`);
    }
    return {volumeSerial: identity.volumeSerial.toLowerCase(), fileId: identity.fileId.toLowerCase()};
}

function identitiesEqual(a, b) {
    return (
        a &&
        b &&
        String(a.volumeSerial).toLowerCase() === String(b.volumeSerial).toLowerCase() &&
        String(a.fileId).toLowerCase() === String(b.fileId).toLowerCase()
    );
}

function validateSlotIdentities(list, label) {
    if (!Array.isArray(list) || list.length !== HELPER_CAPACITY) {
        throw new ProviderControlError('INVALID_RECORD', `${label} must list ${HELPER_CAPACITY} slots`);
    }
    const out = [];
    list.forEach((entry, i) => {
        if (!isObject(entry) || entry.index !== i) {
            throw new ProviderControlError('INVALID_RECORD', `${label}[${i}] has wrong index`);
        }
        out.push({index: i, ...validateIdentityRecord(entry, `${label}[${i}]`)});
    });
    return out;
}

export function validateRootManifest(manifest) {
    if (!isObject(manifest)) throw new ProviderControlError('INVALID_RECORD', 'root manifest must be an object');
    if (manifest.schemaVersion !== PROVIDER_CONTROL_SCHEMA_VERSION) {
        throw new ProviderControlError('UNSUPPORTED_SCHEMA', `unsupported manifest schema ${manifest.schemaVersion}`);
    }
    validateSafeId(manifest.rootId, 'manifest.rootId');
    validateNonEmptyString(manifest.hostAuthority, 'manifest.hostAuthority');
    validateNonEmptyString(manifest.installBinding, 'manifest.installBinding');
    validateNonEmptyString(manifest.createdByOperationId, 'manifest.createdByOperationId');
    if (manifest.providerVersion !== PROVIDER_CONTROL_PROVIDER_VERSION) {
        throw new ProviderControlError('UNSUPPORTED_PROVIDER', 'unsupported provider version');
    }
    if (manifest.protocolVersion !== PROVIDER_CONTROL_PROTOCOL_VERSION) {
        throw new ProviderControlError('UNSUPPORTED_PROTOCOL', 'unsupported provider protocol version');
    }
    validateSlotIdentities(manifest.slotIdentities, 'manifest.slotIdentities');
    if (typeof manifest.aclPolicy !== 'string' || !manifest.aclPolicy.includes('not cryptographic')) {
        throw new ProviderControlError('INVALID_RECORD', 'manifest must state ACL is not cryptographic isolation');
    }
    return manifest;
}

export function validateLocator(locator) {
    if (!isObject(locator)) throw new ProviderControlError('LOCATOR_CORRUPT', 'locator must be an object');
    if (locator.schemaVersion !== PROVIDER_CONTROL_SCHEMA_VERSION) {
        if (Number.isInteger(locator.schemaVersion) && locator.schemaVersion > PROVIDER_CONTROL_SCHEMA_VERSION) {
            throw new ProviderControlError('UNKNOWN_NEWER_SCHEMA', `locator schema ${locator.schemaVersion} is newer`);
        }
        throw new ProviderControlError('LOCATOR_CORRUPT', 'invalid locator schemaVersion');
    }
    validateNonEmptyString(locator.installBinding, 'locator.installBinding');
    validateNonEmptyString(locator.hostAuthority, 'locator.hostAuthority');
    const controlLockIdentity = validateIdentityRecord(locator.controlLockIdentity, 'locator.controlLockIdentity');
    validateSafeId(locator.rootId, 'locator.rootId');
    validateSafeId(locator.initializationOperationId, 'locator.initializationOperationId');
    if (!PHASES.has(locator.phase)) throw new ProviderControlError('LOCATOR_CORRUPT', 'invalid locator phase');
    validateNonEmptyString(locator.plannedStagingRelativePath, 'locator.plannedStagingRelativePath');
    if (locator.plannedStagingRelativePath.includes('..') || path.isAbsolute(locator.plannedStagingRelativePath)) {
        throw new ProviderControlError('LOCATOR_CORRUPT', 'planned staging path is not a relative root path');
    }
    if (!Number.isSafeInteger(locator.revision) || locator.revision < 1) {
        throw new ProviderControlError('LOCATOR_CORRUPT', 'invalid locator revision');
    }
    if (locator.slotIdentities !== undefined) validateSlotIdentities(locator.slotIdentities, 'locator.slotIdentities');
    if (locator.rootManifestSha256 !== undefined) {
        if (typeof locator.rootManifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(locator.rootManifestSha256)) {
            throw new ProviderControlError('LOCATOR_CORRUPT', 'invalid rootManifestSha256');
        }
    }
    if (locator.phase === 'ready') {
        if (!locator.rootManifestSha256 || !locator.slotIdentities) {
            throw new ProviderControlError('LOCATOR_CORRUPT', 'ready locator requires manifest digest and slot identities');
        }
    }
    return {
        ...locator,
        controlLockIdentity,
        ...(locator.slotIdentities
            ? {slotIdentities: locator.slotIdentities.map((s) => ({index: s.index, ...validateIdentityRecord(s, 'slot')}))}
            : {}),
    };
}

function loadLockProvider(lockProviderOption) {
    if (lockProviderOption && typeof lockProviderOption.openControlLock === 'function') return lockProviderOption;
    if (lockProviderOption && lockProviderOption.ok === true && lockProviderOption.provider) return lockProviderOption.provider;
    if (lockProviderOption && lockProviderOption.ok === false) return null;
    const loaded = getWinLocksProvider();
    return loaded.ok ? loaded.provider : null;
}

function pathsFor(baseDir) {
    const base = path.resolve(baseDir);
    return {
        base,
        rootDir: path.join(base, 'provider-control', 'v1'),
        stagingParent: path.join(base, STAGING_PARENT),
        locatorPath: path.join(base, LOCATOR_FILE),
        lockPath: path.join(base, CONTROL_LOCK_FILE),
    };
}

function expectedGuardError(guard) {
    if (!isObject(guard)) return {code: 'GUARDIAN_CAPACITY_UNAVAILABLE', reason: 'GUARD_MISSING'};
    if (guard.status === 'fresh') return null;
    if (guard.status === 'binding_present') return {code: 'GUARDIAN_CAPACITY_UNAVAILABLE', reason: 'PREVIOUS_BINDING_PRESENT'};
    if (guard.status === 'unknown') return {code: 'GUARDIAN_CAPACITY_UNAVAILABLE', reason: 'GUARD_UNKNOWN'};
    if (guard.status === 'corrupt') return {code: 'GUARDIAN_CAPACITY_UNAVAILABLE', reason: 'GUARD_CORRUPT'};
    if (guard.status === 'unreadable') return {code: 'GUARDIAN_CAPACITY_UNAVAILABLE', reason: 'GUARD_UNREADABLE'};
    return {code: 'GUARDIAN_CAPACITY_UNAVAILABLE', reason: 'GUARD_UNKNOWN'};
}

export class ProviderControl {
    #paths;
    #lockProvider;
    #locator;
    #manifest;
    #manifestSha256;

    constructor({paths, lockProvider, locator, manifest, manifestSha256}) {
        this.#paths = paths;
        this.#lockProvider = lockProvider;
        this.#locator = locator;
        this.#manifest = manifest;
        this.#manifestSha256 = manifestSha256;
        Object.freeze(this);
    }

    get rootId() {
        return this.#locator.rootId;
    }

    get hostAuthority() {
        return this.#locator.hostAuthority;
    }

    get installBinding() {
        return this.#locator.installBinding;
    }

    get aclPolicy() {
        return this.#manifest.aclPolicy;
    }

    get rootDir() {
        return this.#paths.rootDir;
    }

    get lockPath() {
        return this.#paths.lockPath;
    }

    get controlLockIdentity() {
        return this.#locator.controlLockIdentity;
    }

    describe() {
        return Object.freeze({
            schemaVersion: PROVIDER_CONTROL_SCHEMA_VERSION,
            protocolVersion: PROVIDER_CONTROL_PROTOCOL_VERSION,
            providerVersion: PROVIDER_CONTROL_PROVIDER_VERSION,
            rootId: this.#locator.rootId,
            hostAuthority: this.#locator.hostAuthority,
            installBinding: this.#locator.installBinding,
            phase: this.#locator.phase,
            helperCapacity: HELPER_CAPACITY,
            slotCount: HELPER_CAPACITY,
            rootManifestSha256: this.#manifestSha256,
            aclPolicy: this.#manifest.aclPolicy,
            aclIsCryptographicIsolation: false,
        });
    }

    #withControlLock(fn) {
        let lock;
        try {
            lock = this.#lockProvider.openControlLock(this.#paths.lockPath, {
                create: false,
                expectedIdentity: this.#locator.controlLockIdentity,
            });
        } catch (error) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'control lock acquisition failed', {
                reason: error?.code || error?.message,
            });
        }
        try {
            return fn();
        } finally {
            try {
                lock.release();
            } catch {}
        }
    }

    #validateReadyUnderLock() {
        const current = readJsonBounded(this.#paths.locatorPath, MAX_GUARD_BYTES, {corruptCode: 'LOCATOR_CORRUPT'});
        if (!current || !isObject(current.value)) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'locator missing during revalidation', {
                reason: 'LOCATOR_MISSING',
            });
        }
        const locator = validateLocator(current.value);
        if (locator.phase !== 'ready') {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'locator is not ready', {reason: 'LOCATOR_NOT_READY'});
        }
        if (
            locator.rootId !== this.#locator.rootId ||
            locator.initializationOperationId !== this.#locator.initializationOperationId ||
            locator.revision < this.#locator.revision
        ) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'locator identity changed', {reason: 'LOCATOR_CHANGED'});
        }
        const manifestCurrent = readJsonBounded(path.join(this.#paths.rootDir, 'manifest.json'), MAX_GUARD_BYTES, {
            corruptCode: 'MANIFEST_CORRUPT',
        });
        if (!manifestCurrent || manifestCurrent.sha256 !== locator.rootManifestSha256) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'root manifest missing or replaced', {
                reason: 'MANIFEST_MISMATCH',
            });
        }
        const manifest = validateRootManifest(manifestCurrent.value);
        if (
            manifest.rootId !== locator.rootId ||
            manifest.hostAuthority !== locator.hostAuthority ||
            manifest.installBinding !== locator.installBinding
        ) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'manifest binding mismatch', {reason: 'MANIFEST_BINDING'});
        }
        for (let i = 0; i < HELPER_CAPACITY; i++) {
            const slotPath = path.join(this.#paths.rootDir, 'slots', SLOT_NAMES[i]);
            if (!existsSync(slotPath)) {
                throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', `published slot ${SLOT_NAMES[i]} is missing`, {
                    reason: 'SLOT_MISSING',
                    slot: i,
                });
            }
        }
        return {locator, manifest};
    }

    acquireLeaseSlot() {
        return this.#withControlLock(() => {
            this.#validateReadyUnderLock();
            for (let i = 0; i < HELPER_CAPACITY; i++) {
                const slotPath = path.join(this.#paths.rootDir, 'slots', SLOT_NAMES[i]);
                const expected = this.#locator.slotIdentities[i];
                try {
                    const lease = this.#lockProvider.acquireLeaseSlot(slotPath, {
                        volumeSerial: expected.volumeSerial,
                        fileId: expected.fileId,
                    });
                    return Object.freeze({ok: true, slotIndex: i, slotName: SLOT_NAMES[i], lease});
                } catch (error) {
                    if (error?.code === 'RESOURCE_BUSY') continue;
                    if (error?.code === 'LEASE_MISSING' || error?.code === 'IDENTITY_MISMATCH' || error?.code === 'NOT_FOUND') {
                        return Object.freeze({
                            ok: false,
                            error: Object.freeze({
                                code: 'GUARDIAN_CAPACITY_UNAVAILABLE',
                                reason: error.code === 'IDENTITY_MISMATCH' ? 'SLOT_IDENTITY_MISMATCH' : 'SLOT_MISSING',
                                slot: i,
                            }),
                        });
                    }
                    return Object.freeze({
                        ok: false,
                        error: Object.freeze({code: 'GUARDIAN_CAPACITY_UNAVAILABLE', reason: error?.code || 'SLOT_ACQUIRE_FAILED', slot: i}),
                    });
                }
            }
            return Object.freeze({
                ok: false,
                error: Object.freeze({code: 'GUARDIAN_LIMIT', reason: 'ALL_LEASES_BUSY', capacity: HELPER_CAPACITY}),
            });
        });
    }

    #recordPath(dirName, ...parts) {
        for (const part of parts) validateSafeId(part, 'recordId');
        return path.join(this.#paths.rootDir, dirName, ...parts);
    }

    writeOwner(record) {
        if (!isObject(record)) throw new ProviderControlError('INVALID_RECORD', 'owner record must be an object');
        validateSafeId(record.ownerEhInstanceId, 'ownerEhInstanceId');
        if (record.schemaVersion !== PROVIDER_CONTROL_SCHEMA_VERSION) throw new ProviderControlError('UNSUPPORTED_SCHEMA', 'owner schema');
        validateNonEmptyString(record.hostAuthority, 'owner.hostAuthority');
        validateNonEmptyString(record.installBinding, 'owner.installBinding');
        validateNonEmptyString(record.providerControlRootId, 'owner.providerControlRootId');
        if (!isObject(record.processIdentity) || !Number.isSafeInteger(record.processIdentity.pid)) {
            throw new ProviderControlError('INVALID_RECORD', 'owner record requires exact processIdentity');
        }
        const target = this.#recordPath('owners', `${record.ownerEhInstanceId}.json`);
        return publishJson(target, record, {maxBytes: MAX_OWNER_BYTES});
    }

    readOwner(ownerEhInstanceId) {
        validateSafeId(ownerEhInstanceId, 'ownerEhInstanceId');
        const found = readJsonBounded(this.#recordPath('owners', `${ownerEhInstanceId}.json`), MAX_OWNER_BYTES);
        return found ? found.value : null;
    }

    listOwners() {
        const dir = path.join(this.#paths.rootDir, 'owners');
        if (!existsSync(dir)) return [];
        return readdirSync(dir)
            .filter((name) => name.endsWith('.json'))
            .sort()
            .map((name) => readJsonBounded(path.join(dir, name), MAX_OWNER_BYTES)?.value)
            .filter(Boolean);
    }

    gcOwner(ownerEhInstanceId) {
        validateSafeId(ownerEhInstanceId, 'ownerEhInstanceId');
        const target = this.#recordPath('owners', `${ownerEhInstanceId}.json`);
        try {
            unlinkSync(target);
            return true;
        } catch (error) {
            if (error?.code === 'ENOENT') return false;
            throw new ProviderControlError('GC_FAILED', 'owner cleanup failed', {reason: error?.code});
        }
    }

    writeClaim(claim) {
        if (!isObject(claim)) throw new ProviderControlError('INVALID_RECORD', 'claim record must be an object');
        validateSafeId(claim.runtimeId, 'claim.runtimeId');
        if (claim.schemaVersion !== PROVIDER_CONTROL_SCHEMA_VERSION) throw new ProviderControlError('UNSUPPORTED_SCHEMA', 'claim schema');
        for (const key of [
            'logicalSessionId',
            'hostAuthority',
            'installBinding',
            'providerControlRootId',
            'ownerEhInstanceId',
            'stage',
        ]) {
            validateNonEmptyString(claim[key], `claim.${key}`);
        }
        if (!isObject(claim.ownerProcessIdentity) || !Number.isSafeInteger(claim.ownerProcessIdentity.pid)) {
            throw new ProviderControlError('INVALID_RECORD', 'claim must be self-contained with ownerProcessIdentity');
        }
        if (!isObject(claim.launchRef)) throw new ProviderControlError('INVALID_RECORD', 'claim requires launchRef');
        const target = this.#recordPath('claims', `${claim.runtimeId}.json`);
        return publishJson(target, claim, {maxBytes: MAX_CLAIM_BYTES});
    }

    readClaim(runtimeId) {
        validateSafeId(runtimeId, 'runtimeId');
        const found = readJsonBounded(this.#recordPath('claims', `${runtimeId}.json`), MAX_CLAIM_BYTES);
        return found ? found.value : null;
    }

    writeReceipt(guardianInstanceId, runtimeId, receipt) {
        validateSafeId(guardianInstanceId, 'guardianInstanceId');
        validateSafeId(runtimeId, 'runtimeId');
        if (!isObject(receipt)) throw new ProviderControlError('INVALID_RECORD', 'receipt must be an object');
        const target = this.#recordPath('receipts', guardianInstanceId, `${runtimeId}.json`);
        mkdirSync(path.dirname(target), {recursive: true});
        return publishJson(target, receipt, {maxBytes: MAX_RECEIPT_BYTES, noOverwrite: true});
    }

    readReceipt(guardianInstanceId, runtimeId) {
        validateSafeId(guardianInstanceId, 'guardianInstanceId');
        validateSafeId(runtimeId, 'runtimeId');
        const found = readJsonBounded(this.#recordPath('receipts', guardianInstanceId, `${runtimeId}.json`), MAX_RECEIPT_BYTES);
        return found ? found.value : null;
    }

    writeAck(receiptId, ack) {
        validateSafeId(receiptId, 'receiptId');
        if (!isObject(ack)) throw new ProviderControlError('INVALID_RECORD', 'ack must be an object');
        const target = this.#recordPath('acks', `${receiptId}.json`);
        return publishJson(target, ack, {maxBytes: MAX_ACK_BYTES, noOverwrite: true});
    }

    readAck(receiptId) {
        validateSafeId(receiptId, 'receiptId');
        const found = readJsonBounded(this.#recordPath('acks', `${receiptId}.json`), MAX_ACK_BYTES);
        return found ? found.value : null;
    }

    writeInstance(operationId, instance) {
        validateSafeId(operationId, 'operationId');
        if (!isObject(instance)) throw new ProviderControlError('INVALID_RECORD', 'instance must be an object');
        const target = this.#recordPath('instances', operationId, 'instance.json');
        mkdirSync(path.dirname(target), {recursive: true});
        return publishJson(target, instance, {maxBytes: MAX_INSTANCE_BYTES});
    }

    readInstance(operationId) {
        validateSafeId(operationId, 'operationId');
        const found = readJsonBounded(this.#recordPath('instances', operationId, 'instance.json'), MAX_INSTANCE_BYTES);
        return found ? found.value : null;
    }
}

function unavailable(code, reason, detail = {}) {
    return Object.freeze({
        ok: false,
        error: Object.freeze({code, reason, detail: Object.freeze({...detail})}),
    });
}

function verifyRootOnDisk(rootDir, locator) {
    if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
        throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'published root is missing', {reason: 'ROOT_MISSING'});
    }
    const mf = readJsonBounded(path.join(rootDir, 'manifest.json'), MAX_GUARD_BYTES, {corruptCode: 'MANIFEST_CORRUPT'});
    if (!mf) throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'manifest missing', {reason: 'MANIFEST_MISSING'});
    if (locator.rootManifestSha256 && mf.sha256 !== locator.rootManifestSha256) {
        throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'manifest digest mismatch', {reason: 'MANIFEST_MISMATCH'});
    }
    const manifest = validateRootManifest(mf.value);
    if (
        manifest.rootId !== locator.rootId ||
        manifest.hostAuthority !== locator.hostAuthority ||
        manifest.installBinding !== locator.installBinding ||
        manifest.createdByOperationId !== locator.initializationOperationId
    ) {
        throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'manifest binding mismatch', {reason: 'MANIFEST_BINDING'});
    }
    for (let i = 0; i < HELPER_CAPACITY; i++) {
        const slotPath = path.join(rootDir, 'slots', SLOT_NAMES[i]);
        if (!existsSync(slotPath)) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', `slot ${SLOT_NAMES[i]} missing`, {reason: 'SLOT_MISSING', slot: i});
        }
        const expected = manifest.slotIdentities[i];
        if (locator.slotIdentities && !identitiesEqual(locator.slotIdentities[i], expected)) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', `slot ${SLOT_NAMES[i]} identity changed`, {reason: 'SLOT_IDENTITY_MISMATCH', slot: i});
        }
    }
    return {manifest, manifestSha256: mf.sha256};
}

function ensureUnpublishedStaging({lockProvider, stagingDir, rootId, operationId, hostAuthority, installBinding, expectedIdentities, hooks}) {
    const manifestPath = path.join(stagingDir, 'manifest.json');
    if (!existsSync(stagingDir)) {
        mkdirSync(path.dirname(stagingDir), {recursive: true});
        mkdirSync(stagingDir, {recursive: false});
        const slotsDir = path.join(stagingDir, 'slots');
        mkdirSync(slotsDir, {recursive: false});
        const identities = [];
        for (let i = 0; i < HELPER_CAPACITY; i++) {
            const slotPath = path.join(slotsDir, SLOT_NAMES[i]);
            // CREATE_NEW only: an unpublished initializer must never adopt or
            // overwrite a pre-existing file at a slot path.
            const fd = openSync(slotPath, 'wx');
            try {
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            const identity = lockProvider.getFileIdentity(slotPath);
            identities.push({index: i, ...identity});
        }
        const manifest = {
            schemaVersion: PROVIDER_CONTROL_SCHEMA_VERSION,
            rootId,
            hostAuthority,
            installBinding,
            providerVersion: PROVIDER_CONTROL_PROVIDER_VERSION,
            protocolVersion: PROVIDER_CONTROL_PROTOCOL_VERSION,
            createdByOperationId: operationId,
            slotIdentities: identities,
            aclPolicy: 'current-user DACL; not cryptographic isolation between same-user installations',
        };
        publishJson(manifestPath, manifest, {maxBytes: MAX_GUARD_BYTES});
        if (hooks?.afterManifestFlushed) hooks.afterManifestFlushed();
        const manifestBytes = readFileSync(manifestPath);
        return {manifest, manifestSha256: sha256Bytes(manifestBytes), slotIdentities: identities};
    }
    // Recovery of verified own unpublished staging: manifest and exact slot identities must exist.
    const existing = readJsonBounded(manifestPath, MAX_GUARD_BYTES, {missing: null, corruptCode: 'STAGING_CORRUPT'});
    if (!existing) {
        throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'unpublished staging is incomplete', {
            reason: 'STAGING_INCOMPLETE',
        });
    }
    const manifest = validateRootManifest(existing.value);
    if (
        manifest.rootId !== rootId ||
        manifest.hostAuthority !== hostAuthority ||
        manifest.installBinding !== installBinding ||
        manifest.createdByOperationId !== operationId
    ) {
        throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', 'staging binding mismatch', {
            reason: 'STAGING_BINDING_MISMATCH',
        });
    }
    const identities = [];
    for (let i = 0; i < HELPER_CAPACITY; i++) {
        const slotPath = path.join(stagingDir, 'slots', SLOT_NAMES[i]);
        if (!existsSync(slotPath)) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', `staging slot ${SLOT_NAMES[i]} is missing`, {
                reason: 'STAGING_SLOT_MISSING',
                slot: i,
            });
        }
        const identity = lockProvider.getFileIdentity(slotPath);
        if (!identitiesEqual(manifest.slotIdentities[i], identity)) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', `staging slot ${SLOT_NAMES[i]} identity mismatch`, {
                reason: 'STAGING_SLOT_IDENTITY_MISMATCH',
                slot: i,
            });
        }
        if (expectedIdentities && !identitiesEqual(expectedIdentities[i], identity)) {
            throw new ProviderControlError('GUARDIAN_CAPACITY_UNAVAILABLE', `locator slot ${SLOT_NAMES[i]} mismatch`, {
                reason: 'LOCATOR_SLOT_IDENTITY_MISMATCH',
                slot: i,
            });
        }
        identities.push({index: i, ...identity});
    }
    return {manifest, manifestSha256: existing.sha256, slotIdentities: identities};
}

export function openProviderControl({
    globalStorageDir,
    hostAuthority,
    installBinding,
    canonicalGuard,
    lockProvider,
    hooks,
} = {}) {
    validateNonEmptyString(globalStorageDir, 'globalStorageDir');
    validateNonEmptyString(hostAuthority, 'hostAuthority');
    validateNonEmptyString(installBinding, 'installBinding');
    const lp = loadLockProvider(lockProvider);
    if (!lp) return unavailable('PROVIDER_UNAVAILABLE', 'LOCK_PROVIDER_UNAVAILABLE');
    const paths = pathsFor(globalStorageDir);
    const guardFailure = expectedGuardError(canonicalGuard);

    let locatorBytes = null;
    let locator = null;
    try {
        locatorBytes = readJsonBounded(paths.locatorPath, MAX_GUARD_BYTES, {corruptCode: 'LOCATOR_CORRUPT'});
    } catch (error) {
        return unavailable(error.code || 'GUARDIAN_CAPACITY_UNAVAILABLE', 'LOCATOR_CORRUPT', {reason: error.message});
    }
    if (locatorBytes) {
        try {
            locator = validateLocator(locatorBytes.value);
        } catch (error) {
            return unavailable(error.code || 'GUARDIAN_CAPACITY_UNAVAILABLE', error.message);
        }
        if (locator.installBinding !== installBinding || locator.hostAuthority !== hostAuthority) {
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'BINDING_MISMATCH', {
                expectedHost: hostAuthority,
                expectedInstall: installBinding,
            });
        }
    }

    if (!locator) {
        if (existsSync(paths.rootDir)) {
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'ROOT_WITHOUT_LOCATOR', {reason: 'root exists without locator'});
        }
        if (guardFailure) return unavailable(guardFailure.code, guardFailure.reason);
        // First provisioning: serialize contenders under the stable control lock.
        let lock;
        try {
            mkdirSync(paths.base, {recursive: true});
            lock = lp.openControlLock(paths.lockPath, {create: true});
        } catch (error) {
            return unavailable('PROVIDER_UNAVAILABLE', error?.code || 'CONTROL_LOCK_CREATE_FAILED');
        }
        try {
            // Re-check after acquiring the lock: another contender may have published.
            const recheck = readJsonBounded(paths.locatorPath, MAX_GUARD_BYTES, {corruptCode: 'LOCATOR_CORRUPT'});
            if (recheck) {
                try {
                    locator = validateLocator(recheck.value);
                } catch (error) {
                    return unavailable(error.code || 'GUARDIAN_CAPACITY_UNAVAILABLE', error.message);
                }
            }
            if (!locator) {
                if (existsSync(paths.rootDir)) {
                    return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'ROOT_WITHOUT_LOCATOR', {reason: 'root appeared without locator'});
                }
                if (guardFailure) return unavailable(guardFailure.code, guardFailure.reason);
                const controlLockIdentity = lock.identity;
                const rootId = randomUUID();
                const operationId = randomUUID();
                const stagingRelativePath = `${STAGING_PARENT}/${operationId}`;
                const stagingDir = path.join(paths.base, stagingRelativePath);
                locator = {
                    schemaVersion: PROVIDER_CONTROL_SCHEMA_VERSION,
                    installBinding,
                    hostAuthority,
                    controlLockIdentity,
                    rootId,
                    initializationOperationId: operationId,
                    phase: 'initializing',
                    plannedStagingRelativePath: stagingRelativePath,
                    revision: 1,
                };
                publishJson(paths.locatorPath, locator, {maxBytes: MAX_GUARD_BYTES, noOverwrite: true});
                if (hooks?.afterInitializingLocator) hooks.afterInitializingLocator();
                let prepared;
                try {
                    prepared = ensureUnpublishedStaging({
                        lockProvider: lp,
                        stagingDir,
                        rootId,
                        operationId,
                        hostAuthority,
                        installBinding,
                        expectedIdentities: null,
                        hooks,
                    });
                } catch (error) {
                    if (error?.code === 'EEXIST') return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'STAGING_CONFLICT');
                    throw error;
                }
                const updatedLocator = {
                    ...locator,
                    slotIdentities: prepared.slotIdentities,
                    stagingManifestSha256: prepared.manifestSha256,
                    revision: locator.revision + 1,
                };
                publishJson(paths.locatorPath, updatedLocator, {maxBytes: MAX_GUARD_BYTES});
                locator = updatedLocator;
                if (hooks?.afterLocatorPrepared) hooks.afterLocatorPrepared();
                if (existsSync(paths.rootDir)) {
                    return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'ROOT_APPEARED_DURING_INITIALIZATION');
                }
                mkdirSync(path.dirname(paths.rootDir), {recursive: true});
                mkdirSync(path.dirname(paths.rootDir), {recursive: true});
        renameSync(stagingDir, paths.rootDir);
                if (hooks?.afterRootPublished) hooks.afterRootPublished();
                const manifestOnDisk = readJsonBounded(path.join(paths.rootDir, 'manifest.json'), MAX_GUARD_BYTES);
                if (!manifestOnDisk || manifestOnDisk.sha256 !== prepared.manifestSha256) {
                    return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'MANIFEST_PUBLICATION_UNKNOWN');
                }
                const readyLocator = {
                    ...locator,
                    phase: 'ready',
                    rootManifestSha256: prepared.manifestSha256,
                    revision: locator.revision + 1,
                };
                publishJson(paths.locatorPath, readyLocator, {maxBytes: MAX_GUARD_BYTES});
                locator = readyLocator;
                if (hooks?.afterReadyLocator) hooks.afterReadyLocator();
                return Object.freeze({
                    ok: true,
                    control: new ProviderControl({
                        paths,
                        lockProvider: lp,
                        locator,
                        manifest: prepared.manifest,
                        manifestSha256: prepared.manifestSha256,
                    }),
                });
            }
        } catch (error) {
            if (error instanceof ProviderControlError) {
                return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', error.code, {reason: error.message});
            }
            if (error?.code === 'SIMULATED_CRASH') throw error;
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', error?.code || 'INITIALIZATION_FAILED', {reason: error?.message});
        } finally {
            try {
                lock.release();
            } catch {}
        }
    }

    // Existing locator (initializing recovery or ready validation) under its control lock.
    let lock;
    try {
        lock = lp.openControlLock(paths.lockPath, {
            create: false,
            expectedIdentity: locator.controlLockIdentity,
        });
    } catch (error) {
        return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'CONTROL_LOCK_MISMATCH', {reason: error?.code || error?.message});
    }
    try {
        if (locator.phase === 'ready') {
            let verified;
            try {
                verified = verifyRootOnDisk(paths.rootDir, locator);
            } catch (error) {
                if (error instanceof ProviderControlError) {
                    return unavailable(error.code, error.detail?.reason || error.message, error.detail);
                }
                throw error;
            }
            // Verify actual slot identities against the published manifest.
            for (let i = 0; i < HELPER_CAPACITY; i++) {
                let actual;
                try {
                    actual = lp.getFileIdentity(path.join(paths.rootDir, 'slots', SLOT_NAMES[i]));
                } catch (error) {
                    return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'SLOT_MISSING', {slot: i, reason: error?.code});
                }
                if (!identitiesEqual(actual, verified.manifest.slotIdentities[i])) {
                    return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'SLOT_IDENTITY_MISMATCH', {slot: i});
                }
            }
            return Object.freeze({
                ok: true,
                control: new ProviderControl({
                    paths,
                    lockProvider: lp,
                    locator,
                    manifest: verified.manifest,
                    manifestSha256: verified.manifestSha256,
                }),
            });
        }
        // Initializing locator: recover the same unpublished operation only.
        if (locator.installBinding !== installBinding || locator.hostAuthority !== hostAuthority) {
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'BINDING_MISMATCH');
        }
        const stagingDir = path.resolve(paths.base, locator.plannedStagingRelativePath);
        if (!stagingDir.startsWith(paths.base + path.sep)) {
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'STAGING_PATH_INVALID');
        }
        if (existsSync(paths.rootDir)) {
            let verified;
            try {
                // Root publication happened before a crash; verify identities and publish ready.
                const mf = readJsonBounded(path.join(paths.rootDir, 'manifest.json'), MAX_GUARD_BYTES, {corruptCode: 'MANIFEST_CORRUPT'});
                if (!mf) return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'MANIFEST_MISSING');
                const manifest = validateRootManifest(mf.value);
                if (
                    manifest.rootId !== locator.rootId ||
                    manifest.hostAuthority !== locator.hostAuthority ||
                    manifest.installBinding !== locator.installBinding ||
                    manifest.createdByOperationId !== locator.initializationOperationId
                ) {
                    return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'MANIFEST_BINDING');
                }
                if (locator.stagingManifestSha256 && mf.sha256 !== locator.stagingManifestSha256) {
                    return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'MANIFEST_MISMATCH');
                }
                if (locator.slotIdentities) {
                    for (let i = 0; i < HELPER_CAPACITY; i++) {
                        const actual = lp.getFileIdentity(path.join(paths.rootDir, 'slots', SLOT_NAMES[i]));
                        if (!identitiesEqual(actual, locator.slotIdentities[i]) || !identitiesEqual(actual, manifest.slotIdentities[i])) {
                            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'SLOT_IDENTITY_MISMATCH', {slot: i});
                        }
                    }
                }
                verified = {manifest, manifestSha256: mf.sha256};
            } catch (error) {
                if (error instanceof ProviderControlError) {
                    return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', error.detail?.reason || error.code);
                }
                if (error?.code === 'ENOENT') return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'SLOT_MISSING');
                throw error;
            }
            const readyLocator = {
                ...locator,
                phase: 'ready',
                rootManifestSha256: verified.manifestSha256,
                slotIdentities: verified.manifest.slotIdentities,
                revision: locator.revision + 1,
            };
            publishJson(paths.locatorPath, readyLocator, {maxBytes: MAX_GUARD_BYTES});
            if (hooks?.afterReadyLocator) hooks.afterReadyLocator();
            return Object.freeze({
                ok: true,
                control: new ProviderControl({
                    paths,
                    lockProvider: lp,
                    locator: readyLocator,
                    manifest: verified.manifest,
                    manifestSha256: verified.manifestSha256,
                }),
            });
        }
        // Root absent: continue verified own unpublished initialization.
        let prepared;
        try {
            prepared = ensureUnpublishedStaging({
                lockProvider: lp,
                stagingDir,
                rootId: locator.rootId,
                operationId: locator.initializationOperationId,
                hostAuthority,
                installBinding,
                expectedIdentities: locator.slotIdentities ?? null,
                hooks,
            });
        } catch (error) {
            if (error instanceof ProviderControlError) {
                return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', error.detail?.reason || error.code, error.detail);
            }
            if (error?.code === 'SIMULATED_CRASH') throw error;
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', error?.code || 'STAGING_RECOVERY_FAILED');
        }
        const updatedLocator = {
            ...locator,
            slotIdentities: prepared.slotIdentities,
            stagingManifestSha256: prepared.manifestSha256,
            revision: locator.revision + 1,
        };
        publishJson(paths.locatorPath, updatedLocator, {maxBytes: MAX_GUARD_BYTES});
        if (hooks?.afterLocatorPrepared) hooks.afterLocatorPrepared();
        if (existsSync(paths.rootDir)) {
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'ROOT_APPEARED_DURING_RECOVERY');
        }
        mkdirSync(path.dirname(paths.rootDir), {recursive: true});
        renameSync(stagingDir, paths.rootDir);
        if (hooks?.afterRootPublished) hooks.afterRootPublished();
        const manifestOnDisk = readJsonBounded(path.join(paths.rootDir, 'manifest.json'), MAX_GUARD_BYTES);
        if (!manifestOnDisk || manifestOnDisk.sha256 !== prepared.manifestSha256) {
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', 'MANIFEST_PUBLICATION_UNKNOWN');
        }
        const readyLocator = {
            ...updatedLocator,
            phase: 'ready',
            rootManifestSha256: prepared.manifestSha256,
            revision: updatedLocator.revision + 1,
        };
        publishJson(paths.locatorPath, readyLocator, {maxBytes: MAX_GUARD_BYTES});
        if (hooks?.afterReadyLocator) hooks.afterReadyLocator();
        return Object.freeze({
            ok: true,
            control: new ProviderControl({
                paths,
                lockProvider: lp,
                locator: readyLocator,
                manifest: prepared.manifest,
                manifestSha256: prepared.manifestSha256,
            }),
        });
    } catch (error) {
        if (error?.code === 'SIMULATED_CRASH') throw error;
        if (error instanceof ProviderControlError) {
            return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', error.detail?.reason || error.code, error.detail);
        }
        return unavailable('GUARDIAN_CAPACITY_UNAVAILABLE', error?.code || 'PROVIDER_CONTROL_FAILED', {reason: error?.message});
    } finally {
        try {
            lock.release();
        } catch {}
    }
}
