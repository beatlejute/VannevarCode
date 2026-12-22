// Framed canonical journal: exact binary format, anchored chunk genesis and a
// serialized single-buffer append queue. Integrity checks never resynchronise
// by scanning for magic bytes and never reconstruct missing metadata.

import {createHash, randomUUID} from 'node:crypto';
import {promises as fs} from 'node:fs';
import {
    JOURNAL_FORMAT_VERSION,
    MAX_FRAME_BYTES,
    MAX_FRAME_PAYLOAD_BYTES,
    ValidationError,
    validateCanonicalEvent,
    validateJournalChunkStartedPayload,
} from '../contracts/index.mjs';

const FILE_MAGIC = Buffer.from('VCJNL001', 'ascii');
const FRAME_MAGIC = Buffer.from('VCF1', 'ascii');
export const FILE_HEADER_BYTES = 48;
export const FRAME_HEADER_BYTES = 48;
export const FRAME_TRAILER_BYTES = 32;
export const FRAME_OVERHEAD_BYTES = FRAME_HEADER_BYTES + FRAME_TRAILER_BYTES;
export const CHUNK_FILE_WIDTH = 10;

export class JournalError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'JournalError';
        this.code = code;
        this.detail = detail;
    }
}

export function chunkFileName(index) {
    if (!Number.isSafeInteger(index) || index < 0) {
        throw new JournalError('INVALID_CHUNK_INDEX', `chunk index must be a non-negative integer`);
    }
    return `${String(index).padStart(CHUNK_FILE_WIDTH, '0')}.vcj`;
}

export function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function sha256Raw(bytes) {
    return createHash('sha256').update(bytes).digest();
}

export function encodeFileHeader() {
    const header = Buffer.alloc(FILE_HEADER_BYTES, 0);
    FILE_MAGIC.copy(header, 0);
    header.writeUInt16LE(JOURNAL_FORMAT_VERSION, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt32LE(FILE_HEADER_BYTES, 12);
    sha256Raw(header.subarray(0, 16)).copy(header, 16);
    return header;
}

export function parseFileHeader(bytes, offset = 0) {
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
        throw new JournalError('INVALID_ARGUMENT', 'journal bytes must be a Buffer or Uint8Array');
    }
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (buffer.length - offset < FILE_HEADER_BYTES) {
        throw new JournalError('TRUNCATED_FILE_HEADER', 'file header is shorter than 48 bytes', {
            available: Math.max(0, buffer.length - offset),
        });
    }
    const header = buffer.subarray(offset, offset + FILE_HEADER_BYTES);
    if (!header.subarray(0, 8).equals(FILE_MAGIC)) {
        throw new JournalError('INVALID_FILE_MAGIC', 'journal file magic does not match VCJNL001');
    }
    const version = header.readUInt16LE(8);
    const reserved = header.readUInt16LE(10);
    const headerBytes = header.readUInt32LE(12);
    if (version !== JOURNAL_FORMAT_VERSION) {
        throw new JournalError('UNSUPPORTED_FILE_FORMAT', `unsupported journal format version ${version}`, {version});
    }
    if (reserved !== 0) throw new JournalError('INVALID_FILE_HEADER', 'reserved field must be zero');
    if (headerBytes !== FILE_HEADER_BYTES) {
        throw new JournalError('INVALID_FILE_HEADER', `headerBytes must be ${FILE_HEADER_BYTES}`);
    }
    const expected = sha256Raw(header.subarray(0, 16));
    if (!expected.equals(header.subarray(16, 48))) {
        throw new JournalError('FILE_HEADER_HASH_MISMATCH', 'file header checksum mismatch');
    }
    return {formatVersion: version, headerBytes};
}

