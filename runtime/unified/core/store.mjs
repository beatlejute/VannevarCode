// Minimal canonical session Store for M1: framed journal chunks, a writer
// lifetime lock, schema guard and bounded replay/paging. It never falls back
// to a fixture lock or rewrites unknown/corrupt data.

import {randomUUID} from 'node:crypto';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {
    CONTRACT_SCHEMA_VERSION,
    STORAGE_SCHEMA_VERSION,
    ValidationError,
    validateCanonicalEvent,
} from '../contracts/index.mjs';
import {
    JournalChunkWriter,
    JournalError,
    chunkFileName,
    decodeJournalChain,
    makeChunkStartEvent,
} from './journal.mjs';
import {getWinLocksProvider} from '../services/win-locks.mjs';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CHUNK_NAME = /^(\d{10})\.vcj$/;
const MAX_PAGE_SIZE = 200;
const MAX_TAB_BINDING_BYTES = 4096;
const LOCK_FILE_NAME = 'session.lock';
const META_FILE_NAME = 'meta.json';

export class StoreError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'StoreError';
        this.code = code;
        this.detail = detail;
    }
}

function validateId(id, label) {
    if (typeof id !== 'string' || !SAFE_ID.test(id)) {
        throw new StoreError('INVALID_ARGUMENT', `${label} must be a safe identifier`, {label});
    }
    return id;
}

function sessionPaths(root, workspaceScopeId, logicalSessionId) {
    if (typeof root !== 'string' || root.length === 0) {
        throw new StoreError('INVALID_ARGUMENT', 'root must be a non-empty path');
    }
    const safeRoot = path.resolve(root);
    const dir = path.join(safeRoot, 'scopes', workspaceScopeId, 'sessions', logicalSessionId);
    return {
        root: safeRoot,
        dir,
        lock: path.join(dir, LOCK_FILE_NAME),
        meta: path.join(dir, META_FILE_NAME),
    };
}

function validateMeta(meta, expected) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        throw new StoreError('METADATA_INVALID', 'session metadata must be an object');
    }
    if (!Number.isSafeInteger(meta.storageSchemaVersion)) {
        throw new StoreError('METADATA_INVALID', 'storageSchemaVersion is missing');
    }
    if (meta.storageSchemaVersion > STORAGE_SCHEMA_VERSION) {
        throw new StoreError('UNKNOWN_NEWER_SCHEMA', `storage schema ${meta.storageSchemaVersion} is newer than supported`, {
            observed: meta.storageSchemaVersion,
            supported: STORAGE_SCHEMA_VERSION,
        });
    }
    if (meta.storageSchemaVersion !== STORAGE_SCHEMA_VERSION) {
        throw new StoreError('UNSUPPORTED_SCHEMA', `storage schema ${meta.storageSchemaVersion} is not supported`);
    }
    if (typeof meta.journalId !== 'string' || !meta.journalId) {
        throw new StoreError('METADATA_INVALID', 'journalId is missing');
    }
    if (typeof meta.journalGenerationId !== 'string' || !meta.journalGenerationId) {
        throw new StoreError('METADATA_INVALID', 'journalGenerationId is missing');
    }
    if (meta.genesisIndex !== 0) throw new StoreError('METADATA_INVALID', 'genesisIndex must be 0');
    if (!Number.isSafeInteger(meta.activeChunkIndex) || meta.activeChunkIndex < 0) {
        throw new StoreError('METADATA_INVALID', 'activeChunkIndex is invalid');
    }
    if (meta.workspaceScopeId !== expected.workspaceScopeId || meta.logicalSessionId !== expected.logicalSessionId) {
        throw new StoreError('METADATA_INVALID', 'session metadata does not match requested session');
    }
    if (meta.tabBinding !== undefined && meta.tabBinding !== null) {
        validateTabBinding(meta.tabBinding);
    }
    return meta;
}

