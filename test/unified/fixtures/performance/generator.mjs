// Deterministic performance corpus generators. Large outputs live only under
// caller-provided temporary roots; generators stream frames and blob payloads
// without materialising whole corpora in memory.

import {createHash} from 'node:crypto';
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    FILE_HEADER_BYTES,
    FRAME_HEADER_BYTES,
    FRAME_TRAILER_BYTES,
    FRAME_OVERHEAD_BYTES,
    encodeFileHeader,
    encodeFrame,
    makeChunkStartEvent,
    parseFileHeader,
} from '../../../../runtime/unified/core/journal.mjs';
import {MAX_FRAME_PAYLOAD_BYTES, validateCanonicalEvent} from '../../../../runtime/unified/contracts/index.mjs';

const SPEC_PATH = fileURLToPath(new URL('./corpus-spec.json', import.meta.url));
export const CORPUS_SPEC = Object.freeze(JSON.parse(readFileSync(SPEC_PATH, 'utf8')));
const MiB = 1024 * 1024;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const stableJson = (value) => JSON.stringify(value);

function patternBuffer(seed, size, index = 0) {
    const seedBytes = Buffer.from(`vannevar-corpus-${seed}-${index}:`, 'utf8');
    const block = Buffer.allocUnsafe(size);
    for (let i = 0; i < size; i += 1) {
        block[i] = (seedBytes[i % seedBytes.length] + i * 31 + index * 17) & 0xff;
    }
    return block;
}

function writeStreamedBlob(filePath, totalBytes, seed, index = 0) {
    const hash = createHash('sha256');
    const pattern = patternBuffer(seed, MiB, index);
    const fd = openSync(filePath, 'wx');
    try {
        let remaining = totalBytes;
        while (remaining > 0) {
            const chunk = remaining >= pattern.length ? pattern : pattern.subarray(0, remaining);
            writeSync(fd, chunk);
            hash.update(chunk);
            remaining -= chunk.length;
        }
    } finally {
        closeSync(fd);
    }
    return {bytes: totalBytes, sha256: hash.digest('hex')};
}

const uuidFor = (index) => `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`;

function eventFor({sessionId, scopeId, seq, timestamp, padBytes = 0, type = 'text_delta'}) {
    const pad = padBytes > 0 ? 'a'.repeat(padBytes) : '';
    return {
        schemaVersion: 1,
        type,
        workspaceScopeId: scopeId,
        logicalSessionId: sessionId,
        seq,
        ownerEpoch: 1,
        purpose: 'system',
        visibility: 'internal',
        timestamp,
        correlationId: `corr-${sessionId}-${seq}`,
        contentPolicy: 'reference',
        payload: {seq, pad},
    };
}

export function writeSmallSession({sessionDir, sessionId, scopeId, seed, spec = CORPUS_SPEC.small, failAfterEvents = null, generationIndex = 1}) {
    mkdirSync(path.join(sessionDir, 'journal'), {recursive: true});
    mkdirSync(path.join(sessionDir, 'blobs'), {recursive: true});
    const journalPath = path.join(sessionDir, 'journal', '0000000000.vcj');
    const fd = openSync(journalPath, 'wx');
    const hash = createHash('sha256');
    let journalBytes = 0;
    let eventsWritten = 0;
    const write = (buffer) => {
        const written = writeSync(fd, buffer);
        if (written !== buffer.length) throw new Error('short corpus write');
        hash.update(buffer);
        journalBytes += written;
    };
    try {
        const header = encodeFileHeader();
        write(header);
        const timestamp = '2020-01-01T00:00:00.000Z';
        const first = makeChunkStartEvent({
            workspaceScopeId: scopeId,
            logicalSessionId: sessionId,
            ownerEpoch: 1,
            journalGenerationId: uuidFor(generationIndex),
            chunkIndex: 0,
            firstSeq: 1,
            previousChunk: null,
            timestamp,
            correlationId: `corr-${sessionId}-1`,
        });
        write(encodeFrame([first]));
        eventsWritten = 1;
        const batch = [];
        for (let seq = 2; seq <= spec.eventsPerSession; seq += 1) {
            batch.push(eventFor({sessionId, scopeId, seq, timestamp, padBytes: spec.safePadBytes}));
            if (batch.length >= spec.eventBatchSize || seq === spec.eventsPerSession) {
                const frame = encodeFrame(batch.splice(0, batch.length));
                write(frame);
                eventsWritten += frame && 0;
            }
            eventsWritten = seq;
            if (failAfterEvents !== null && eventsWritten >= failAfterEvents) throw new Error('SIMULATED_CORPUS_FAILURE');
        }
    } finally {
        closeSync(fd);
    }
    const journalSha = hash.digest('hex');
    const journalStatBytes = statSync(journalPath).size;
    const targetSessionBytes = spec.sessionBytes;
    let remaining = targetSessionBytes - journalStatBytes;
    if (remaining < 0) throw new Error(`small session journal ${journalStatBytes} exceeds target ${targetSessionBytes}`);
    const blobs = [];
    for (let i = 0; i < spec.inlineBlobCount && remaining > 0; i += 1) {
        const part = i === spec.inlineBlobCount - 1 ? remaining : Math.ceil(remaining / (spec.inlineBlobCount - i));
        const rel = `blobs/inline-${String(i).padStart(2, '0')}.bin`;
        const info = writeStreamedBlob(path.join(sessionDir, rel), part, seed, i);
        blobs.push({path: rel, ...info});
        remaining -= part;
    }
    return {logicalSessionId: sessionId, workspaceScopeId: scopeId, events: spec.eventsPerSession, journal: {path: 'journal/0000000000.vcj', bytes: journalStatBytes, sha256: journalSha}, blobs, totalBytes: journalStatBytes + blobs.reduce((n, b) => n + b.bytes, 0)};
}