export function encodeFrame(events) {
    if (!Array.isArray(events) || events.length === 0) {
        throw new JournalError('INVALID_FRAME_EVENTS', 'frame requires a non-empty array of events');
    }
    if (events.length > 0xffffffff) throw new JournalError('INVALID_FRAME_EVENTS', 'eventCount exceeds uint32');
    events.forEach((event, index) => {
        try {
            validateCanonicalEvent(event, {path: `events[${index}]`});
        } catch (error) {
            if (error instanceof ValidationError) {
                throw new JournalError('EVENT_SCHEMA_INVALID', error.message, {cause: error.code});
            }
            throw error;
        }
    });
    let json;
    try {
        json = JSON.stringify(events);
    } catch (error) {
        throw new JournalError('INVALID_PAYLOAD_JSON', 'events are not JSON serialisable');
    }
    const payload = Buffer.from(json, 'utf8');
    if (payload.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
        throw new JournalError('PAYLOAD_TOO_LARGE', `payload ${payload.byteLength} exceeds ${MAX_FRAME_PAYLOAD_BYTES}`);
    }
    const frame = Buffer.alloc(FRAME_OVERHEAD_BYTES + payload.byteLength, 0);
    FRAME_MAGIC.copy(frame, 0);
    frame.writeUInt16LE(JOURNAL_FORMAT_VERSION, 4);
    frame.writeUInt16LE(0, 6);
    frame.writeUInt32LE(payload.byteLength, 8);
    frame.writeUInt32LE(events.length, 12);
    sha256Raw(frame.subarray(0, 16)).copy(frame, 16);
    payload.copy(frame, FRAME_HEADER_BYTES);
    const trailerStart = FRAME_HEADER_BYTES + payload.byteLength;
    sha256Raw(frame.subarray(0, trailerStart)).copy(frame, trailerStart);
    return frame;
}

function readFrameHeader(buffer, offset) {
    const remaining = buffer.length - offset;
    if (remaining < FRAME_HEADER_BYTES) {
        return {incompleteHeader: true, remaining};
    }
    const header = buffer.subarray(offset, offset + FRAME_HEADER_BYTES);
    if (!header.subarray(0, 4).equals(FRAME_MAGIC)) {
        throw new JournalError('INVALID_FRAME_MAGIC', 'frame magic does not match VCF1', {offset});
    }
    const version = header.readUInt16LE(4);
    const reserved = header.readUInt16LE(6);
    const payloadBytes = header.readUInt32LE(8);
    const eventCount = header.readUInt32LE(12);
    if (version !== JOURNAL_FORMAT_VERSION) {
        throw new JournalError('UNSUPPORTED_FRAME_FORMAT', `unsupported frame format version ${version}`, {offset});
    }
    if (reserved !== 0) throw new JournalError('INVALID_FRAME_HEADER', 'frame reserved field must be zero', {offset});
    if (payloadBytes === 0 || payloadBytes > MAX_FRAME_PAYLOAD_BYTES) {
        throw new JournalError('INVALID_FRAME_LENGTH', `payloadBytes ${payloadBytes} out of bounds`, {offset});
    }
    if (eventCount === 0) throw new JournalError('INVALID_FRAME_HEADER', 'eventCount must be >= 1', {offset});
    if (!sha256Raw(header.subarray(0, 16)).equals(header.subarray(16, 48))) {
        throw new JournalError('FRAME_HEADER_HASH_MISMATCH', 'frame header checksum mismatch', {offset});
    }
    return {payloadBytes, eventCount, frameBytes: FRAME_OVERHEAD_BYTES + payloadBytes};
}

function decodeUtf8Strict(payload) {
    if (payload.length >= 3 && payload[0] === 0xef && payload[1] === 0xbb && payload[2] === 0xbf) {
        throw new JournalError('BOM_NOT_ALLOWED', 'UTF-8 BOM is not allowed in frame payload');
    }
    try {
        return new TextDecoder('utf-8', {fatal: true}).decode(payload);
    } catch {
        throw new JournalError('INVALID_UTF8', 'payload is not strict UTF-8');
    }
}

function validateEventsForFrame(events, options) {
    if (!Array.isArray(events)) throw new JournalError('INVALID_PAYLOAD_SHAPE', 'payload must be a JSON array');
    let expectedSeq = options.expectedSeq;
    for (let i = 0; i < events.length; i++) {
        const event = events[i];
        try {
            validateCanonicalEvent(event, {
                path: `events[${i}]`,
                expectedSessionId: options.expectedSessionId,
                expectedOwnerEpoch: options.expectedOwnerEpoch,
                expectedWorkspaceScopeId: options.expectedWorkspaceScopeId,
                expectedSeq: expectedSeq,
            });
        } catch (error) {
            if (error instanceof ValidationError) {
                const code = error.path.endsWith('.seq') ? 'EVENT_SEQ_MISMATCH' : 'EVENT_SCHEMA_INVALID';
                throw new JournalError(code, error.message, {cause: error.code});
            }
            throw error;
        }
        expectedSeq = event.seq + 1;
    }
    return expectedSeq;
}