function validateTabBinding(binding) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
        throw new StoreError('INVALID_TAB_BINDING', 'tab binding must be an object');
    }
    if (typeof binding.logicalTabId !== 'string' || binding.logicalTabId.length === 0) {
        throw new StoreError('INVALID_TAB_BINDING', 'logicalTabId is required');
    }
    const bytes = Buffer.byteLength(JSON.stringify(binding), 'utf8');
    if (bytes > MAX_TAB_BINDING_BYTES) {
        throw new StoreError('INVALID_TAB_BINDING', 'tab binding is too large', {bytes});
    }
    return binding;
}

async function writeDurableFile(filePath, bytes) {
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    let handle;
    try {
        handle = await fs.open(tempPath, 'wx');
        let written = 0;
        while (written < bytes.length) {
            const result = await handle.write(bytes, written, bytes.length - written, written);
            if (!result.bytesWritten) throw new StoreError('WRITE_FAILED', 'short write while publishing metadata');
            written += result.bytesWritten;
        }
        await handle.sync();
        await handle.close();
        handle = null;
        await fs.rename(tempPath, filePath);
    } catch (error) {
        if (handle) await handle.close().catch(() => {});
        await fs.unlink(tempPath).catch(() => {});
        if (error instanceof StoreError) throw error;
        throw new StoreError('PUBLICATION_FAILED', 'failed to publish metadata atomically', {
            reason: error?.code || error?.message,
        });
    }
}

function metaBytes(meta) {
    return Buffer.from(`${JSON.stringify(meta)}\n`, 'utf8');
}

async function readMeta(metaPath, expected) {
    let raw;
    try {
        raw = await fs.readFile(metaPath, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return {exists: false, meta: null};
        throw new StoreError('METADATA_UNREADABLE', 'cannot read session metadata', {reason: error?.code});
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new StoreError('METADATA_INVALID', 'session metadata is not valid JSON');
    }
    return {exists: true, meta: validateMeta(parsed, expected)};
}

async function readChunks(dir, meta) {
    let names;
    try {
        names = await fs.readdir(dir);
    } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
    }
    const chunks = [];
    for (const name of names) {
        const match = CHUNK_NAME.exec(name);
        if (!match) continue;
        const bytes = await fs.readFile(path.join(dir, name));
        chunks.push({index: Number(match[1]), name, bytes});
    }
    chunks.sort((a, b) => a.index - b.index);
    return chunks;
}

function resolveLockProvider(providerOption) {
    if (providerOption && providerOption.ok === false) return providerOption;
    if (providerOption && typeof providerOption.openSessionLock === 'function') {
        return {ok: true, provider: providerOption};
    }
    if (providerOption === undefined) return getWinLocksProvider();
    if (providerOption === null) {
        return {
            ok: false,
            error: {code: 'PROVIDER_UNAVAILABLE', reason: 'NO_PROVIDER'},
        };
    }
    return {
        ok: false,
        error: {code: 'PROVIDER_UNAVAILABLE', reason: 'INVALID_PROVIDER'},
    };
}

export class SessionStore {
    #nextSeq;
    #events;
    #writer;
    #lock;
    #closed = false;
    #metaPath;
    #tabBinding;

    constructor(fields) {
        this.mode = fields.mode;
        this.writable = fields.mode === 'read-write';
        this.workspaceScopeId = fields.workspaceScopeId;
        this.logicalSessionId = fields.logicalSessionId;
        this.journalId = fields.meta.journalId;
        this.journalGenerationId = fields.meta.journalGenerationId;
        this.diagnosis = fields.diagnosis ?? null;
        this.#metaPath = fields.metaPath;
        this.#tabBinding = fields.meta.tabBinding ?? null;
        this.#events = fields.events;
        this.#nextSeq = fields.nextSeq;
        this.#writer = fields.writer ?? null;
        this.#lock = fields.lock ?? null;
        this.ownerEpoch = fields.ownerEpoch;
        this._meta = fields.meta;
    }

    get tabBinding() {
        return this.#tabBinding;
    }