export function generateSmallCorpus({root, seed = CORPUS_SPEC.seeds.small, failAfterSessions = null} = {}) {
    const spec = CORPUS_SPEC.small;
    mkdirSync(root, {recursive: true});
    const sessions = [];
    for (let i = 0; i < spec.sessions; i += 1) {
        const sessionId = `small-session-${i + 1}`;
        const sessionDir = path.join(root, 'scopes', 'workspace-small', 'sessions', sessionId);
        const session = writeSmallSession({sessionDir, sessionId, scopeId: 'workspace-small', seed, spec, generationIndex: i + 1});
        sessions.push(session);
        if (failAfterSessions !== null && sessions.length >= failAfterSessions) throw new Error('SIMULATED_CORPUS_FAILURE');
    }
    const manifestBody = {
        schema: 'vannevar-performance-corpus/v1',
        kind: 'small',
        version: CORPUS_SPEC.version,
        seed,
        spec: {...spec},
        sessions,
        totals: {
            sessions: sessions.length,
            events: sessions.reduce((n, s) => n + s.events, 0),
            journalBytes: sessions.reduce((n, s) => n + s.journal.bytes, 0),
            blobBytes: sessions.reduce((n, s) => n + s.blobs.reduce((m, b) => m + b.bytes, 0), 0),
            totalBytes: sessions.reduce((n, s) => n + s.totalBytes, 0),
        },
        restoreBindings: spec.restoreBindings,
        visiblePanels: spec.visiblePanels,
    };
    const revision = sha256(stableJson(manifestBody));
    const manifest = {...manifestBody, revision};
    writeFileSync(path.join(root, 'corpus-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
}

function eventWithExactPayload({sessionId, scopeId, seq, targetPayloadBytes}) {
    const base = eventFor({sessionId, scopeId, seq, timestamp: '2020-01-01T00:00:00.000Z'});
    const baseLength = Buffer.byteLength(JSON.stringify([base]), 'utf8');
    const padBytes = Math.max(0, targetPayloadBytes - baseLength);
    const event = eventFor({sessionId, scopeId, seq, timestamp: '2020-01-01T00:00:00.000Z', padBytes});
    const actual = Buffer.byteLength(JSON.stringify([event]), 'utf8');
    if (actual !== targetPayloadBytes) throw new Error(`frame payload sizing mismatch: ${actual} != ${targetPayloadBytes}`);
    return event;
}

export function generateNormalJournalCorpus({root, seed = CORPUS_SPEC.seeds.normal, targetBytes = CORPUS_SPEC.normal.targetBytes, spec = CORPUS_SPEC.normal, failAfterFrames = null} = {}) {
    mkdirSync(path.join(root, 'journal'), {recursive: true});
    const sessionId = 'normal-session';
    const scopeId = 'workspace-normal';
    const journalPath = path.join(root, 'journal', '0000000000.vcj');
    const fd = openSync(journalPath, 'wx');
    const hash = createHash('sha256');
    let bytesWritten = 0;
    let events = 0;
    let frames = 0;
    const write = (buffer) => {
        const written = writeSync(fd, buffer);
        if (written !== buffer.length) throw new Error('short normal corpus write');
        hash.update(buffer);
        bytesWritten += written;
    };
    try {
        write(encodeFileHeader());
        const first = makeChunkStartEvent({
            workspaceScopeId: scopeId,
            logicalSessionId: sessionId,
            ownerEpoch: 1,
            journalGenerationId: uuidFor(1),
            chunkIndex: 0,
            firstSeq: 1,
            previousChunk: null,
            timestamp: '2020-01-01T00:00:00.000Z',
            correlationId: 'corr-normal-1',
        });
        const firstFrame = encodeFrame([first]);
        write(firstFrame);
        events = 1;
        frames = 1;
        let seq = 2;
        const frameMax = FRAME_OVERHEAD_BYTES + MAX_FRAME_PAYLOAD_BYTES;
        const remainingBudget = targetBytes - bytesWritten;
        let fullFrames = Math.floor(remainingBudget / frameMax);
        let tail = remainingBudget - fullFrames * frameMax;
        if (tail > 0 && tail < FRAME_OVERHEAD_BYTES + 2) {
            fullFrames -= 1;
            tail += frameMax;
        }
        let emitted = 0;
        for (let i = 0; i < fullFrames; i += 1) {
            const event = eventWithExactPayload({sessionId, scopeId, seq, targetPayloadBytes: MAX_FRAME_PAYLOAD_BYTES});
            write(encodeFrame([event]));
            seq += 1;
            events += 1;
            frames += 1;
            emitted += 1;
            if (failAfterFrames !== null && emitted >= failAfterFrames) throw new Error('SIMULATED_CORPUS_FAILURE');
        }
        if (tail > 0) {
            if (tail <= frameMax) {
                const event = eventWithExactPayload({sessionId, scopeId, seq, targetPayloadBytes: tail - FRAME_OVERHEAD_BYTES});
                write(encodeFrame([event]));
                seq += 1;
                events += 1;
                frames += 1;
            } else {
                const firstTailTotal = frameMax - 100;
                const secondTailTotal = tail - firstTailTotal;
                for (const total of [firstTailTotal, secondTailTotal]) {
                    const event = eventWithExactPayload({sessionId, scopeId, seq, targetPayloadBytes: total - FRAME_OVERHEAD_BYTES});
                    write(encodeFrame([event]));
                    seq += 1;
                    events += 1;
                    frames += 1;
                }
            }
        }
    } finally {
        closeSync(fd);
    }
    const stat = statSync(journalPath);
    const manifestBody = {
        schema: 'vannevar-performance-corpus/v1',
        kind: 'normal-journal',
        version: CORPUS_SPEC.version,
        seed,
        spec: {...spec},
        logicalSessionId: sessionId,
        journal: {path: 'journal/0000000000.vcj', bytes: stat.size, events, frames, sha256: hash.digest('hex')},
        totals: {bytes: stat.size, events, frames},
    };
    const revision = sha256(stableJson(manifestBody));
    const manifest = {...manifestBody, revision};
    writeFileSync(path.join(root, 'corpus-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
}

function writeJsonl(filePath, count, makeRecord, chunkSize = 1000) {
    let bytes = 0;
    const fd = openSync(filePath, 'wx');
    try {
        let lines = [];
        for (let i = 0; i < count; i += 1) {
            const line = `${JSON.stringify(makeRecord(i))}\n`;
            lines.push(line);
            bytes += Buffer.byteLength(line, 'utf8');
            if (lines.length >= chunkSize) {
                writeSync(fd, lines.join(''));
                lines = [];
            }
        }
        if (lines.length > 0) writeSync(fd, lines.join(''));
    } finally {
        closeSync(fd);
    }
    return bytes;
}

export function generateRefHeavyCorpus({root, seed = CORPUS_SPEC.seeds.refHeavy, targetBytes = CORPUS_SPEC.refHeavy.targetBytes, spec = CORPUS_SPEC.refHeavy} = {}) {
    mkdirSync(path.join(root, 'blobs'), {recursive: true});
    mkdirSync(path.join(root, 'attempts'), {recursive: true});
    const digestRef = sha256(`blob-ref-${seed}-0`);
    const acquisitionPath = path.join(root, 'acquisitions.jsonl');
    const acquisitionBytes = writeJsonl(acquisitionPath, spec.historicalAcquisitions, (i) => ({
        acquisitionId: `acq-${i + 1}`,
        sessionId: `historical-session-${(i % 64) + 1}`,
        acquiredAt: new Date(Date.UTC(2020, 0, 1, 0, 0, i)).toISOString(),
        blobDigest: digestRef,
        status: 'historical',
        referenceOnly: true,
    }));
    const attemptsPath = path.join(root, 'attempts', 'completed-000.jsonl');
    const attemptBytes = writeJsonl(attemptsPath, spec.completedAttempts, (i) => ({
        attemptId: `attempt-${i + 1}`,
        acquisitionRef: `acq-${(i % spec.historicalAcquisitions) + 1}`,
        status: 'completed',
        outcome: i % 17 === 0 ? 'cancelled' : 'succeeded',
        blobDigest: digestRef,
        bytes: 1024,
    }));
    const activeSet = {
        activeInputs: spec.activeInputs,
        maxActiveInputs: spec.maxActiveInputs,
        pendingInputs: 0,
        pendingQueueIds: [],
        recentCompletedAttemptIds: Array.from({length: spec.activeInputs}, (_, i) => `attempt-${spec.completedAttempts - i}`),
    };
    const activeSetBytes = Buffer.byteLength(JSON.stringify(activeSet));
    writeFileSync(path.join(root, 'active-set.json'), JSON.stringify(activeSet));
    const recordsBytes = acquisitionBytes + attemptBytes + activeSetBytes;
    let blobRemaining = targetBytes - recordsBytes;
    if (blobRemaining < 0) throw new Error(`ref-heavy records ${recordsBytes} exceed target ${targetBytes}`);
    const blobs = [];
    for (let i = 0; i < spec.blobCount && blobRemaining > 0; i += 1) {
        const part = i === spec.blobCount - 1 ? blobRemaining : Math.min(32 * MiB, Math.ceil(blobRemaining / (spec.blobCount - i)));
        const rel = `blobs/blob-${String(i).padStart(2, '0')}.bin`;
        const info = writeStreamedBlob(path.join(root, rel), part, seed, i);
        blobs.push({path: rel, ...info});
        blobRemaining -= part;
    }
    const blobBytes = blobs.reduce((n, b) => n + b.bytes, 0);
    const manifestBody = {
        schema: 'vannevar-performance-corpus/v1',
        kind: 'ref-heavy',
        version: CORPUS_SPEC.version,
        seed,
        spec: {...spec},
        counts: {historicalAcquisitions: spec.historicalAcquisitions, completedAttempts: spec.completedAttempts, activeInputs: spec.activeInputs, maxActiveInputs: spec.maxActiveInputs},
        records: {acquisitions: {path: 'acquisitions.jsonl', bytes: acquisitionBytes, records: spec.historicalAcquisitions}, attempts: {path: 'attempts/completed-000.jsonl', bytes: attemptBytes, records: spec.completedAttempts}, activeSet: {path: 'active-set.json', bytes: activeSetBytes, activeInputs: spec.activeInputs, pendingInputs: 0}},
        blobs,
        totals: {recordsBytes, blobBytes, contentBytes: recordsBytes + blobBytes, bytes: recordsBytes + blobBytes},
    };
    const revision = sha256(stableJson({...manifestBody, blobs: blobs.map((b) => ({path: b.path, bytes: b.bytes, sha256: b.sha256}))}));
    const manifest = {...manifestBody, revision};
    writeFileSync(path.join(root, 'corpus-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
}

export function validateJournalStreaming(filePath) {
    const fd = openSync(filePath, 'r');
    try {
        const size = statSync(filePath).size;
        const header = Buffer.alloc(FILE_HEADER_BYTES);
        readExact(fd, header, 0);
        parseFileHeader(header, 0);
        let offset = FILE_HEADER_BYTES;
        let events = 0;
        let frames = 0;
        let expectedSeq = 1;
        let firstEventType = null;
        let sessionId = null;
        let scopeId = null;
        let ownerEpoch = null;
        while (offset < size) {
            if (size - offset < FRAME_HEADER_BYTES) return {valid: false, code: 'TRUNCATED_FRAME_HEADER', offset};
            const frameHeader = Buffer.alloc(FRAME_HEADER_BYTES);
            readExact(fd, frameHeader, offset);
            if (frameHeader.subarray(0, 4).toString('ascii') !== 'VCF1') return {valid: false, code: 'INVALID_FRAME_MAGIC', offset};
            const version = frameHeader.readUInt16LE(4);
            const reserved = frameHeader.readUInt16LE(6);
            const payloadBytes = frameHeader.readUInt32LE(8);
            const eventCount = frameHeader.readUInt32LE(12);
            if (version !== 1 || reserved !== 0 || payloadBytes <= 0 || payloadBytes > MAX_FRAME_PAYLOAD_BYTES || eventCount <= 0) return {valid: false, code: 'INVALID_FRAME_HEADER', offset};
            const headerHash = createHash('sha256').update(frameHeader.subarray(0, 16)).digest();
            if (!headerHash.equals(frameHeader.subarray(16, 48))) return {valid: false, code: 'FRAME_HEADER_HASH_MISMATCH', offset};
            const total = FRAME_OVERHEAD_BYTES + payloadBytes;
            if (offset + total > size) return {valid: false, code: 'TRUNCATED_FRAME', offset};
            const payloadAndTrailer = Buffer.allocUnsafe(payloadBytes + FRAME_TRAILER_BYTES);
            readExact(fd, payloadAndTrailer, offset + FRAME_HEADER_BYTES);
            const payload = payloadAndTrailer.subarray(0, payloadBytes);
            const trailer = payloadAndTrailer.subarray(payloadBytes);
            const frameHash = createHash('sha256');
            frameHash.update(frameHeader);
            frameHash.update(payload);
            if (!frameHash.digest().equals(trailer)) return {valid: false, code: 'FRAME_TRAILER_HASH_MISMATCH', offset};
            let parsed;
            try {
                parsed = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(payload));
            } catch {
                return {valid: false, code: 'INVALID_PAYLOAD_JSON', offset};
            }
            if (!Array.isArray(parsed) || parsed.length !== eventCount) return {valid: false, code: 'EVENT_COUNT_MISMATCH', offset};
            for (const event of parsed) {
                try {
                    validateCanonicalEvent(event, {expectedSeq});
                } catch (error) {
                    return {valid: false, code: error.code || 'EVENT_SCHEMA_INVALID', offset, detail: error.message};
                }
                if (firstEventType === null) {
                    if (frames !== 0 || event.type !== 'journal_chunk_started') return {valid: false, code: 'MISSING_CHUNK_START', offset};
                    firstEventType = event.type;
                    sessionId = event.logicalSessionId;
                    scopeId = event.workspaceScopeId;
                    ownerEpoch = event.ownerEpoch;
                }
                if (event.logicalSessionId !== sessionId || event.workspaceScopeId !== scopeId || event.ownerEpoch !== ownerEpoch) {
                    return {valid: false, code: 'EVENT_CHAIN_MISMATCH', offset};
                }
                expectedSeq += 1;
                events += 1;
            }
            offset += total;
            frames += 1;
        }
        if (events === 0) return {valid: false, code: 'EMPTY_JOURNAL'};
        return {valid: true, bytes: size, events, frames, firstEventType, logicalSessionId: sessionId};
    } finally {
        closeSync(fd);
    }
}

function readExact(fd, buffer, position) {
    let filled = 0;
    while (filled < buffer.length) {
        const read = readFileBuffer(fd, buffer, filled, buffer.length - filled, position + filled);
        if (read <= 0) throw new Error('unexpected EOF');
        filled += read;
    }
}

function readFileBuffer(fd, buffer, offset, length, position) {
    return readSync(fd, buffer, offset, length, position);
}

export function validateRefHeavyManifest(manifest, root) {
    const acquisitionLines = readFileSync(path.join(root, manifest.records.acquisitions.path), 'utf8').trim().split('\n');
    const attemptLines = readFileSync(path.join(root, manifest.records.attempts.path), 'utf8').trim().split('\n');
    const acquisitions = acquisitionLines.map((line) => JSON.parse(line));
    const attempts = attemptLines.map((line) => JSON.parse(line));
    const active = JSON.parse(readFileSync(path.join(root, manifest.records.activeSet.path), 'utf8'));
    const recordsBytes = manifest.records.acquisitions.bytes + manifest.records.attempts.bytes + manifest.records.activeSet.bytes;
    const blobBytes = manifest.blobs.reduce((n, b) => n + b.bytes, 0);
    return {
        acquisitions: acquisitions.length,
        attempts: attempts.length,
        completedAttempts: attempts.filter((a) => a.status === 'completed').length,
        historicalAcquisitions: acquisitions.filter((a) => a.status === 'historical').length,
        activeInputs: active.activeInputs,
        pendingInputs: active.pendingInputs,
        recordsBytes,
        blobBytes,
        contentBytes: recordsBytes + blobBytes,
    };
}

export function cleanupCorpusRoot(root) {
    if (!root || !existsSync(root)) return true;
    rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    return !existsSync(root);
}

function writeFileSync(filePath, data) {
    const fd = openSync(filePath, 'wx');
    try {
        writeSync(fd, data);
    } finally {
        closeSync(fd);
    }
}