function decodeCompleteFrame(buffer, offset, options) {
    const header = readFrameHeader(buffer, offset);
    if (header.incompleteHeader) {
        throw new JournalError('TRUNCATED_FRAME_HEADER', 'frame header is incomplete', {offset, available: header.remaining});
    }
    const {payloadBytes, eventCount, frameBytes} = header;
    if (buffer.length - offset < frameBytes) {
        const available = buffer.length - offset;
        // The header is complete and valid. A torn tail is admissible only when
        // EOF falls inside payload/trailer and any available trailer prefix
        // agrees with the computed checksum.
        const payloadAvailable = Math.min(payloadBytes, Math.max(0, available - FRAME_HEADER_BYTES));
        const trailerAvailable = Math.max(0, available - FRAME_HEADER_BYTES - payloadBytes);
        if (trailerAvailable > 0) {
            const computed = sha256Raw(buffer.subarray(offset, offset + FRAME_HEADER_BYTES + payloadBytes));
            const prefix = buffer.subarray(
                offset + FRAME_HEADER_BYTES + payloadBytes,
                offset + FRAME_HEADER_BYTES + payloadBytes + trailerAvailable,
            );
            if (!computed.subarray(0, trailerAvailable).equals(prefix)) {
                throw new JournalError('FRAME_TRAILER_PREFIX_MISMATCH', 'partial trailer does not match payload', {
                    offset,
                    trailerAvailable,
                });
            }
        }
        const error = new JournalError('TRUNCATED_FRAME_PAYLOAD', 'EOF inside declared frame payload or trailer', {
            offset,
            available,
            frameBytes,
            payloadBytes,
            payloadAvailable,
            trailerAvailable,
        });
        error.tornFrame = true;
        throw error;
    }
    const payloadStart = offset + FRAME_HEADER_BYTES;
    const payload = buffer.subarray(payloadStart, payloadStart + payloadBytes);
    const trailerStart = payloadStart + payloadBytes;
    const trailer = buffer.subarray(trailerStart, trailerStart + FRAME_TRAILER_BYTES);
    const computed = sha256Raw(buffer.subarray(offset, trailerStart));
    if (!computed.equals(trailer)) {
        throw new JournalError('FRAME_TRAILER_HASH_MISMATCH', 'frame checksum mismatch', {offset});
    }
    const text = decodeUtf8Strict(payload);
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new JournalError('INVALID_PAYLOAD_JSON', 'payload is not valid JSON', {offset});
    }
    if (!Array.isArray(parsed)) throw new JournalError('INVALID_PAYLOAD_SHAPE', 'payload must be a JSON array');
    if (parsed.length !== eventCount) {
        throw new JournalError('EVENT_COUNT_MISMATCH', `declared ${eventCount} events, payload has ${parsed.length}`, {
            offset,
        });
    }
    const nextSeq = validateEventsForFrame(parsed, options);
    return {
        frame: {offset, byteLength: frameBytes, payloadBytes, eventCount, seqStart: parsed[0].seq, seqEnd: parsed[parsed.length - 1].seq},
        events: parsed,
        nextOffset: offset + frameBytes,
        nextSeq,
    };
}

