import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {
    JournalChunkWriter,
    JournalError,
    chunkFileName,
    decodeJournalChain,
    decodeJournalChunk,
    encodeFileHeader,
    encodeFrame,
    makeChunkStartEvent,
    sha256Hex,
} from '../../runtime/unified/core/journal.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'core_framing_AUTO';
const JOURNAL = 'runtime/unified/core/journal.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/core-framing.test.mjs';
const SOURCE_PATHS = [JOURNAL, CONTRACTS, SELF];
const source = () => sourceOf([JOURNAL, CONTRACTS, SELF]);
const GEN = '66666666-6666-4666-8666-666666666666';
const OTHER_GEN = '77777777-7777-4777-8777-777777777777';
const SESSION = 'session-auto';
const SCOPE = 'scope-auto';
const EPOCH = 2;
const isolation = createIsolatedRoot('core-framing-auto');
const cases = [];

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

function startFrame({chunkIndex = 0, firstSeq = 1, previousChunk = null, generationId = GEN} = {}) {
    return encodeFrame([
        makeChunkStartEvent({
            workspaceScopeId: SCOPE,
            logicalSessionId: SESSION,
            ownerEpoch: EPOCH,
            journalGenerationId: generationId,
            chunkIndex,
            firstSeq,
            previousChunk,
            timestamp: '2026-12-17T10:00:00.000Z',
            correlationId: 'corr-start',
        }),
    ]);
}

function buildChunk({chunkIndex = 0, firstSeq = 1, previousChunk = null, generationId = GEN, events = [event(firstSeq + 1)]} = {}) {
    return Buffer.concat([encodeFileHeader(), startFrame({chunkIndex, firstSeq, previousChunk, generationId}), ...events.map((e) => encodeFrame([e]))]);
}

function journalError(fn, code) {
    let thrown = null;
    try {
        fn();
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown instanceof JournalError);
    assert.equal(thrown.code, code);
}

test('core_framing_AUTO-01 distinguishes torn tail from mid-file corruption', async () => {
    await recordCase(cases, {
        id: 'core_framing_AUTO-01',
        expected: 'EOF inside a valid frame header/payload/trailer is torn_tail; checksum/schema damage elsewhere is quarantined',
        method: 'decodeJournalChunk on valid, truncated and corrupted fixture bytes',
        source: source(),
        run() {
            const valid = buildChunk({events: [event(2)]});
            const complete = decodeJournalChunk(valid, {mode: 'reader', expectedFirstSeq: 1, expectedSessionId: SESSION});
            assert.equal(complete.status, 'complete');
            const tornBytes = valid.subarray(0, valid.length - 3);
            const torn = decodeJournalChunk(tornBytes, {mode: 'reader', expectedFirstSeq: 1});
            assert.equal(torn.status, 'torn_tail');
            assert.equal(torn.tornTail.trailerAvailable, 29);
            assert.deepEqual(torn.events.map((e) => e.seq), [1]);
            assert.equal(torn.lastValidOffset, 48 + startFrame().length);
            const corrupt = Buffer.from(valid);
            corrupt[corrupt.length - 36] ^= 0xaa;
            const bad = decodeJournalChunk(corrupt, {mode: 'reader', expectedFirstSeq: 1});
            assert.equal(bad.status, 'quarantined');
            assert.equal(bad.error.code, 'FRAME_TRAILER_HASH_MISMATCH');
            return {complete: complete.status, tornTail: torn.status, corrupt: bad.status, corruptCode: bad.error.code};
        },
    });
});

test('core_framing_AUTO-02 never scans magic to bridge an unknown hole', async () => {
    await recordCase(cases, {
        id: 'core_framing_AUTO-02',
        expected: 'a corrupted middle followed by a valid frame is not glued; missing chain chunks fail typed',
        method: 'decodeJournalChunk with hole and decodeJournalChain with missing middle chunk',
        source: source(),
        run() {
            const frame2 = encodeFrame([event(2)]);
            const valid = buildChunk({events: [event(2)]});
            const lastOffset = valid.length - frame2.length;
            const holed = Buffer.concat([valid.subarray(0, lastOffset - 1), Buffer.from([0xff, 0xee, 0xdd]), frame2]);
            const parsed = decodeJournalChunk(holed, {mode: 'reader'});
            assert.equal(parsed.status, 'quarantined');
            assert.equal(parsed.events.some((e) => e.seq === 2), false);
            const chunk0 = buildChunk({events: [event(2)]});
            const chunk1 = buildChunk({
                chunkIndex: 1,
                firstSeq: 3,
                previousChunk: {index: 0, lastSeq: 2, byteLength: chunk0.length, sha256: sha256Hex(chunk0)},
                events: [event(4)],
            });
            const metadata = {journalId: randomUUID(), journalGenerationId: GEN, genesisIndex: 0, activeChunkIndex: 1};
            const withGap = decodeJournalChain(
                [{index: 0, bytes: chunk0}, {index: 1, bytes: chunk1}],
                metadata,
                {expectedSessionId: SESSION},
            );
            assert.equal(withGap.status, 'complete');
            assert.deepEqual(withGap.events.map((e) => e.seq), [1, 2, 3, 4]);
            journalError(() => decodeJournalChain([{index: 0, bytes: chunk0}], {...metadata}), 'ACTIVE_CHUNK_MISSING');
            journalError(() => decodeJournalChain([{index: 1, bytes: chunk1}], metadata), 'MISSING_GENESIS');
            return {holeQuarantined: parsed.status, trailingFrameVisible: parsed.events.some((e) => e.seq === 2)};
        },
    });
});

