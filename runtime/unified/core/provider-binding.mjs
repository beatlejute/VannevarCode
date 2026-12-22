// External canonical registry guard (registry/provider-binding.json <=16KiB):
// bounded no-overwrite/expected-revision publication under a short catalog lock,
// separate local launch-ref lookup and freshness checks that never treat an
// empty derived index or unreadable guard as fresh capacity.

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
import {MAX_GUARD_BYTES, validateProviderBinding} from '../contracts/index.mjs';
import {getWinLocksProvider} from '../services/win-locks.mjs';

export const PROVIDER_BINDING_SCHEMA_VERSION = 1;
export {MAX_GUARD_BYTES};

export class ProviderBindingError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'ProviderBindingError';
        this.code = code;
        this.detail = detail;
    }
}

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function writeTemp(dir, bytes) {
    mkdirSync(dir, {recursive: true});
    const temp = path.join(dir, `.${randomUUID()}.tmp`);
    const fd = openSync(temp, 'wx');
    try {
        let written = 0;
        while (written < bytes.length) {
            const n = writeSync(fd, bytes, written, bytes.length - written);
            if (!n) throw new ProviderBindingError('WRITE_FAILED', 'short write');
            written += n;
        }
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    return temp;
}

export class ProviderBindingRegistry {
    #storeRoot;
    #lockProvider;
    #guardPath;
    #lockPath;

    constructor({storeRoot, lockProvider} = {}) {
        if (typeof storeRoot !== 'string' || !storeRoot) throw new ProviderBindingError('INVALID_ARGUMENT', 'storeRoot is required');
        this.#storeRoot = path.resolve(storeRoot);
        this.#guardPath = path.join(this.#storeRoot, 'registry', 'provider-binding.json');
        this.#lockPath = path.join(this.#storeRoot, 'registry', 'catalog.lock');
        const loaded = lockProvider ?? getWinLocksProvider();
        if (!loaded || loaded.ok === false) throw new ProviderBindingError('PROVIDER_UNAVAILABLE', 'catalog lock provider unavailable');
        this.#lockProvider = loaded.provider ?? loaded;
    }

    get guardPath() {
        return this.#guardPath;
    }

    readGuard() {
        if (!existsSync(this.#guardPath)) return {ok: true, exists: false, guard: null, bytes: 0, sha256: null};
        let bytes;
        try {
            bytes = readFileSync(this.#guardPath);
        } catch (error) {
            return {ok: false, code: 'GUARD_UNREADABLE', reason: error?.code || 'READ_FAILED'};
        }
        if (bytes.length > MAX_GUARD_BYTES) return {ok: false, code: 'GUARD_OVERSIZE', bytes: bytes.length};
        let parsed;
        try {
            parsed = JSON.parse(bytes.toString('utf8'));
        } catch {
            return {ok: false, code: 'GUARD_CORRUPT', reason: 'INVALID_JSON'};
        }
        if (parsed && Number.isInteger(parsed.schemaVersion) && parsed.schemaVersion > PROVIDER_BINDING_SCHEMA_VERSION) {
            return {ok: false, code: 'UNKNOWN_NEWER_SCHEMA', observed: parsed.schemaVersion};
        }
        try {
            validateProviderBinding(parsed);
        } catch (error) {
            return {ok: false, code: 'GUARD_CORRUPT', reason: error?.code || 'INVALID_BINDING'};
        }
        return {ok: true, exists: true, guard: parsed, bytes: bytes.length, sha256: sha256(bytes)};
    }

    #withCatalogLock(fn) {
        let lock;
        try {
            mkdirSync(path.dirname(this.#lockPath), {recursive: true});
            lock = this.#lockProvider.openControlLock(this.#lockPath, {create: true});
        } catch (error) {
            throw new ProviderBindingError('CATALOG_LOCK_BUSY', 'cannot acquire catalog lock', {reason: error?.code || error?.message});
        }
        try {
            return fn();
        } finally {
            try {
                lock.release();
            } catch {}
        }
    }

    publishInitial(binding = {}) {
        const complete = {...binding, schemaVersion: PROVIDER_BINDING_SCHEMA_VERSION};
        let bytes;
        try {
            const {record} = validateProviderBinding(complete);
            bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
            if (bytes.length > MAX_GUARD_BYTES) throw new ProviderBindingError('GUARD_OVERSIZE', 'guard exceeds 16 KiB');
        } catch (error) {
            if (error instanceof ProviderBindingError) throw error;
            throw new ProviderBindingError('GUARD_INVALID', error.message);
        }
        return this.#withCatalogLock(() => {
            const current = this.readGuard();
            if (!current.ok) throw new ProviderBindingError(current.code, 'existing guard is not usable for fresh publication');
            if (current.exists) {
                if (current.guard.initializationOperationId !== complete.initializationOperationId ||
                    current.guard.initializationOwnerInstanceId !== complete.initializationOwnerInstanceId) {
                    throw new ProviderBindingError('GUARD_EXISTS', 'a different provider binding already exists');
                }
                return {ok: true, created: false, existing: true, sha256: current.sha256, bytes: current.bytes, revision: current.guard.revision};
            }
            const dir = path.dirname(this.#guardPath);
            const temp = writeTemp(dir, bytes);
            try {
                linkSync(temp, this.#guardPath);
                unlinkSync(temp);
            } catch (error) {
                try {
                    unlinkSync(temp);
                } catch {}
                if (error?.code === 'EEXIST') throw new ProviderBindingError('GUARD_EXISTS', 'guard publication conflict');
                throw error;
            }
            return {ok: true, created: true, sha256: sha256(bytes), bytes: bytes.length, revision: complete.revision};
        });
    }

    replace(binding = {}, {expectedRevision} = {}) {
        const complete = {...binding, schemaVersion: PROVIDER_BINDING_SCHEMA_VERSION};
        const {record} = validateProviderBinding(complete);
        const bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
        if (bytes.length > MAX_GUARD_BYTES) throw new ProviderBindingError('GUARD_OVERSIZE', 'guard exceeds 16 KiB');
        return this.#withCatalogLock(() => {
            const current = this.readGuard();
            if (!current.ok) throw new ProviderBindingError(current.code, 'existing guard is not readable');
            if (!current.exists) throw new ProviderBindingError('GUARD_MISSING', 'expected revision cannot be replaced without existing guard');
            if (current.guard.revision !== expectedRevision) {
                throw new ProviderBindingError('REVISION_CONFLICT', 'guard revision changed', {expectedRevision, actualRevision: current.guard.revision});
            }
            if (!Number.isSafeInteger(record.revision) || record.revision <= current.guard.revision) {
                throw new ProviderBindingError('INVALID_REVISION', 'replacement revision must advance');
            }
            const dir = path.dirname(this.#guardPath);
            const temp = writeTemp(dir, bytes);
            try {
                renameSync(temp, this.#guardPath);
            } catch (error) {
                try {
                    unlinkSync(temp);
                } catch {}
                throw error;
            }
            return {ok: true, created: false, replaced: true, sha256: sha256(bytes), bytes: bytes.length, revision: record.revision};
        });
    }
}

export function assessFreshInitialization({
    registry,
    operationId,
    ownerInstanceId,
    canonicalInventory,
    derivedIndex = {entries: []},
} = {}) {
    if (!registry || typeof registry.readGuard !== 'function') throw new ProviderBindingError('INVALID_ARGUMENT', 'registry is required');
    if (!operationId || !ownerInstanceId) throw new ProviderBindingError('INVALID_ARGUMENT', 'operationId and ownerInstanceId are required');
    if (!canonicalInventory || !['checked_empty', 'has_history', 'unavailable', 'unknown'].includes(canonicalInventory.status)) {
        return Object.freeze({allowed: false, fresh: false, reason: 'CANONICAL_INVENTORY_UNKNOWN'});
    }
    const guard = registry.readGuard();
    if (!guard.ok) {
        return Object.freeze({allowed: false, fresh: false, reason: guard.code, guardReadable: false});
    }
    if (guard.exists) {
        const own = guard.guard.initializationOperationId === operationId && guard.guard.initializationOwnerInstanceId === ownerInstanceId;
        if (own && guard.guard.revision === 1) {
            return Object.freeze({allowed: true, fresh: true, ownGuard: true, reason: null, guardRevision: guard.guard.revision});
        }
        return Object.freeze({allowed: false, fresh: false, ownGuard: own, reason: own ? 'OWN_OPERATION_NOT_FRESH' : 'PREVIOUS_BINDING_PRESENT'});
    }
    // Derived index is acceleration only: an empty derived index does not prove
    // absence of history/reservations.
    if (canonicalInventory.status !== 'checked_empty') {
        const reason = canonicalInventory.status === 'has_history' ? 'PREVIOUS_INTENT_OR_UNKNOWN_RESERVATIONS' : 'CANONICAL_INVENTORY_UNAVAILABLE';
        return Object.freeze({allowed: false, fresh: false, reason, derivedIndexIgnored: true});
    }
    if (Array.isArray(derivedIndex.entries) && derivedIndex.entries.length > 0) {
        return Object.freeze({allowed: false, fresh: false, reason: 'DERIVED_INDEX_HAS_REFS', derivedIndexIgnored: false});
    }
    return Object.freeze({allowed: true, fresh: true, ownGuard: false, reason: null});
}

export function prepareGuardPublication({registry, operationId, ownerInstanceId, canonicalInventory, derivedIndex} = {}) {
    const assessment = assessFreshInitialization({registry, operationId, ownerInstanceId, canonicalInventory, derivedIndex});
    return Object.freeze({
        prepared: assessment.fresh === true,
        operationId,
        ownerInstanceId,
        assessment,
        catalogLockAcquiredDuringPreparation: false,
    });
}

export function recheckGuardUnderProviderLock({registry, prepared, guardRevision} = {}) {
    if (!prepared?.prepared) return Object.freeze({ok: false, code: 'NOT_PREPARED'});
    const current = registry.readGuard();
    if (!current.ok) return Object.freeze({ok: false, code: current.code, revisionRecheck: true});
    if (guardRevision !== undefined && current.exists && current.guard.revision !== guardRevision) {
        return Object.freeze({ok: false, code: 'REVISION_CHANGED', expected: guardRevision, actual: current.guard.revision});
    }
    return Object.freeze({
        ok: true,
        revision: current.exists ? current.guard.revision : 0,
        catalogLockAcquired: false,
        revisionRecheck: true,
    });
}

export function listLocalLaunchRefs(events) {
    const refs = [];
    for (const item of events) {
        const event = item.event ?? item;
        const ref = item.ref ?? null;
        if (['launch_reservation', 'launch_attestation', 'provider_claim'].includes(event.type)) {
            refs.push({type: event.type, ref, runtimeId: event.payload?.runtimeId ?? null, generation: event.payload?.generation ?? null});
        }
    }
    return refs;
}

export function rebuildDerivedLocalLaunchIndex({storeRoot, scopeId, sessionId, events} = {}) {
    const refs = listLocalLaunchRefs(events);
    const dir = path.join(path.resolve(storeRoot), 'registry', 'derived');
    mkdirSync(dir, {recursive: true});
    const file = path.join(dir, 'local-launch-refs.json');
    const record = {schemaVersion: 1, scopeId: scopeId ?? null, sessionId: sessionId ?? null, entries: refs};
    const temp = writeTemp(dir, Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
    const before = existsSync(file) ? statSync(file).size : 0;
    renameSync(temp, file);
    return {ok: true, entries: refs.length, indexBytes: statSync(file).size, previousBytes: before, canonicalSource: 'journal-events'};
}