export function decodeJournalChunk(bytes, options = {}) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const mode = options.mode || 'writer'; // 'writer' rejects torn tails; 'reader' observes them
    let header;
    try {
        header = parseFileHeader(buffer, 0);
    } catch (error) {
        if (error instanceof JournalError) {
            return {
                status: 'quarantined',
                header: null,
                events: [],
                frames: [],
                lastValidOffset: 0,
                error: {code: error.code, message: error.message, detail: error.detail},
            };
        }
        throw error;
    }
    const chunks = [];
    let offset = FILE_HEADER_BYTES;
    let cursorSeq = options.expectedFirstSeq ?? 1;
    let firstFrame = true;
    let chunkStart = null;
    let status = 'complete';
    let tornTail = null;
    let errorInfo = null;
    let frameIndex = 0;
    while (offset < buffer.length) {
        let frameResult;
        try {
            frameResult = decodeCompleteFrame(buffer, offset, {
                expectedSeq: cursorSeq,
                expectedSessionId: options.expectedSessionId,
                expectedOwnerEpoch: options.expectedOwnerEpoch,
                expectedWorkspaceScopeId: options.expectedWorkspaceScopeId,
            });
        } catch (error) {
            if (!(error instanceof JournalError)) throw error;
            if (error.tornFrame) {
                if (mode === 'reader') {
                    status = 'torn_tail';
                    tornTail = {
                        offset,
                        availableBytes: buffer.length - offset,
                        declaredFrameBytes: error.detail.frameBytes,
                        payloadBytes: error.detail.payloadBytes,
                        payloadAvailable: error.detail.payloadAvailable,
                        trailerAvailable: error.detail.trailerAvailable,
                        // The suffix is preserved untouched; never truncated by a reader.
                        retainedSuffixOffset: offset,
                    };
                } else {
                    status = 'quarantined';
                    errorInfo = {code: error.code, message: error.message, detail: error.detail};
                }
                break;
            }
            status = 'quarantined';
            errorInfo = {code: error.code, message: error.message, detail: error.detail};
            break;
        }
        if (firstFrame) {
            if (
                frameResult.events.length !== 1 ||
                frameResult.events[0].type !== 'journal_chunk_started'
            ) {
                status = 'quarantined';
                errorInfo = {
                    code: 'MISSING_CHUNK_START',
                    message: 'first frame of a chunk must contain exactly one journal_chunk_started event',
                    detail: {offset},
                };
                break;
            }
            const payload = frameResult.events[0].payload;
            try {
                validateJournalChunkStartedPayload(payload);
            } catch (error) {
                status = 'quarantined';
                errorInfo = {code: 'INVALID_CHUNK_START', message: error.message, detail: {offset}};
                break;
            }
            try {
                verifyChunkStartExpectations(payload, frameResult.events[0], options);
            } catch (error) {
                if (!(error instanceof JournalError)) throw error;
                status = 'quarantined';
                errorInfo = {code: error.code, message: error.message, detail: error.detail};
                break;
            }
            chunkStart = payload;
            firstFrame = false;
        }
        chunks.push(frameResult.frame);
        cursorSeq = frameResult.nextSeq;
        offset = frameResult.nextOffset;
        frameIndex++;
    }
    if (status === 'complete' && buffer.length === FILE_HEADER_BYTES) {
        // Empty file without genesis frame is not a valid chunk.
        status = 'quarantined';
        errorInfo = {
            code: 'MISSING_CHUNK_START',
            message: 'chunk has no journal_chunk_started frame',
            detail: {offset: FILE_HEADER_BYTES},
        };
    }
    if (status === 'complete' && !chunkStart) {
        status = 'quarantined';
        errorInfo = {
            code: 'MISSING_CHUNK_START',
            message: 'chunk has no journal_chunk_started frame',
            detail: {offset: FILE_HEADER_BYTES},
        };
    }
    const events = [];
    const frames = [];
    // Only frames before the first error/torn tail are part of the verified prefix.
    const verifiedFrames = status === 'complete' ? chunks : chunks;
    for (const frame of verifiedFrames) frames.push(frame);
    // Re-decode verified frames once to collect events; avoids publishing events
    // from a frame whose batch validation happened after parsing.
    let collectOffset = FILE_HEADER_BYTES;
    let collectSeq = options.expectedFirstSeq ?? 1;
    for (const frame of verifiedFrames) {
        try {
            const result = decodeCompleteFrame(buffer, collectOffset, {
                expectedSeq: collectSeq,
                expectedSessionId: options.expectedSessionId,
                expectedOwnerEpoch: options.expectedOwnerEpoch,
                expectedWorkspaceScopeId: options.expectedWorkspaceScopeId,
            });
            events.push(...result.events);
            collectSeq = result.nextSeq;
            collectOffset = result.nextOffset;
        } catch {
            break;
        }
    }
    const lastValidOffset = verifiedFrames.length
        ? verifiedFrames[verifiedFrames.length - 1].offset + verifiedFrames[verifiedFrames.length - 1].byteLength
        : FILE_HEADER_BYTES;
    return {
        status,
        header,
        chunkStart,
        events,
        frames,
        lastValidOffset,
        nextSeq: frameIndex === frames.length ? cursorSeq : collectSeq,
        byteLength: buffer.length,
        tornTail,
        error: errorInfo,
    };
}