test('core_framing_AUTO-03 missing metadata/head is not reconstructed', async () => {
    await recordCase(cases, {
        id: 'core_framing_AUTO-03',
        expected: 'missing metadata, missing genesis chunk and non-start frames yield typed errors/quarantine',
        method: 'decodeJournalChain/decodeJournalChunk with absent or malformed metadata and first frames',
        source: source(),
        run() {
            const chunk0 = buildChunk({events: [event(2)]});
            journalError(() => decodeJournalChain([{index: 0, bytes: chunk0}], null), 'METADATA_MISSING');
            journalError(() => decodeJournalChain([{index: 0, bytes: chunk0}], {journalId: 'x'}), 'METADATA_INVALID');
            const noStart = decodeJournalChunk(Buffer.concat([encodeFileHeader(), encodeFrame([event(1)])]), {mode: 'reader'});
            assert.equal(noStart.status, 'quarantined');
            assert.equal(noStart.error.code, 'MISSING_CHUNK_START');
            const wrongGen = decodeJournalChain(
                [{index: 0, bytes: buildChunk({generationId: OTHER_GEN, events: [event(2)]})}],
                {journalId: randomUUID(), journalGenerationId: GEN, genesisIndex: 0, activeChunkIndex: 0},
            );
            assert.equal(wrongGen.status, 'quarantined');
            assert.equal(wrongGen.error.code, 'GENERATION_MISMATCH');
            const truncated = decodeJournalChunk(Buffer.alloc(12), {mode: 'reader'});
            assert.equal(truncated.error.code, 'TRUNCATED_FILE_HEADER');
            return {metadataMissing: 'METADATA_MISSING', noStart: noStart.error.code, wrongGeneration: wrongGen.error.code, truncated: truncated.error.code};
        },
    });
});

test('core_framing_AUTO-04 seq/checksum/schema inconsistencies quarantine without truncate; writer serializes', async () => {
    await recordCase(cases, {
        id: 'core_framing_AUTO-04',
        expected: 'inconsistent frames are typed read-only, input bytes unchanged, writer queue and short writes are handled',
        method: 'parser negative frames, real temp chunk writer with concurrent appends, short-write test double',
        source: source(),
        async run() {
            const chunk = buildChunk({events: [event(2)]});
            const gapBytes = Buffer.concat([chunk, encodeFrame([event(4)])]);
            const before = Buffer.from(gapBytes);
            const gap = decodeJournalChunk(gapBytes, {mode: 'reader'});
            assert.equal(gap.status, 'quarantined');
            assert.equal(gap.error.code, 'EVENT_SEQ_MISMATCH');
            assert.ok(gapBytes.equals(before));
            const badChecksum = Buffer.from(chunk);
            badChecksum[badChecksum.length - 1] ^= 0x1;
            const checksum = decodeJournalChunk(badChecksum, {mode: 'reader'});
            assert.equal(checksum.error.code, 'FRAME_TRAILER_HASH_MISMATCH');
            const raw = Buffer.from(JSON.stringify([{schemaVersion: 1, type: 'message'}]));
            const header = Buffer.alloc(48);
            Buffer.from('VCF1', 'ascii').copy(header, 0);
            header.writeUInt16LE(1, 4);
            header.writeUInt32LE(raw.length, 8);
            header.writeUInt32LE(1, 12);
            createHash('sha256').update(header.subarray(0, 16)).digest().copy(header, 16);
            const body = Buffer.concat([header, raw]);
            const signedBadSchema = Buffer.concat([encodeFileHeader(), startFrame(), body, createHash('sha256').update(body).digest()]);
            const schema = decodeJournalChunk(signedBadSchema, {mode: 'reader'});
            assert.equal(schema.error.code, 'EVENT_SCHEMA_INVALID');

            const file = path.join(isolation.root, 'auto-queue.vcj');
            const writer = await JournalChunkWriter.create(file);
            await writer.appendFrame([makeChunkStartEvent({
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
            await Promise.all([2, 3, 4].map((seq) => writer.appendFrame([event(seq)])));
            await writer.close();
            const decoded = decodeJournalChunk(readFileSync(file), {mode: 'reader', expectedSessionId: SESSION});
            assert.equal(decoded.status, 'complete');
            assert.deepEqual(decoded.events.map((e) => e.seq), [1, 2, 3, 4]);
            const target = encodeFrame([event(1)]);
            const storage = Buffer.alloc(48 + target.length);
            let writes = 0;
            const shortHandle = {
                async write(buffer, offset, length, position) {
                    writes += 1;
                    const n = Math.min(2, length);
                    buffer.copy(storage, position, offset, offset + n);
                    return {bytesWritten: n};
                },
                async sync() {},
                async close() {},
            };
            const shortWriter = new JournalChunkWriter({handle: shortHandle, position: 48});
            await shortWriter.appendFrame([event(1)]);
            assert.ok(storage.subarray(48).equals(target));
            assert.equal(writes, Math.ceil(target.length / 2));
            await shortWriter.close();
            return {
                seqGap: gap.error.code,
                checksum: checksum.error.code,
                schema: schema.error.code,
                queueSeq: decoded.events.map((e) => e.seq),
                shortWriteCalls: writes,
            };
        },
    });
});

after(() => {
    const cleanup = isolation.cleanup();
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