    get nextSeq() {
        return this.#nextSeq;
    }

    get closed() {
        return this.#closed;
    }

    refFor(event) {
        return Object.freeze({
            journalId: this.journalId,
            journalGenerationId: this.journalGenerationId,
            seq: event.seq,
        });
    }

    async append(events) {
        if (!this.writable) throw new StoreError('STORE_READ_ONLY', 'store is not writable');
        if (this.#closed) throw new StoreError('STORE_CLOSED', 'store is closed');
        if (!Array.isArray(events) || events.length === 0) {
            throw new StoreError('INVALID_ARGUMENT', 'append requires a non-empty event array');
        }
        const now = new Date().toISOString();
        const normalized = [];
        let seq = this.#nextSeq;
        events.forEach((input, i) => {
            if (!input || typeof input !== 'object' || Array.isArray(input)) {
                throw new StoreError('INVALID_EVENT', `events[${i}] must be an object`);
            }
            const event = {
                ...input,
                schemaVersion: input.schemaVersion ?? CONTRACT_SCHEMA_VERSION,
                workspaceScopeId: input.workspaceScopeId ?? this.workspaceScopeId,
                logicalSessionId: input.logicalSessionId ?? this.logicalSessionId,
                ownerEpoch: input.ownerEpoch ?? this.ownerEpoch,
                seq: input.seq ?? seq,
                timestamp: input.timestamp ?? now,
                correlationId: input.correlationId ?? randomUUID(),
            };
            if (event.workspaceScopeId !== this.workspaceScopeId || event.logicalSessionId !== this.logicalSessionId) {
                throw new StoreError('EVENT_BINDING_MISMATCH', `events[${i}] targets another session`);
            }
            if (event.ownerEpoch !== this.ownerEpoch) {
                throw new StoreError('OWNER_EPOCH_MISMATCH', `events[${i}].ownerEpoch does not match writer epoch`);
            }
            if (event.seq !== seq) {
                throw new StoreError('EVENT_SEQ_MISMATCH', `events[${i}].seq must be ${seq}`);
            }
            try {
                validateCanonicalEvent(event);
            } catch (error) {
                if (error instanceof ValidationError) {
                    throw new StoreError('EVENT_SCHEMA_INVALID', error.message, {path: error.path});
                }
                throw error;
            }
            normalized.push(event);
            seq++;
        });
        try {
            await this.#writer.appendFrame(normalized);
        } catch (error) {
            if (error instanceof JournalError) throw error;
            throw new StoreError('WRITE_FAILED', 'journal append failed', {reason: error?.message});
        }
        this.#events.push(...normalized);
        this.#nextSeq = seq;
        this._meta = {...this._meta, activeChunkIndex: 0};
        return normalized.map((event) => this.refFor(event));
    }

    readPage({afterSeq = 0, limit = 100} = {}) {
        if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
            throw new StoreError('INVALID_ARGUMENT', 'afterSeq must be a non-negative integer');
        }
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
            throw new StoreError('INVALID_ARGUMENT', `limit must be 1..${MAX_PAGE_SIZE}`);
        }
        const remaining = this.#events.filter((event) => event.seq > afterSeq);
        const page = remaining.slice(0, limit);
        const hasMore = remaining.length > page.length;
        const lastSeq = page.length ? page[page.length - 1].seq : afterSeq;
        return Object.freeze({
            events: page.map((event) => Object.freeze({event, ref: this.refFor(event)})),
            hasMore,
            nextCursor: hasMore
                ? Object.freeze({
                      journalId: this.journalId,
                      journalGenerationId: this.journalGenerationId,
                      afterSeq: lastSeq,
                  })
                : null,
        });
    }

    allEvents() {
        return this.#events.map((event) => Object.freeze({event, ref: this.refFor(event)}));
    }

    async setTabBinding(binding) {
        if (!this.writable) throw new StoreError('STORE_READ_ONLY', 'store is not writable');
        if (this.#closed) throw new StoreError('STORE_CLOSED', 'store is closed');
        const safe = validateTabBinding(binding);
        const nextMeta = {...this._meta, tabBinding: safe};
        await writeDurableFile(this.#metaPath, metaBytes(nextMeta));
        this._meta = nextMeta;
        this.#tabBinding = safe;
        return safe;
    }

    async close() {
        if (this.#closed) return;
        this.#closed = true;
        try {
            if (this.#writer) await this.#writer.close();
        } finally {
            if (this.#lock) {
                try {
                    this.#lock.release();
                } catch {
                    // The OS releases the lock on handle close/process exit regardless.
                }
            }
        }
    }
}

export async function openSessionStore({
    root,
    workspaceScopeId,
    logicalSessionId,
    writable = false,
    provider,
    writerHooks,
} = {}) {
    validateId(workspaceScopeId, 'workspaceScopeId');
    validateId(logicalSessionId, 'logicalSessionId');
    const paths = sessionPaths(root, workspaceScopeId, logicalSessionId);
    const expected = {workspaceScopeId, logicalSessionId};

    if (!writable) {
        return openReadOnly(paths, expected, 'READ_ONLY_REQUESTED');
    }

    const loadedProvider = resolveLockProvider(provider);
    if (!loadedProvider.ok) {
        return Object.freeze({
            ok: false,
            error: Object.freeze({
                code: 'PROVIDER_UNAVAILABLE',
                reason: loadedProvider.error?.reason || loadedProvider.error?.code || 'UNAVAILABLE',
                detail: loadedProvider.error,
            }),
        });
    }
    const lockProvider = loadedProvider.provider;
    try {
        await fs.mkdir(paths.dir, {recursive: true});
    } catch (error) {
        return Object.freeze({
            ok: false,
            error: Object.freeze({code: 'STORE_IO_ERROR', reason: error?.code || error?.message}),
        });
    }
    let lock;
    try {
        lock = lockProvider.openSessionLock(paths.lock, {create: true});
    } catch (error) {
        if (error?.code === 'RESOURCE_BUSY') {
            return Object.freeze({
                ok: false,
                error: Object.freeze({
                    code: 'RESOURCE_BUSY',
                    reason: 'SESSION_LOCK_BUSY',
                    canOpenReadOnly: true,
                    detail: error.detail ?? null,
                }),
            });
        }
        return Object.freeze({
            ok: false,
            error: Object.freeze({
                code: error?.code || 'LOCK_FAILED',
                reason: error?.message || 'lock acquisition failed',
                detail: error?.detail ?? null,
            }),
        });
    }

    const releaseLock = () => {
        try {
            lock.release();
        } catch {
            // best effort; process exit releases OS lock
        }
    };

    try {
        let resumed;
        try {
            resumed = await readMeta(paths.meta, expected);
        } catch (error) {
            releaseLock();
            if (error instanceof StoreError && error.code === 'UNKNOWN_NEWER_SCHEMA') {
                const readOnly = await openReadOnly(paths, expected, error.code, error.detail);
                return readOnly;
            }
            if (error instanceof StoreError && error.code === 'METADATA_INVALID') {
                const readOnly = await openReadOnly(paths, expected, error.code);
                return readOnly;
            }
            return Object.freeze({ok: false, error: Object.freeze({code: error?.code || 'METADATA_ERROR', reason: error?.message})});
        }

        if (!resumed.exists) {
            let existingEntries = [];
            try {
                existingEntries = await fs.readdir(paths.dir);
            } catch {}
            if (existingEntries.some((name) => CHUNK_NAME.test(name))) {
                releaseLock();
                return Object.freeze({
                    ok: false,
                    error: Object.freeze({
                        code: 'METADATA_MISSING',
                        reason: 'journal chunks exist without trusted metadata; original is not converted to writable',
                    }),
                });
            }
            return await createNewSession(paths, expected, lock, releaseLock, writerHooks);
        }
        return await resumeSession(paths, expected, resumed.meta, lock, releaseLock, writerHooks);
    } catch (error) {
        releaseLock();
        if (error instanceof StoreError) {
            return Object.freeze({ok: false, error: Object.freeze({code: error.code, reason: error.message, detail: error.detail})});
        }
        if (error?.code) {
            return Object.freeze({ok: false, error: Object.freeze({code: error.code, reason: error?.message || 'open failed'})});
        }
        return Object.freeze({ok: false, error: Object.freeze({code: 'STORE_OPEN_FAILED', reason: error?.message || 'unknown'})});
    }
}

async function openReadOnly(paths, expected, reason, detail = null) {
    let metaResult;
    try {
        metaResult = await readMeta(paths.meta, expected);
    } catch (error) {
        if (error instanceof StoreError && error.code === 'UNKNOWN_NEWER_SCHEMA') {
            // Unknown newer schema is readable only as an opaque store: return a
            // typed read-only diagnosis without attempting to decode unknown bytes.
            let rawMeta = null;
            try {
                rawMeta = JSON.parse(await fs.readFile(paths.meta, 'utf8'));
            } catch {
                // diagnosed below
            }
            if (rawMeta && typeof rawMeta.journalId === 'string' && typeof rawMeta.journalGenerationId === 'string') {
                return Object.freeze({
                    ok: true,
                    mode: 'read-only',
                    store: new SessionStore({
                        mode: 'read-only',
                        workspaceScopeId: expected.workspaceScopeId,
                        logicalSessionId: expected.logicalSessionId,
                        meta: {
                            ...rawMeta,
                            storageSchemaVersion: STORAGE_SCHEMA_VERSION,
                            genesisIndex: 0,
                            activeChunkIndex: rawMeta.activeChunkIndex ?? 0,
                            tabBinding: rawMeta.tabBinding ?? null,
                        },
                        metaPath: paths.meta,
                        events: [],
                        nextSeq: 1,
                        ownerEpoch: 0,
                        diagnosis: {code: 'UNKNOWN_NEWER_SCHEMA', observed: error.detail?.observed ?? null},
                    }),
                    diagnosis: {code: 'UNKNOWN_NEWER_SCHEMA', observed: error.detail?.observed ?? null},
                });
            }
        }
        if (error instanceof StoreError && error.code === 'METADATA_INVALID') {
            return Object.freeze({
                ok: false,
                error: Object.freeze({code: 'METADATA_INVALID', reason: error.message, detail: error.detail}),
            });
        }
        if (!(error instanceof StoreError)) {
            return Object.freeze({ok: false, error: Object.freeze({code: 'STORE_IO_ERROR', reason: error?.message})});
        }
        return Object.freeze({ok: false, error: Object.freeze({code: error.code, reason: error.message})});
    }
    if (!metaResult.exists) {
        let existingEntries = [];
        try {
            existingEntries = await fs.readdir(paths.dir);
        } catch {}
        if (existingEntries.some((name) => CHUNK_NAME.test(name))) {
            return Object.freeze({
                ok: false,
                error: Object.freeze({
                    code: 'METADATA_MISSING',
                    reason: 'journal chunks exist without trusted metadata',
                }),
            });
        }
        return Object.freeze({
            ok: false,
            error: Object.freeze({code: 'SESSION_NOT_FOUND', reason: 'session metadata does not exist'}),
        });
    }
    const meta = metaResult.meta;
    const chunks = await readChunks(paths.dir, meta);
    if (chunks.length === 0) {
        return Object.freeze({ok: true, mode: 'read-only', diagnosis: {code: 'MISSING_CHUNK', detail: null}, store: emptyStore(paths, expected, meta, reason, detail)});
    }
    let chain;
    try {
        chain = decodeJournalChain(chunks, {
            journalId: meta.journalId,
            journalGenerationId: meta.journalGenerationId,
            genesisIndex: 0,
            activeChunkIndex: meta.activeChunkIndex,
        }, {
            mode: 'reader',
            expectedSessionId: expected.logicalSessionId,
        });
    } catch (error) {
        if (error instanceof JournalError) {
            return Object.freeze({ok: true, mode: 'read-only', diagnosis: {code: error.code}, store: emptyStore(paths, expected, meta, reason, detail)});
        }
        throw error;
    }
    const diagnosis = chain.status === 'complete'
        ? (reason && reason !== 'READ_ONLY_REQUESTED' ? {code: reason, detail} : null)
        : {code: chain.status === 'torn_tail' ? 'TORN_TAIL' : chain.error?.code || 'QUARANTINED', detail: chain.error ?? chain.tornTail};
    const lastEpoch = chain.events.reduce((max, event) => Math.max(max, event.ownerEpoch ?? 0), 0);
    const store = new SessionStore({
        mode: 'read-only',
        workspaceScopeId: expected.workspaceScopeId,
        logicalSessionId: expected.logicalSessionId,
        meta,
        metaPath: paths.meta,
        events: chain.events,
        nextSeq: chain.nextSeq,
        ownerEpoch: lastEpoch,
        diagnosis,
    });
    return Object.freeze({ok: true, mode: 'read-only', diagnosis, store});
}

function emptyStore(paths, expected, meta, reason, detail) {
    const lastEpoch = 0;
    return new SessionStore({
        mode: 'read-only',
        workspaceScopeId: expected.workspaceScopeId,
        logicalSessionId: expected.logicalSessionId,
        meta,
        metaPath: paths.meta,
        events: [],
        nextSeq: 1,
        ownerEpoch: lastEpoch,
        diagnosis: reason ? {code: reason, detail} : null,
    });
}

async function createNewSession(paths, expected, lock, releaseLock, writerHooks) {
    const journalId = randomUUID();
    const journalGenerationId = randomUUID();
    const chunkPath = path.join(paths.dir, chunkFileName(0));
    const meta = {
        storageSchemaVersion: STORAGE_SCHEMA_VERSION,
        journalId,
        journalGenerationId,
        genesisIndex: 0,
        activeChunkIndex: 0,
        workspaceScopeId: expected.workspaceScopeId,
        logicalSessionId: expected.logicalSessionId,
        tabBinding: null,
    };
    let writer;
    let start;
    let createdChunk = false;
    try {
        writer = await JournalChunkWriter.create(chunkPath, writerHooks);
        createdChunk = true;
        start = makeChunkStartEvent({
            workspaceScopeId: expected.workspaceScopeId,
            logicalSessionId: expected.logicalSessionId,
            ownerEpoch: 1,
            journalGenerationId,
            chunkIndex: 0,
            firstSeq: 1,
            previousChunk: null,
        });
        await writer.appendFrame([start]);
    } catch (error) {
        if (writer) await writer.close().catch(() => {});
        releaseLock();
        if (createdChunk) await fs.unlink(chunkPath).catch(() => {});
        throw error;
    }
    try {
        await writeDurableFile(paths.meta, metaBytes(meta));
    } catch (error) {
        await writer.close().catch(() => {});
        releaseLock();
        await fs.unlink(chunkPath).catch(() => {});
        return Object.freeze({ok: false, error: Object.freeze({code: 'PUBLICATION_FAILED', reason: error.message})});
    }
    const ownerInstanceId = randomUUID();
    const ownerEvent = {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        type: 'owner_acquired',
        workspaceScopeId: expected.workspaceScopeId,
        logicalSessionId: expected.logicalSessionId,
        seq: 2,
        ownerEpoch: 1,
        purpose: 'system',
        visibility: 'internal',
        timestamp: new Date().toISOString(),
        correlationId: randomUUID(),
        contentPolicy: 'reference',
        payload: {ownerEpoch: 1, ownerInstanceId, acquiredAt: new Date().toISOString()},
    };
    try {
        await writer.appendFrame([ownerEvent]);
    } catch (error) {
        await writer.close().catch(() => {});
        releaseLock();
        return Object.freeze({ok: false, error: Object.freeze({code: 'WRITE_FAILED', reason: error.message})});
    }
    const events = [{...start}, ownerEvent];
    const store = new SessionStore({
        mode: 'read-write',
        workspaceScopeId: expected.workspaceScopeId,
        logicalSessionId: expected.logicalSessionId,
        meta,
        metaPath: paths.meta,
        events,
        nextSeq: 3,
        ownerEpoch: 1,
        writer,
        lock,
    });
    return Object.freeze({ok: true, mode: 'read-write', store});
}

async function resumeSession(paths, expected, meta, lock, releaseLock, writerHooks) {
    const chunks = await readChunks(paths.dir, meta);
    let chain;
    try {
        chain = decodeJournalChain(
            chunks,
            {
                journalId: meta.journalId,
                journalGenerationId: meta.journalGenerationId,
                genesisIndex: 0,
                activeChunkIndex: meta.activeChunkIndex,
            },
            {mode: 'writer', expectedSessionId: expected.logicalSessionId},
        );
    } catch (error) {
        releaseLock();
        const readOnly = await openReadOnly(paths, expected, error instanceof JournalError ? error.code : 'METADATA_INVALID');
        if (readOnly.ok) return readOnly;
        throw error;
    }
    if (chain.status !== 'complete') {
        releaseLock();
        const readOnly = await openReadOnly(paths, expected, chain.error?.code || 'QUARANTINED', chain.error ?? chain.tornTail);
        if (readOnly.ok) return readOnly;
        throw new StoreError('JOURNAL_QUARANTINED', 'journal is not writable');
    }
    const lastOffset = chain.lastValidOffset;
    for (const chunk of chunks) {
        if (chunk.index === meta.activeChunkIndex && chunk.bytes.length !== lastOffset) {
            releaseLock();
            return openReadOnly(paths, expected, 'QUARANTINED', {code: 'JOURNAL_TAIL', lastValidOffset: lastOffset});
        }
    }
    let writer;
    try {
        writer = await JournalChunkWriter.openExisting(path.join(paths.dir, chunkFileName(meta.activeChunkIndex)), writerHooks);
    } catch (error) {
        releaseLock();
        return Object.freeze({ok: false, error: Object.freeze({code: error?.code || 'WRITER_OPEN_FAILED', reason: error?.message})});
    }
    const previousEpoch = chain.events.reduce((max, event) => Math.max(max, event.ownerEpoch ?? 0), 0);
    const ownerEpoch = previousEpoch + 1;
    const lastSeq = chain.nextSeq - 1;
    const ownerInstanceId = randomUUID();
    const ownerEvent = {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        type: 'owner_acquired',
        workspaceScopeId: expected.workspaceScopeId,
        logicalSessionId: expected.logicalSessionId,
        seq: lastSeq + 1,
        ownerEpoch,
        purpose: 'system',
        visibility: 'internal',
        timestamp: new Date().toISOString(),
        correlationId: randomUUID(),
        contentPolicy: 'reference',
        payload: {ownerEpoch, ownerInstanceId, acquiredAt: new Date().toISOString()},
    };
    try {
        await writer.appendFrame([ownerEvent]);
    } catch (error) {
        await writer.close().catch(() => {});
        releaseLock();
        return Object.freeze({ok: false, error: Object.freeze({code: 'WRITE_FAILED', reason: error.message})});
    }
    const events = [...chain.events, ownerEvent];
    const store = new SessionStore({
        mode: 'read-write',
        workspaceScopeId: expected.workspaceScopeId,
        logicalSessionId: expected.logicalSessionId,
        meta,
        metaPath: paths.meta,
        events,
        nextSeq: lastSeq + 2,
        ownerEpoch,
        writer,
        lock,
    });
    return Object.freeze({ok: true, mode: 'read-write', store});
}