function verifyChunkStartExpectations(payload, event, options) {
    if (options.expectedGenerationId !== undefined && payload.journalGenerationId !== options.expectedGenerationId) {
        throw new JournalError('GENERATION_MISMATCH', 'chunk_started generation does not match metadata', {
            expected: options.expectedGenerationId,
            actual: payload.journalGenerationId,
        });
    }
    if (options.expectedChunkIndex !== undefined && payload.chunkIndex !== options.expectedChunkIndex) {
        throw new JournalError('CHUNK_INDEX_MISMATCH', 'chunk_started index does not match expected index', {
            expected: options.expectedChunkIndex,
            actual: payload.chunkIndex,
        });
    }
    if (options.expectedFirstSeq !== undefined && payload.firstSeq !== options.expectedFirstSeq) {
        throw new JournalError('GENESIS_SEQ_MISMATCH', 'chunk_started firstSeq does not match metadata', {
            expected: options.expectedFirstSeq,
            actual: payload.firstSeq,
        });
    }
    if (payload.chunkIndex === 0) {
        if (event.seq !== 1 || payload.firstSeq !== 1) {
            throw new JournalError('INVALID_GENESIS', 'genesis chunk must start at seq 1');
        }
    }
    if (options.expectedPreviousChunk !== undefined) {
        const expected = options.expectedPreviousChunk;
        const actual = payload.previousChunk;
        if (expected === null) {
            if (actual !== null) throw new JournalError('CHAIN_MISMATCH', 'previousChunk must be null');
        } else if (
            actual === null ||
            actual.index !== expected.index ||
            actual.lastSeq !== expected.lastSeq ||
            actual.byteLength !== expected.byteLength ||
            actual.sha256 !== expected.sha256
        ) {
            throw new JournalError('CHAIN_MISMATCH', 'previousChunk digest/metadata mismatch');
        }
    }
    if (options.expectedChunkIndex === 0 && payload.chunkIndex === 0 && payload.previousChunk !== null) {
        throw new JournalError('INVALID_GENESIS', 'genesis previousChunk must be null');
    }
}

function normalizedChunkList(chunks) {
    if (!Array.isArray(chunks) || chunks.length === 0) {
        throw new JournalError('MISSING_GENESIS', 'no journal chunks supplied');
    }
    return chunks.map((chunk, i) => {
        if (!chunk || typeof chunk !== 'object') {
            throw new JournalError('INVALID_ARGUMENT', `chunk ${i} must be an object with bytes`);
        }
        const bytes = Buffer.isBuffer(chunk.bytes) ? chunk.bytes : Buffer.from(chunk.bytes ?? []);
        let index = chunk.index;
        if (index === undefined && typeof chunk.name === 'string') {
            const match = /^(\d{10})\.vcj$/.exec(chunk.name);
            if (match) index = Number(match[1]);
        }
        if (!Number.isSafeInteger(index) || index < 0) {
            throw new JournalError('INVALID_CHUNK_INDEX', `chunk ${i} has no valid index`);
        }
        return {index, bytes, name: chunk.name ?? chunkFileName(index)};
    });
}

