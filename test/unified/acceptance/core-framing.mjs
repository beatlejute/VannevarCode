import {createHash, randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
    JournalChunkWriter,
    JournalError,
    FILE_HEADER_BYTES,
    chunkFileName,
    decodeJournalChain,
    decodeJournalChunk,
    encodeFileHeader,
    encodeFrame,
    makeChunkStartEvent,
    sha256Hex,
} from '../../../runtime/unified/core/journal.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'core_framing';
const IDS = [
    'core_framing-01',
    'core_framing-02',
    'core_framing-03',
    'core_framing-04',
];
const JOURNAL = 'runtime/unified/core/journal.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/acceptance/core-framing.mjs';
const SOURCE_PATHS = [JOURNAL, CONTRACTS, SELF];
const sourceFor = (caseId) => ({...sourceOf([JOURNAL, CONTRACTS]), caseId});

const GEN = '44444444-4444-4444-8444-444444444444';
const OTHER_GEN = '55555555-5555-4555-8555-555555555555';
const SESSION = 'session-framing';
const SCOPE = 'scope-framing';
const EPOCH = 4;

function event(seq, overrides = {}) {
    return {
        schemaVersion: 1,
        type: 'message',
        workspaceScopeId: SCOPE,
        logicalSessionId: SESSION,
        seq,
        ownerEpoch: EPOCH,
        purpose: 'user',
        visibility: 'conversation',
        timestamp: '2026-12-17T10:00:00.000Z',
        correlationId: `corr-${seq}`,
        contentPolicy: 'original',
        payload: {text: `event-${seq}`},
        ...overrides,
    };
}

function startFrame({generationId = GEN, chunkIndex = 0, firstSeq = 1, previousChunk = null} = {}) {
    const start = makeChunkStartEvent({
        workspaceScopeId: SCOPE,
        logicalSessionId: SESSION,
        ownerEpoch: EPOCH,
        journalGenerationId: generationId,
        chunkIndex,
        firstSeq,
        previousChunk,
        timestamp: '2026-12-17T10:00:00.000Z',
        correlationId: 'corr-start',
    });
    return encodeFrame([start]);
}

function buildChunk({generationId = GEN, chunkIndex = 0, firstSeq = 1, previousChunk = null, events = [event(firstSeq + 1)]} = {}) {
    return Buffer.concat([
        encodeFileHeader(),
        startFrame({generationId, chunkIndex, firstSeq, previousChunk}),
        ...events.map((e) => encodeFrame([e])),
    ]);
}

function expectJournalCode(fn, code) {
    let thrown = null;
    try {
        fn();
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown, `expected ${code}`);
    assert.ok(thrown instanceof JournalError, `expected JournalError, got ${thrown?.name}`);
    assert.equal(thrown.code, code, `expected ${code}, got ${thrown.code}: ${thrown.message}`);
}

