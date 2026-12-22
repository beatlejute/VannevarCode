// Bounded large-data helpers: content-addressed blob publication/refs/GC,
// bounded paging reader with owning-container accounting, streaming current
// authority projection and aggregate Store byte accounting.

import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    renameSync,
    statSync,
    unlinkSync,
    writeSync,
} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';

export const BLOB_CEILING_BYTES = 64 * 1024 * 1024;
export const DEFAULT_PAGE_BYTES = 64 * 1024;
export const MAX_PAGE_BYTES = 1024 * 1024;
export const DEFAULT_TEMP_GRACE_MS = 60_000;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class StorageError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'StorageError';
        this.code = code;
        this.detail = detail;
    }
}

function safeId(value, label) {
    if (typeof value !== 'string' || !SAFE_ID.test(value)) {
        throw new StorageError('INVALID_ARGUMENT', `${label} must be a safe identifier`, {label});
    }
    return value;
}

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function atomicReplace(filePath, bytes) {
    mkdirSync(path.dirname(filePath), {recursive: true});
    const temp = `${filePath}.${randomUUID()}.tmp`;
    const fd = openSync(temp, 'wx');
    try {
        writeSync(fd, bytes);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    renameSync(temp, filePath);
}

export class BlobStore {
    #root;
    #maxBlobBytes;
    #hooks;

    constructor({rootDir, maxBlobBytes = BLOB_CEILING_BYTES, hooks} = {}) {
        if (typeof rootDir !== 'string' || !rootDir) throw new StorageError('INVALID_ARGUMENT', 'rootDir is required');
        this.#root = path.resolve(rootDir);
        this.#maxBlobBytes = maxBlobBytes;
        this.#hooks = hooks ?? null;
    }

    get objectsDir() {
        return path.join(this.#root, 'blobs', 'objects');
    }

    get refsDir() {
        return path.join(this.#root, 'blobs', 'refs');
    }

    get tempDir() {
        return path.join(this.#root, 'blobs', 'tmp');
    }

    publishBlob(bytes, {signal} = {}) {
        const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
        if (buffer.length > this.#maxBlobBytes) {
            return Object.freeze({ok: false, error: Object.freeze({code: 'BLOB_OVERSIZE', bytes: buffer.length})});
        }
        if (signal?.aborted) {
            return Object.freeze({ok: false, error: Object.freeze({code: 'CANCELLED', tempCleaned: true})});
        }
        const digest = sha256(buffer);
        const target = path.join(this.objectsDir, digest);
        mkdirSync(this.tempDir, {recursive: true});
        mkdirSync(this.objectsDir, {recursive: true});
        const temp = path.join(this.tempDir, `${randomUUID()}.tmp`);
        const fd = openSync(temp, 'wx');
        try {
            writeSync(fd, buffer);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        try {
            if (signal?.aborted) {
                unlinkSync(temp);
                return Object.freeze({ok: false, error: Object.freeze({code: 'CANCELLED', tempCleaned: true})});
            }
            if (this.#hooks?.beforeCommit) {
                const action = this.#hooks.beforeCommit({digest, tempPath: temp, size: buffer.length});
                if (action === 'cancel') {
                    unlinkSync(temp);
                    return Object.freeze({ok: false, error: Object.freeze({code: 'CANCELLED', tempCleaned: true})});
                }
            }
        } catch (error) {
            if (error?.code === 'CANCELLED' || error?.code === 'SIMULATED_CRASH') {
                // Crash preserves the flushed temp for recovery; cancellation cleans it.
                if (error.code === 'CANCELLED') {
                    try {
                        unlinkSync(temp);
                    } catch {}
                    return Object.freeze({ok: false, error: Object.freeze({code: 'CANCELLED', tempCleaned: true})});
                }
                throw new StorageError('SIMULATED_CRASH', 'crash after temp flush preserved temp file', {
                    tempRetained: true,
                    tempPath: temp,
                });
            }
            try {
                unlinkSync(temp);
            } catch {}
            throw error;
        }
        if (existsSync(target)) {
            try {
                unlinkSync(temp);
            } catch {}
            return Object.freeze({ok: true, value: {sha256: digest, created: false, existing: true, bytes: buffer.length}});
        }
        renameSync(temp, target);
        return Object.freeze({ok: true, value: {sha256: digest, created: true, existing: false, bytes: buffer.length}});
    }

    addReference({refId, sha256: digest, metadata} = {}) {
        safeId(refId, 'refId');
        if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
            throw new StorageError('INVALID_ARGUMENT', 'sha256 must be 64 hex characters');
        }
        if (!existsSync(path.join(this.objectsDir, digest))) {
            throw new StorageError('BLOB_MISSING', 'cannot reference a blob that is not published');
        }
        const record = {schemaVersion: 1, refId, sha256: digest, createdAt: new Date().toISOString(), metadata: metadata ?? null};
        atomicReplace(path.join(this.refsDir, `${refId}.json`), Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
        return Object.freeze({ok: true, refId, sha256: digest});
    }

    readReference(refId) {
        safeId(refId, 'refId');
        const file = path.join(this.refsDir, `${refId}.json`);
        if (!existsSync(file)) return null;
        return JSON.parse(readFileSync(file, 'utf8'));
    }

    readBlobRange(digest, {offset = 0, length = DEFAULT_PAGE_BYTES} = {}) {
        if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
            throw new StorageError('INVALID_ARGUMENT', 'invalid blob digest');
        }
        const size = Math.min(Math.max(0, length), MAX_PAGE_BYTES);
        const file = path.join(this.objectsDir, digest);
        if (!existsSync(file)) throw new StorageError('BLOB_MISSING', 'blob does not exist');
        const fd = openSync(file, 'r');
        try {
            const stat = statSync(file);
            if (offset < 0 || offset > stat.size) throw new StorageError('INVALID_ARGUMENT', 'offset out of range');
            const buffer = Buffer.allocUnsafe(Math.min(size, stat.size - offset));
            const read = readSync(fd, buffer, 0, buffer.length, offset);
            return Object.freeze({bytes: buffer.subarray(0, read), size: stat.size});
        } finally {
            closeSync(fd);
        }
    }

    listTempFiles() {
        if (!existsSync(this.tempDir)) return [];
        return readdirSync(this.tempDir).filter((name) => name.endsWith('.tmp'));
    }

    recoverTemps() {
        const temps = this.listTempFiles();
        return Object.freeze({temps, preserved: true, count: temps.length});
    }

    gc({now = Date.now(), tempGraceMs = DEFAULT_TEMP_GRACE_MS} = {}) {
        const referenced = new Set();
        if (existsSync(this.refsDir)) {
            for (const name of readdirSync(this.refsDir).filter((n) => n.endsWith('.json'))) {
                try {
                    const parsed = JSON.parse(readFileSync(path.join(this.refsDir, name), 'utf8'));
                    if (typeof parsed.sha256 === 'string') referenced.add(parsed.sha256);
                } catch {
                    // Corrupt reference is retained; not treated as unreferenced cleanup authority.
                }
            }
        }
        const removedBlobs = [];
        const retainedBlobs = [];
        if (existsSync(this.objectsDir)) {
            for (const name of readdirSync(this.objectsDir)) {
                const file = path.join(this.objectsDir, name);
                if (referenced.has(name)) retainedBlobs.push(name);
                else {
                    const age = now - statSync(file).mtimeMs;
                    if (age >= tempGraceMs) {
                        unlinkSync(file);
                        removedBlobs.push(name);
                    } else retainedBlobs.push(name);
                }
            }
        }
        const removedTemps = [];
        const retainedTemps = [];
        if (existsSync(this.tempDir)) {
            for (const name of readdirSync(this.tempDir)) {
                const file = path.join(this.tempDir, name);
                const age = now - statSync(file).mtimeMs;
                if (age >= tempGraceMs) {
                    unlinkSync(file);
                    removedTemps.push(name);
                } else retainedTemps.push(name);
            }
        }
        return {referenced: referenced.size, retainedBlobs, removedBlobs, removedTemps, retainedTemps};
    }
}

export function projectCurrentAuthority(events, {currentOwnerEpoch, currentOwnerId} = {}) {
    if (!Number.isSafeInteger(currentOwnerEpoch)) throw new StorageError('INVALID_ARGUMENT', 'currentOwnerEpoch is required');
    const active = new Map();
    let historicalIgnored = 0;
    let maxResidentEntries = 0;
    let historicalRefsMaterialized = 0;
    const isCurrent = (event) => event.ownerEpoch === currentOwnerEpoch && (currentOwnerId === undefined || event.ownerId === currentOwnerId);
    for (const event of events) {
        if (!isCurrent(event)) {
            historicalIgnored += 1;
            continue;
        }
        const payload = event.payload ?? {};
        if (event.type === 'owner_acquired') {
            active.set('owner', {kind: 'owner', ownerId: currentOwnerId ?? payload.ownerInstanceId ?? 'current', ownerEpoch: currentOwnerEpoch});
        } else if (event.type === 'tool_intent') {
            const operationId = payload.operationId;
            if (typeof operationId === 'string') active.set(`intent:${operationId}`, {kind: 'tool_intent', operationId, state: 'pending'});
        } else if (event.type === 'tool_outcome') {
            const operationId = payload.operationId;
            if (typeof operationId === 'string') {
                active.delete(`intent:${operationId}`);
                active.set(`outcome:${operationId}`, {kind: 'tool_outcome', operationId, state: 'settled'});
            }
        } else if (event.type === 'delivery_receipt') {
            const attemptId = payload.attemptId;
            if (typeof attemptId === 'string') active.set(`attempt:${attemptId}`, {kind: 'delivery_receipt', attemptId, state: 'delivered'});
        } else if (event.type === 'runtime_finished') {
            const runtimeId = payload.runtimeId;
            if (typeof runtimeId === 'string') active.delete(`runtime:${runtimeId}`);
        } else if (event.type === 'runtime_started') {
            const runtimeId = payload.runtimeId;
            if (typeof runtimeId === 'string') active.set(`runtime:${runtimeId}`, {kind: 'runtime', runtimeId, state: 'active'});
        }
        if (active.size > maxResidentEntries) maxResidentEntries = active.size;
    }
    return Object.freeze({
        currentOwnerEpoch,
        currentOwnerId: currentOwnerId ?? null,
        authorityEntries: [...active.values()],
        historicalIgnored,
        historicalRefsMaterialized,
        maxResidentEntries,
    });
}

export class BoundedPageReader {
    #filePath;
    #maxPageBytes;
    #pageSize;
    #openHandles = 0;
    #activeBuffers = 0;
    #activeBytes = 0;
    #maxResidentBytes = 0;
    #maxOwningBuffers = 0;

    constructor({filePath, pageSize = DEFAULT_PAGE_BYTES, maxPageBytes = MAX_PAGE_BYTES} = {}) {
        if (typeof filePath !== 'string' || !filePath) throw new StorageError('INVALID_ARGUMENT', 'filePath is required');
        this.#filePath = filePath;
        this.#pageSize = Math.min(Math.max(1, pageSize), maxPageBytes);
        this.#maxPageBytes = maxPageBytes;
    }

    get owningSet() {
        return Object.freeze({
            openHandles: this.#openHandles,
            activeBuffers: this.#activeBuffers,
            activeBytes: this.#activeBytes,
            maxResidentBytes: this.#maxResidentBytes,
            maxOwningBuffers: this.#maxOwningBuffers,
        });
    }

    stream({pageSize = this.#pageSize, signal, onPage, maxPages} = {}) {
        const size = Math.min(Math.max(1, pageSize), this.#maxPageBytes);
        const fd = openSync(this.#filePath, 'r');
        this.#openHandles += 1;
        this.#activeBuffers += 1;
        this.#activeBytes += size;
        this.#maxResidentBytes = Math.max(this.#maxResidentBytes, size);
        this.#maxOwningBuffers = Math.max(this.#maxOwningBuffers, 1);
        let pagesRead = 0;
        let bytesRead = 0;
        try {
            const stat = statSync(this.#filePath);
            let offset = 0;
            while (offset < stat.size) {
                if (signal?.aborted) {
                    return Object.freeze({
                        ok: false,
                        code: 'CANCELLED',
                        pagesRead,
                        bytesRead,
                        owningSet: this.owningSet,
                        handleClosed: false,
                    });
                }
                if (maxPages !== undefined && pagesRead >= maxPages) break;
                const toRead = Math.min(size, stat.size - offset);
                const buffer = Buffer.allocUnsafe(size);
                const read = readSync(fd, buffer, 0, toRead, offset);
                if (read <= 0) break;
                pagesRead += 1;
                bytesRead += read;
                if (typeof onPage === 'function') onPage({offset, bytes: buffer.subarray(0, read)});
                offset += read;
            }
            return Object.freeze({
                ok: true,
                pagesRead,
                bytesRead,
                owningSet: this.owningSet,
            });
        } finally {
            this.#activeBuffers -= 1;
            this.#activeBytes -= size;
            this.#openHandles -= 1;
            closeSync(fd);
        }
    }

    cancelledResult(pagesRead, bytesRead) {
        return Object.freeze({ok: false, code: 'CANCELLED', pagesRead, bytesRead, owningSet: this.owningSet});
    }
}

export function measureStoreBytes(rootDir) {
    if (typeof rootDir !== 'string' || !rootDir) throw new StorageError('INVALID_ARGUMENT', 'rootDir is required');
    const root = path.resolve(rootDir);
    const categories = {sessions: 0, tombstones: 0, blobs: 0, claims: 0, receipts: 0, other: 0};
    const files = [];
    function walk(dir, rel) {
        if (!existsSync(dir)) return;
        for (const entry of readdirSync(dir, {withFileTypes: true})) {
            const childRel = rel ? `${rel}/${entry.name}` : entry.name;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full, childRel);
            else {
                const bytes = statSync(full).size;
                files.push({relativePath: childRel, bytes});
                if (childRel.startsWith('scopes/') || childRel.startsWith('sessions/')) categories.sessions += bytes;
                else if (childRel.startsWith('tombstones/')) categories.tombstones += bytes;
                else if (childRel.startsWith('blobs/')) categories.blobs += bytes;
                else if (childRel.startsWith('claims/')) categories.claims += bytes;
                else if (childRel.startsWith('receipts/') || childRel.startsWith('acks/')) categories.receipts += bytes;
                else categories.other += bytes;
            }
        }
    }
    walk(root, '');
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    return Object.freeze({
        totalBytes,
        categories: Object.freeze({...categories}),
        fileCount: files.length,
        files: Object.freeze(files),
        includesRetainedTerminalArtifacts: true,
    });
}