export function decodeJournalChain(chunks, metadata, options = {}) {
    if (!metadata || typeof metadata !== 'object') {
        throw new JournalError('METADATA_MISSING', 'journal metadata is required; no guess from chunk filenames');
    }
    if (
        typeof metadata.journalId !== 'string' ||
        typeof metadata.journalGenerationId !== 'string' ||
        metadata.genesisIndex !== 0 ||
        !Number.isSafeInteger(metadata.activeChunkIndex) ||
        metadata.activeChunkIndex < 0
    ) {
        throw new JournalError('METADATA_INVALID', 'metadata lacks journalId/journalGenerationId/genesisIndex/activeChunkIndex');
    }
    const list = normalizedChunkList(chunks);
    const byIndex = new Map();
    for (const chunk of list) {
        if (byIndex.has(chunk.index)) throw new JournalError('DUPLICATE_CHUNK', `chunk ${chunk.index} supplied twice`);
        byIndex.set(chunk.index, chunk);
    }
    if (!byIndex.has(0)) throw new JournalError('MISSING_GENESIS', 'chunk index 0 is missing');
    const maxIndex = Math.max(...byIndex.keys());
    for (let i = 0; i <= maxIndex; i++) {
        if (!byIndex.has(i)) throw new JournalError('MISSING_CHUNK', `chunk ${i} is missing`, {index: i});
    }
    if (!byIndex.has(metadata.activeChunkIndex)) {
        throw new JournalError('ACTIVE_CHUNK_MISSING', `active chunk ${metadata.activeChunkIndex} is missing`);
    }
    const events = [];
    const frames = [];
    const verifiedChunks = [];
    let previousChunk = null;
    let expectedFirstSeq = 1;
    let status = 'complete';
    let tornTail = null;
    let error = null;
    for (let index = 0; index <= maxIndex; index++) {
        const chunk = byIndex.get(index);
        let result = decodeJournalChunk(chunk.bytes, {
            mode: options.mode || 'reader',
            expectedGenerationId: metadata.journalGenerationId,
            expectedChunkIndex: index,
            expectedFirstSeq,
            expectedPreviousChunk: previousChunk,
            expectedSessionId: options.expectedSessionId,
            expectedOwnerEpoch: options.expectedOwnerEpoch,
            expectedWorkspaceScopeId: options.expectedWorkspaceScopeId,
        });
        if (result.status === 'quarantined') {
            status = 'quarantined';
            error = {...result.error, chunkIndex: index};
            break;
        }
        // Verify previous chain digest even when start expectations were only checked inside the chunk.
        const first = result.chunkStart;
        if (index === 0) {
            if (first.journalGenerationId !== metadata.journalGenerationId) {
                status = 'quarantined';
                error = {code: 'GENERATION_MISMATCH', chunkIndex: index};
                break;
            }
            if (first.chunkIndex !== 0 || first.firstSeq !== 1 || first.previousChunk !== null) {
                status = 'quarantined';
                error = {code: 'INVALID_GENESIS', chunkIndex: index};
                break;
            }
        } else if (
            !previousChunk ||
            first.previousChunk === null ||
            first.previousChunk.index !== previousChunk.index ||
            first.previousChunk.lastSeq !== previousChunk.lastSeq ||
            first.previousChunk.byteLength !== previousChunk.byteLength ||
            first.previousChunk.sha256 !== previousChunk.sha256
        ) {
            status = 'quarantined';
            error = {code: 'CHAIN_MISMATCH', chunkIndex: index};
            break;
        }
        events.push(...result.events);
        frames.push(...result.frames);
        verifiedChunks.push({index, byteLength: chunk.bytes.length, lastSeq: result.nextSeq - 1});
        if (result.status === 'torn_tail') {
            status = 'torn_tail';
            tornTail = {...result.tornTail, chunkIndex: index};
            break;
        }
        const lastSeq = result.nextSeq - 1;
        previousChunk = {
            index,
            lastSeq,
            byteLength: chunk.bytes.length,
            sha256: sha256Hex(chunk.bytes),
        };
        expectedFirstSeq = result.nextSeq;
    }
    return {
        status,
        metadata,
        chunks: verifiedChunks,
        events,
        frames,
        lastValidOffset: frames.length ? frames[frames.length - 1].offset + frames[frames.length - 1].byteLength : FILE_HEADER_BYTES,
        nextSeq: expectedFirstSeq,
        tornTail,
        error,
    };
}

export function makeChunkStartEvent({
    workspaceScopeId,
    logicalSessionId,
    ownerEpoch,
    journalGenerationId,
    chunkIndex,
    firstSeq,
    previousChunk,
    timestamp = new Date().toISOString(),
    correlationId = randomUUID(),
}) {
    const event = {
        schemaVersion: 1,
        type: 'journal_chunk_started',
        workspaceScopeId,
        logicalSessionId,
        seq: firstSeq,
        ownerEpoch,
        purpose: 'system',
        visibility: 'internal',
        timestamp,
        correlationId,
        contentPolicy: 'reference',
        payload: {
            journalGenerationId,
            chunkIndex,
            firstSeq,
            previousChunk,
        },
    };
    validateCanonicalEvent(event);
    return event;
}