function signedRawFrame(events) {
    const payload = Buffer.from(JSON.stringify(events), 'utf8');
    const header = Buffer.alloc(48, 0);
    Buffer.from('VCF1', 'ascii').copy(header, 0);
    header.writeUInt16LE(1, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt32LE(payload.length, 8);
    header.writeUInt32LE(events.length, 12);
    createHash('sha256').update(header.subarray(0, 16)).digest().copy(header, 16);
    const body = Buffer.concat([header, payload]);
    const trailer = createHash('sha256').update(body).digest();
    return Buffer.concat([body, trailer]);
}

const isolation = createIsolatedRoot('core-framing');

const caseSpecs = [
    {
        id: 'core_framing-01',
        expected: 'torn tail and mid-file corruption are distinguished accurately',
        method: 'framing parser on encoded valid bytes, truncated tail, mid-file bit flips and short headers',
        source: sourceFor('core_framing-01'),
        run() {
            const valid = buildChunk({events: [event(2), event(3)]});
            const complete = decodeJournalChunk(valid, {mode: 'reader', expectedFirstSeq: 1, expectedSessionId: SESSION});
            assert.equal(complete.status, 'complete');
            assert.deepEqual(complete.events.map((e) => e.seq), [1, 2, 3]);
            const trailerTorn = valid.subarray(0, valid.length - 5);
            const torn = decodeJournalChunk(trailerTorn, {mode: 'reader', expectedFirstSeq: 1, expectedSessionId: SESSION});
            assert.equal(torn.status, 'torn_tail');
            assert.ok(torn.tornTail);
            assert.equal(torn.tornTail.trailerAvailable, 27);
            assert.deepEqual(torn.events.map((e) => e.seq), [1, 2]);
            assert.equal(torn.events.length, 2, 'only frames before the torn frame are verified');
            const tornCopy = Buffer.from(trailerTorn);
            decodeJournalChunk(tornCopy, {mode: 'reader'});
            assert.ok(tornCopy.equals(trailerTorn), 'reader must not truncate or mutate input bytes');
            const startLength = startFrame().length;
            const payloadTorn = valid.subarray(0, 48 + startLength + 48 + 10);
            const tornPayload = decodeJournalChunk(payloadTorn, {mode: 'reader', expectedFirstSeq: 1});
            assert.equal(tornPayload.status, 'torn_tail');
            assert.ok(tornPayload.tornTail.payloadAvailable < tornPayload.tornTail.payloadBytes);
            const corrupt = Buffer.from(valid);
            const lastByte = corrupt.length - 40; // inside the last frame payload/trailer region
            corrupt[lastByte] ^= 0xff;
            const corruptResult = decodeJournalChunk(corrupt, {mode: 'reader', expectedFirstSeq: 1});
            assert.equal(corruptResult.status, 'quarantined');
            assert.ok(['FRAME_TRAILER_HASH_MISMATCH', 'PAYLOAD_TOO_LARGE', 'INVALID_PAYLOAD_JSON', 'INVALID_UTF8'].includes(corruptResult.error.code));
            assert.equal(corruptResult.events.length, 2, 'only the verified prefix before corruption is returned');
            const shortHeader = Buffer.concat([encodeFileHeader(), valid.subarray(48, 48 + 10)]);
            const shortResult = decodeJournalChunk(shortHeader, {mode: 'reader'});
            assert.equal(shortResult.status, 'quarantined');
            assert.equal(shortResult.error.code, 'TRUNCATED_FRAME_HEADER');
            const prefixTorn = Buffer.from(valid.subarray(0, valid.length - 1));
            prefixTorn[prefixTorn.length - 1] ^= 0xff;
            const prefixResult = decodeJournalChunk(prefixTorn, {mode: 'reader'});
            assert.equal(prefixResult.status, 'quarantined');
            assert.equal(prefixResult.error.code, 'FRAME_TRAILER_PREFIX_MISMATCH');
            return {
                completeStatus: complete.status,
                tornTailStatus: torn.status,
                tornTrailerAvailable: torn.tornTail.trailerAvailable,
                payloadTornStatus: tornPayload.status,
                corruptionStatus: corruptResult.status,
                corruptionCode: corruptResult.error.code,
                shortHeaderCode: shortResult.error.code,
                trailerPrefixCode: prefixResult.error.code,
                readerMutatedBytes: false,
            };
        },
    },
    {
        id: 'core_framing-02',
        expected: 'parser never scans for magic bytes to glue an unknown hole or a missing chunk',
        method: 'framing parser with corrupted middle plus valid-looking trailing frame and chunk-chain gap calls',
        source: sourceFor('core_framing-02'),
        run() {
            const valid = buildChunk({events: [event(2), event(3)]});
            const lastFrameOffset = valid.length - encodeFrame([event(3)]).length;
            const withHole = Buffer.concat([
                valid.subarray(0, lastFrameOffset - 2),
                Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]),
                valid.subarray(lastFrameOffset),
            ]);
            const parsed = decodeJournalChunk(withHole, {mode: 'reader'});
            assert.equal(parsed.status, 'quarantined');
            assert.equal(parsed.lastValidOffset, lastFrameOffset - encodeFrame([event(2)]).length);
            assert.equal(parsed.events.some((e) => e.seq === 3), false, 'trailing valid frame after hole must not be glued');
            // Build two chained chunks, then remove the middle one.
            const chunk0 = buildChunk({events: [event(2)]});
            const previous0 = {
                index: 0,
                lastSeq: 2,
                byteLength: chunk0.length,
                sha256: sha256Hex(chunk0),
            };
            const chunk1 = buildChunk({chunkIndex: 1, firstSeq: 3, previousChunk: previous0, events: [event(4)]});
            const previous1 = {index: 1, lastSeq: 4, byteLength: chunk1.length, sha256: sha256Hex(chunk1)};
            const chunk2 = buildChunk({chunkIndex: 2, firstSeq: 5, previousChunk: previous1, events: [event(6)]});
            const metadata = {journalId: randomUUID(), journalGenerationId: GEN, genesisIndex: 0, activeChunkIndex: 2};
            const full = decodeJournalChain(
                [
                    {index: 0, name: chunkFileName(0), bytes: chunk0},
                    {index: 1, name: chunkFileName(1), bytes: chunk1},
                    {index: 2, name: chunkFileName(2), bytes: chunk2},
                ],
                metadata,
                {mode: 'reader', expectedSessionId: SESSION},
            );
            assert.equal(full.status, 'complete');
            assert.deepEqual(full.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
            expectJournalCode(
                () => decodeJournalChain([{index: 0, bytes: chunk0}, {index: 2, bytes: chunk2}], metadata),
                'MISSING_CHUNK',
            );
            const wrongPrevious = buildChunk({
                chunkIndex: 1,
                firstSeq: 3,
                previousChunk: {...previous0, sha256: 'a'.repeat(64)},
                events: [event(4)],
            });
            const mismatched = decodeJournalChain(
                [{index: 0, bytes: chunk0}, {index: 1, bytes: wrongPrevious}],
                {...metadata, activeChunkIndex: 1},
            );
            assert.equal(mismatched.status, 'quarantined');
            assert.equal(mismatched.error.code, 'CHAIN_MISMATCH');
            return {
                holeStatus: parsed.status,
                trailingFrameGlued: parsed.events.some((e) => e.seq === 3),
                chainMissingChunk: 'MISSING_CHUNK',
                chainMismatchStatus: mismatched.status,
                chainMismatchCode: mismatched.error.code,
            };
        },
    },
    {
        id: 'core_framing-03',
        expected: 'missing metadata or missing genesis/head is not reconstructed from guesses',
        method: 'chain API calls with absent metadata, absent chunk 0 and non-start first frames',
        source: sourceFor('core_framing-03'),
        run() {
            const chunk0 = buildChunk({events: [event(2)]});
            const chunk1 = buildChunk({
                chunkIndex: 1,
                firstSeq: 3,
                previousChunk: {index: 0, lastSeq: 2, byteLength: chunk0.length, sha256: sha256Hex(chunk0)},
                events: [event(4)],
            });
            const metadata = {journalId: randomUUID(), journalGenerationId: GEN, genesisIndex: 0, activeChunkIndex: 0};
            expectJournalCode(() => decodeJournalChain([{index: 0, bytes: chunk0}], null), 'METADATA_MISSING');
            expectJournalCode(() => decodeJournalChain([{index: 0, bytes: chunk0}], {}), 'METADATA_INVALID');
            expectJournalCode(
                () => decodeJournalChain([{index: 1, bytes: chunk1}], {...metadata, activeChunkIndex: 1}),
                'MISSING_GENESIS',
            );
            expectJournalCode(
                () => decodeJournalChain([{index: 0, bytes: chunk0}], {...metadata, activeChunkIndex: 1}),
                'ACTIVE_CHUNK_MISSING',
            );
            // A mismatched generation is checked inside the chunk; active index is present here.
            const wrongGenChunk = buildChunk({generationId: OTHER_GEN, events: [event(2)]});
            const wrongGen = decodeJournalChain(
                [{index: 0, bytes: wrongGenChunk}],
                {...metadata, activeChunkIndex: 0},
            );
            assert.equal(wrongGen.status, 'quarantined');
            assert.equal(wrongGen.error.code, 'GENERATION_MISMATCH');
            const noGenesisFrame = Buffer.concat([
                encodeFileHeader(),
                encodeFrame([event(1)]),
            ]);
            const noStart = decodeJournalChunk(noGenesisFrame, {mode: 'reader'});
            assert.equal(noStart.status, 'quarantined');
            assert.equal(noStart.error.code, 'MISSING_CHUNK_START');
            const twoStartEvents = Buffer.concat([
                encodeFileHeader(),
                encodeFrame([makeChunkStartEvent({
                    workspaceScopeId: SCOPE,
                    logicalSessionId: SESSION,
                    ownerEpoch: EPOCH,
                    journalGenerationId: GEN,
                    chunkIndex: 0,
                    firstSeq: 1,
                    previousChunk: null,
                }), event(2)]),
            ]);
            const badStartFrame = decodeJournalChunk(twoStartEvents, {mode: 'reader'});
            assert.equal(badStartFrame.status, 'quarantined');
            assert.equal(badStartFrame.error.code, 'MISSING_CHUNK_START');
            const shortFile = decodeJournalChunk(Buffer.alloc(10), {mode: 'reader'});
            assert.equal(shortFile.status, 'quarantined');
            assert.equal(shortFile.error.code, 'TRUNCATED_FILE_HEADER');
            const wrongMagic = Buffer.from(chunk0);
            wrongMagic[0] ^= 0xff;
            const badMagic = decodeJournalChunk(wrongMagic, {mode: 'reader'});
            assert.equal(badMagic.error.code, 'INVALID_FILE_MAGIC');
            return {
                missingMetadata: 'METADATA_MISSING',
                missingGenesis: 'MISSING_GENESIS',
                activeChunkMissing: 'ACTIVE_CHUNK_MISSING',
                wrongGeneration: wrongGen.error.code,
                missingStartFrame: noStart.error.code,
                multiEventStartFrame: badStartFrame.error.code,
                truncatedFileHeader: shortFile.error.code,
                invalidMagic: badMagic.error.code,
            };
        },
    },
    {
        id: 'core_framing-04',
        expected: 'seq/checksum/schema inconsistencies quarantine read-only without truncate; writer serializes append frames',
        method: 'parser negative frames plus real temp chunk writer with concurrent appends and short-write test double',
        source: sourceFor('core_framing-04'),
        async run() {
            const chunk0 = buildChunk({events: [event(2)]});
            const seqGapFrame = encodeFrame([event(4)]); // expects seq 3 after frame seq 2
            const seqGapBytes = Buffer.concat([chunk0, seqGapFrame]);
            const before = Buffer.from(seqGapBytes);
            const gap = decodeJournalChunk(seqGapBytes, {mode: 'reader', expectedFirstSeq: 1});
            assert.equal(gap.status, 'quarantined');
            assert.equal(gap.error.code, 'EVENT_SEQ_MISMATCH');
            assert.ok(seqGapBytes.equals(before), 'reader must not truncate bytes on seq error');
            assert.deepEqual(gap.events.map((e) => e.seq), [1, 2]);
            const schemaInvalid = Buffer.concat([
                encodeFileHeader(),
                startFrame(),
                signedRawFrame([{schemaVersion: 1, type: 'message'}]),
            ]);
            const schemaResult = decodeJournalChunk(schemaInvalid, {mode: 'reader'});
            assert.equal(schemaResult.status, 'quarantined');
            assert.equal(schemaResult.error.code, 'EVENT_SCHEMA_INVALID');
            const dup = decodeJournalChunk(
                Buffer.concat([buildChunk({events: [event(2)]}), encodeFrame([event(2)])]),
                {mode: 'reader'},
            );
            assert.equal(dup.status, 'quarantined');
            assert.equal(dup.error.code, 'EVENT_SEQ_MISMATCH');
            const unsupported = Buffer.from(chunk0);
            unsupported.writeUInt16LE(2, 8);
            const unsupportedResult = decodeJournalChunk(unsupported, {mode: 'reader'});
            assert.equal(unsupportedResult.status, 'quarantined');
            assert.equal(unsupportedResult.error.code, 'UNSUPPORTED_FILE_FORMAT');

            // Serialized append queue on a real temp file.
            const chunkPath = path.join(isolation.root, 'queue.vcj');
            const writer = await JournalChunkWriter.create(chunkPath);
            await writer.appendFrame([
                makeChunkStartEvent({
                    workspaceScopeId: SCOPE,
                    logicalSessionId: SESSION,
                    ownerEpoch: EPOCH,
                    journalGenerationId: GEN,
                    chunkIndex: 0,
                    firstSeq: 1,
                    previousChunk: null,
                    timestamp: '2026-12-17T10:00:00.000Z',
                    correlationId: 'corr-start',
                }),
            ]);
            const appends = [2, 3, 4, 5, 6].map((seq) => writer.appendFrame([event(seq)]));
            await Promise.all(appends);
            await writer.close();
            const fileBytes = readFileSync(chunkPath);
            const decoded = decodeJournalChunk(fileBytes, {mode: 'reader', expectedFirstSeq: 1, expectedSessionId: SESSION});
            assert.equal(decoded.status, 'complete');
            assert.deepEqual(decoded.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
            assert.equal(decoded.frames.length, 6);
            // Atomic batch boundary: two events in one frame.
            const batchPath = path.join(isolation.root, 'batch.vcj');
            const batchWriter = await JournalChunkWriter.create(batchPath);
            await batchWriter.appendFrame([event(1), event(2)]);
            await batchWriter.close();
            const batchBytes = readFileSync(batchPath);
            const batchDecoded = decodeJournalChunk(batchBytes, {mode: 'reader', expectedFirstSeq: 1});
            assert.equal(batchDecoded.status, 'quarantined', 'batch without chunk_started is rejected');
            // A valid batch behind the start frame keeps both events in one boundary.
            const batch2Path = path.join(isolation.root, 'batch2.vcj');
            const batch2 = await JournalChunkWriter.create(batch2Path);
            await batch2.appendFrame([makeChunkStartEvent({
                workspaceScopeId: SCOPE,
                logicalSessionId: SESSION,
                ownerEpoch: EPOCH,
                journalGenerationId: GEN,
                chunkIndex: 0,
                firstSeq: 1,
                previousChunk: null,
                timestamp: '2026-12-17T10:00:00.000Z',
                correlationId: 'corr-start',
            })]);
            await batch2.appendFrame([event(2), event(3)]);
            await batch2.close();
            const batch2Decoded = decodeJournalChunk(readFileSync(batch2Path), {mode: 'reader', expectedFirstSeq: 1});
            assert.equal(batch2Decoded.status, 'complete');
            assert.equal(batch2Decoded.frames[1].eventCount, 2);
            assert.equal(batch2Decoded.frames[1].byteLength, encodeFrame([event(2), event(3)]).length);
            assert.deepEqual(batch2Decoded.events.map((e) => e.seq), [1, 2, 3]);

            // Short write: fake handle accepts at most 3 bytes per call and must be looped.
            const target = encodeFrame([event(1)]);
            const storage = Buffer.alloc(FILE_HEADER_BYTES + target.length);
            let shortCalls = 0;
            const shortHandle = {
                async write(buffer, offset, length, position) {
                    shortCalls += 1;
                    const n = Math.min(3, length);
                    buffer.copy(storage, position, offset, offset + n);
                    return {bytesWritten: n};
                },
                async sync() {},
                async close() {},
            };
            const shortWriter = new JournalChunkWriter({handle: shortHandle, position: FILE_HEADER_BYTES});
            await shortWriter.appendFrame([event(1)]);
            assert.equal(shortCalls, Math.ceil(target.length / 3));
            assert.ok(storage.subarray(FILE_HEADER_BYTES).equals(target));
            await shortWriter.close();

            // Failure stops the queue and does not retry a whole frame.
            let failWrites = 0;
            const failingHandle = {
                async write(buffer, offset, length, position) {
                    failWrites += 1;
                    if (failWrites === 1) return {bytesWritten: 2};
                    throw new Error('disk gone');
                },
                async sync() {},
                async close() {},
            };
            const failingWriter = new JournalChunkWriter({handle: failingHandle, position: FILE_HEADER_BYTES});
            let failure = null;
            try {
                await failingWriter.appendFrame([event(1)]);
            } catch (error) {
                failure = error;
            }
            assert.ok(failure instanceof JournalError);
            assert.equal(failure.code, 'WRITE_FAILED');
            let stopped = null;
            try {
                await failingWriter.appendFrame([event(2)]);
            } catch (error) {
                stopped = error;
            }
            assert.ok(stopped instanceof JournalError);
            assert.equal(stopped.code, 'WRITER_FAILED');
            assert.equal(failWrites, 2, 'failed frame is never retried as a whole');
            return {
                seqGap: gap.error.code,
                schemaInvalid: schemaResult.error.code,
                duplicateSeq: dup.error.code,
                unsupportedFileFormat: unsupportedResult.error.code,
                queueEvents: decoded.events.map((e) => e.seq),
                atomicBatchEventCount: batch2Decoded.frames[1].eventCount,
                shortWriteCalls: shortCalls,
                failedQueueCode: failure.code,
                stoppedQueueCode: stopped.code,
            };
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`core-framing --verify failed: ${error.message}`);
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
                before: {rootExisted: true},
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