// Writes one complete frame buffer per queued operation. If a write fails or
// is short, the queue stops and no whole-frame retry is attempted.
export class JournalChunkWriter {
    #handle;
    #position;
    #queue = Promise.resolve();
    #failed = null;
    #closed = false;
    #hooks;

    constructor({handle, position, hooks}) {
        if (!handle || typeof handle.write !== 'function' || typeof handle.sync !== 'function') {
            throw new JournalError('INVALID_ARGUMENT', 'JournalChunkWriter requires a file handle');
        }
        if (!Number.isSafeInteger(position) || position < FILE_HEADER_BYTES) {
            throw new JournalError('INVALID_ARGUMENT', 'writer position must be >= file header size');
        }
        this.#handle = handle;
        this.#position = position;
        this.#hooks = hooks ?? null;
    }

    static async create(filePath, hooks) {
        const handle = await fs.open(filePath, 'wx');
        try {
            const header = encodeFileHeader();
            await writeAll(handle, header, 0);
            await handle.sync();
            return new JournalChunkWriter({handle, position: FILE_HEADER_BYTES, hooks});
        } catch (error) {
            await handle.close().catch(() => {});
            throw error;
        }
    }

    static async openExisting(filePath, hooks) {
        const handle = await fs.open(filePath, 'r+');
        try {
            const stat = await handle.stat();
            if (stat.size < FILE_HEADER_BYTES) {
                throw new JournalError('TRUNCATED_FILE_HEADER', 'existing chunk is shorter than file header');
            }
            const header = Buffer.alloc(FILE_HEADER_BYTES);
            const {bytesRead} = await handle.read(header, 0, FILE_HEADER_BYTES, 0);
            if (bytesRead !== FILE_HEADER_BYTES) throw new JournalError('TRUNCATED_FILE_HEADER', 'cannot read file header');
            parseFileHeader(header);
            return new JournalChunkWriter({handle, position: stat.size, hooks});
        } catch (error) {
            await handle.close().catch(() => {});
            throw error;
        }
    }

    get position() {
        return this.#position;
    }

    get failed() {
        return this.#failed;
    }

    appendFrame(events) {
        if (this.#closed) {
            return Promise.reject(new JournalError('WRITER_CLOSED', 'writer is closed'));
        }
        const buffer = encodeFrame(events);
        const operation = this.#queue.then(async () => {
            if (this.#failed) {
                throw new JournalError('WRITER_FAILED', 'writer queue stopped after an earlier failure');
            }
            const offset = this.#position;
            try {
                if (this.#hooks?.beforeWrite) await this.#hooks.beforeWrite({offset, bytes: buffer.length});
                await writeAll(this.#handle, buffer, offset);
                if (this.#hooks?.beforeSync) await this.#hooks.beforeSync({offset, bytes: buffer.length});
                await this.#handle.sync();
            } catch (error) {
                this.#failed = error;
                throw new JournalError('WRITE_FAILED', 'frame append failed; whole-frame retry is forbidden', {
                    cause: error?.code || error?.message,
                    offset,
                });
            }
            this.#position = offset + buffer.length;
            return {offset, bytes: buffer.length, eventCount: events.length};
        });
        // Keep the chain alive for subsequent callers, which must observe the
        // stopped queue rather than silently interleave a retry.
        this.#queue = operation.catch(() => {});
        return operation;
    }

    async close() {
        if (this.#closed) return;
        this.#closed = true;
        await this.#queue;
        await this.#handle.close();
    }
}

export async function writeAll(handle, buffer, position) {
    let written = 0;
    while (written < buffer.length) {
        // Real FileHandle and test doubles share the positional write signature.
        const result = await handle.write(buffer, written, buffer.length - written, position + written);
        const count = typeof result === 'number' ? result : result?.bytesWritten;
        if (!Number.isSafeInteger(count) || count <= 0) {
            throw new JournalError('SHORT_WRITE', `write returned ${String(count)} bytes`);
        }
        written += count;
    }
    return written;
}

export function frameFromChunkStart(args) {
    const event = makeChunkStartEvent(args);
    return encodeFrame([event]);
}
