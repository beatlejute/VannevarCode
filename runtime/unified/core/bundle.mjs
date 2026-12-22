// Canonical session bundle v1: streaming directory export/import with exact
// immutable members, source closure/provenance, chain/hash/path validation and
// explicit partial/rejected outcomes (never hollow writable-ready success).

import {
    closeSync,
    existsSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    statSync,
    writeFileSync,
    writeSync,
} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {openSessionStore} from './store.mjs';
import {decodeJournalChain} from './journal.mjs';

export const BUNDLE_FORMAT_VERSION = 1;
export const BUNDLE_SCHEMA_VERSION = 1;

export class BundleError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'BundleError';
        this.code = code;
        this.detail = detail;
    }
}

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function writeDurable(filePath, bytes) {
    mkdirSync(path.dirname(filePath), {recursive: true});
    const temp = `${filePath}.${randomUUID()}.tmp`;
    const fd = openSync(temp, 'wx');
    try {
        writeSync(fd, bytes);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    renameFile(temp, filePath);
}

function renameFile(from, to) {
    const fs = requireFs();
    fs.renameSync(from, to);
}

function requireFs() {
    // eslint-disable-next-line no-undef
    return globalThis.__vcBundleFs ?? (globalThis.__vcBundleFs = (() => {
        const nodeFs = {renameSync};
        return nodeFs;
    })());
}

// Simple local import for rename without another import line.
import * as fsModule from 'node:fs';
function renameSync(from, to) {
    fsModule.renameSync(from, to);
}

function listFiles(dir, rel = '') {
    const out = [];
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const next = rel ? `${rel}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...listFiles(full, next));
        else out.push(next);
    }
    return out;
}

function readMember(bundleDir, rel) {
    const full = path.join(bundleDir, rel);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new BundleError('REPARSE_ESCAPE', 'symlink/reparse member is not allowed', {member: rel});
    return readFileSync(full);
}

function countSourceQueue(events) {
    let queued = 0;
    let inFlight = 0;
    let unknown = 0;
    for (const event of events) {
        if (event.type === 'input_accepted') queued += 1;
        else if (event.type === 'delivery_attempt_planned') inFlight += 1;
        else if (event.type === 'delivery_unknown') unknown += 1;
    }
    return {queued, inFlight, deliveryUnknown: unknown, total: queued + inFlight + unknown};
}

export async function exportCanonicalBundle({
    sourceRoot,
    workspaceScopeId,
    logicalSessionId,
    targetDir,
    completeness = 'complete_through_cursor',
    cursorSeq,
    terminalProofs = [],
    createdAt = new Date().toISOString(),
} = {}) {
    if (typeof targetDir !== 'string' || !targetDir) throw new BundleError('INVALID_ARGUMENT', 'targetDir is required');
    let session;
    try {
        session = await openSessionStore({root: sourceRoot, workspaceScopeId, logicalSessionId, writable: false});
    } catch (error) {
        throw new BundleError('SOURCE_UNAVAILABLE', error?.message || 'cannot open source session');
    }
    if (!session.ok) {
        const code = session.error?.code || 'SOURCE_UNAVAILABLE';
        if (['SESSION_NOT_FOUND', 'METADATA_MISSING'].includes(code)) {
            throw new BundleError('MISSING_SOURCE', 'source session metadata is unavailable', {reason: code});
        }
        throw new BundleError('SOURCE_UNAVAILABLE', 'source session is not readable', {reason: code});
    }
    const store = session.store;
    const sourceEvents = store.allEvents();
    const maxSeq = sourceEvents.length ? sourceEvents[sourceEvents.length - 1].ref.seq : 0;
    const capturedSeq = Math.min(cursorSeq ?? maxSeq, maxSeq);
    const eventsUpToCursor = sourceEvents.filter((item) => item.ref.seq <= capturedSeq);
    const sessionDir = path.join(path.resolve(sourceRoot), 'scopes', workspaceScopeId, 'sessions', logicalSessionId);
    mkdirSync(path.join(targetDir, 'journal'), {recursive: true});
    mkdirSync(path.join(targetDir, 'blobs'), {recursive: true});
    const members = [];
    const journalInventory = [];
    const sessionMeta = JSON.parse(readFileSync(path.join(sessionDir, 'meta.json'), 'utf8'));
    for (const name of readdirSync(sessionDir).filter((n) => /^\d{10}\.vcj$/.test(n)).sort()) {
        const bytes = readFileSync(path.join(sessionDir, name));
        const rel = `journal/${name}`;
        writeDurable(path.join(targetDir, rel), bytes);
        const entry = {memberRef: rel, name, byteLength: bytes.length, sha256: sha256(bytes)};
        journalInventory.push(entry);
        members.push({relativePath: rel, size: bytes.length, sha256: entry.sha256, role: 'journal'});
    }
    const blobs = [];
    const objectsDir = path.join(path.resolve(sourceRoot), 'blobs', 'objects');
    if (existsSync(objectsDir)) {
        for (const name of readdirSync(objectsDir).sort()) {
            const file = path.join(objectsDir, name);
            const bytes = readFileSync(file);
            const digest = sha256(bytes);
            const rel = `blobs/${digest}`;
            if (!existsSync(path.join(targetDir, rel))) writeDurable(path.join(targetDir, rel), bytes);
            blobs.push({sha256: digest, size: bytes.length, memberRef: rel});
            if (!members.some((m) => m.relativePath === rel)) members.push({relativePath: rel, size: bytes.length, sha256: digest, role: 'blob'});
        }
    }
    const importSources = [];
    const importsRoot = path.join(path.resolve(sourceRoot), 'imports');
    if (existsSync(importsRoot)) {
        for (const digestName of readdirSync(importsRoot).sort()) {
            const unitDir = path.join(importsRoot, digestName);
            if (!lstatSync(unitDir).isDirectory()) continue;
            const unitMembers = [];
            for (const rel of listFiles(unitDir).sort()) {
                const bytes = readFileSync(path.join(unitDir, rel));
                const bundleRel = `imports/${digestName}/${rel}`;
                writeDurable(path.join(targetDir, bundleRel), bytes);
                const member = {relativePath: bundleRel, size: bytes.length, sha256: sha256(bytes), role: 'provenance-source'};
                members.push(member);
                unitMembers.push(member);
            }
            importSources.push({sourceManifestDigest: digestName, role: 'provenance-only', members: unitMembers});
        }
    }
    const proofInventory = [];
    for (const proof of terminalProofs) {
        if (!proof || !proof.envelope) continue;
        const envelopeBytes = Buffer.isBuffer(proof.envelope) ? proof.envelope : Buffer.from(JSON.stringify(proof.envelope));
        const artifactBytes = proof.artifact ? (Buffer.isBuffer(proof.artifact) ? proof.artifact : Buffer.from(JSON.stringify(proof.artifact))) : null;
        const envSha = sha256(envelopeBytes);
        const envRel = `blobs/${envSha}`;
        writeDurable(path.join(targetDir, envRel), envelopeBytes);
        members.push({relativePath: envRel, size: envelopeBytes.length, sha256: envSha, role: 'terminal-proof'});
        const entry = {
            sourceRef: proof.sourceRef ?? null,
            role: 'provenance-only',
            envelope: {memberRef: envRel, size: envelopeBytes.length, sha256: envSha},
            artifact: null,
        };
        if (artifactBytes) {
            const artSha = sha256(artifactBytes);
            const artRel = `blobs/${artSha}`;
            writeDurable(path.join(targetDir, artRel), artifactBytes);
            members.push({relativePath: artRel, size: artifactBytes.length, sha256: artSha, role: 'terminal-proof'});
            entry.artifact = {memberRef: artRel, size: artifactBytes.length, sha256: artSha, artifactId: proof.artifactId ?? artSha};
        }
        proofInventory.push(entry);
    }
    const manifest = {
        formatVersion: BUNDLE_FORMAT_VERSION,
        schemaVersion: BUNDLE_SCHEMA_VERSION,
        exportId: randomUUID(),
        createdAt,
        source: {
            workspaceScopeId,
            logicalSessionId,
            journalId: store.journalId,
            journalGenerationId: store.journalGenerationId,
            authority: 'local',
            journalMeta: {
                journalId: store.journalId,
                journalGenerationId: store.journalGenerationId,
                genesisIndex: 0,
                activeChunkIndex: sessionMeta.activeChunkIndex ?? 0,
            },
        },
        capturedCursor: capturedSeq,
        completeness,
        exclusions: completeness === 'complete_through_cursor' ? [] : [{reason: 'verified_prefix_only'}],
        journal: journalInventory,
        blobs,
        importSources,
        terminalProofs: proofInventory,
        members,
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    writeDurable(path.join(targetDir, 'manifest.json'), manifestBytes);
    return {
        ok: true,
        status: 'exported',
        bundleDir: path.resolve(targetDir),
        manifestDigest: sha256(manifestBytes),
        manifest,
        sourceQueueCounts: countSourceQueue(eventsUpToCursor.map((e) => e.event)),
        exportedEventCount: eventsUpToCursor.length,
        capturedCursor: capturedSeq,
        terminalProofs: proofInventory,
    };
}

function validateMemberPaths(bundleDir, manifest) {
    const required = new Set(['manifest.json']);
    const all = listFiles(bundleDir);
    for (const rel of all) {
        if (path.isAbsolute(rel) || rel.split('/').includes('..') || rel.includes('\\')) {
            throw new BundleError('PATH_ESCAPE', 'bundle member path is unsafe', {member: rel});
        }
        const stat = lstatSync(path.join(bundleDir, rel));
        if (stat.isSymbolicLink()) throw new BundleError('REPARSE_ESCAPE', 'bundle member is a symlink/reparse point', {member: rel});
    }
    return {all, required};
}

function verifyMembers(bundleDir, manifest) {
    const reasons = [];
    const members = Array.isArray(manifest.members) ? manifest.members : [];
    if (members.length === 0) reasons.push({code: 'MISSING_MEMBERS', detail: 'manifest has no member inventory'});
    for (const member of members) {
        const rel = member.relativePath;
        if (typeof rel !== 'string' || path.isAbsolute(rel) || rel.split('/').includes('..') || rel.includes('\\')) {
            throw new BundleError('PATH_ESCAPE', 'unsafe member relativePath in manifest', {member: rel});
        }
        const full = path.join(bundleDir, rel);
        if (!existsSync(full)) {
            reasons.push({code: 'MISSING_MANDATORY_MEMBER', member: rel});
            continue;
        }
        const stat = lstatSync(full);
        if (stat.isSymbolicLink()) throw new BundleError('REPARSE_ESCAPE', 'member is symlink', {member: rel});
        const bytes = readFileSync(full);
        if (bytes.length !== member.size || sha256(bytes) !== member.sha256) {
            throw new BundleError('HASH_MISMATCH', 'member bytes do not match manifest size/hash', {member: rel});
        }
    }
    for (const blob of manifest.blobs ?? []) {
        const full = path.join(bundleDir, 'blobs', blob.sha256);
        if (!existsSync(full)) {
            reasons.push({code: 'MISSING_MANDATORY_BLOB', sha256: blob.sha256});
        } else if (sha256(readFileSync(full)) !== blob.sha256) {
            throw new BundleError('HASH_MISMATCH', 'blob content hash mismatch', {sha256: blob.sha256});
        }
    }
    for (const proof of manifest.terminalProofs ?? []) {
        for (const part of [proof.envelope, proof.artifact]) {
            if (!part) continue;
            const full = path.join(bundleDir, part.memberRef);
            if (!existsSync(full)) reasons.push({code: 'MISSING_MANDATORY_PROOF_MEMBER', member: part.memberRef});
        }
    }
    return reasons;
}

export async function importCanonicalBundle({
    bundleDir,
    targetRootDir,
    workspaceScopeId,
    targetLogicalSessionId = randomUUID(),
    provider,
} = {}) {
    if (typeof bundleDir !== 'string' || typeof targetRootDir !== 'string') {
        throw new BundleError('INVALID_ARGUMENT', 'bundleDir and targetRootDir are required');
    }
    const manifestPath = path.join(bundleDir, 'manifest.json');
    if (!existsSync(manifestPath)) return {ok: false, status: 'partial', writableReady: false, reasons: [{code: 'MISSING_MANIFEST'}]};
    const manifestBytes = readFileSync(manifestPath);
    const manifestDigest = sha256(manifestBytes);
    let manifest;
    try {
        manifest = JSON.parse(manifestBytes.toString('utf8'));
    } catch {
        throw new BundleError('INVALID_MANIFEST', 'manifest is not valid JSON');
    }
    if (manifest.formatVersion !== BUNDLE_FORMAT_VERSION || manifest.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
        throw new BundleError('UNSUPPORTED_BUNDLE_VERSION', 'unsupported bundle format/schema version');
    }
    validateMemberPaths(bundleDir, manifest);
    const memberReasons = verifyMembers(bundleDir, manifest);
    if (memberReasons.length > 0) {
        return {ok: false, status: 'partial', writableReady: false, reasons: memberReasons, manifestDigest};
    }
    if (manifest.completeness !== 'complete_through_cursor') {
        return {
            ok: false,
            status: 'partial',
            writableReady: false,
            reasons: [{code: 'INCOMPLETE_BUNDLE', completeness: manifest.completeness}],
            manifestDigest,
        };
    }
    const chunks = (manifest.journal ?? []).map((entry) => ({
        index: Number(entry.name.slice(0, 10)),
        name: entry.name,
        bytes: readMember(bundleDir, `journal/${entry.name}`),
    }));
    let chain;
    try {
        chain = decodeJournalChain(chunks, manifest.source.journalMeta, {mode: 'reader'});
    } catch (error) {
        throw new BundleError('CHAIN_INVALID', 'bundle journal chain validation failed', {reason: error?.code || error?.message});
    }
    if (chain.status !== 'complete') {
        return {ok: false, status: 'partial', writableReady: false, reasons: [{code: 'JOURNAL_QUARANTINED', reason: chain.error?.code || chain.status}], manifestDigest};
    }
    const sourceEvents = chain.events.filter((event) => !['journal_chunk_started', 'owner_acquired', 'ref_mapping_started', 'ref_mapping_batch', 'ref_mapping_committed', 'import_provenance'].includes(event.type));
    const targetImportsDir = path.join(path.resolve(targetRootDir), 'imports', manifestDigest);
    if (!existsSync(targetImportsDir)) {
        for (const rel of listFiles(bundleDir).sort()) {
            if (rel === 'manifest.json') continue;
            const bytes = readFileSync(path.join(bundleDir, rel));
            writeDurable(path.join(targetImportsDir, rel), bytes);
        }
        writeDurable(path.join(targetImportsDir, 'manifest.json'), manifestBytes);
    }
    const targetOpen = await openSessionStore({
        root: targetRootDir,
        workspaceScopeId,
        logicalSessionId: targetLogicalSessionId,
        writable: true,
        provider,
    });
    if (!targetOpen.ok) {
        return {ok: false, status: 'target_unavailable', writableReady: false, reason: targetOpen.error?.code};
    }
    const store = targetOpen.store;
    try {
        const importedEvents = sourceEvents.map((event) => {
            const alreadyHistorical = event.type === 'history_imported';
            return {
                type: 'history_imported',
                purpose: event.purpose ?? 'user',
                visibility: 'conversation',
                timestamp: event.timestamp,
                correlationId: event.correlationId,
                contentPolicy: event.contentPolicy ?? 'original',
                payload: {
                    sourceEventRef: alreadyHistorical
                        ? event.payload?.sourceEventRef
                        : {
                              journalId: manifest.source.journalId,
                              journalGenerationId: manifest.source.journalGenerationId,
                              seq: event.seq,
                          },
                    sourceType: alreadyHistorical ? event.payload?.sourceType ?? 'message' : event.type,
                    content: alreadyHistorical ? event.payload?.content : event.payload,
                    historicalOnly: true,
                    grantsRevived: false,
                },
            };
        });
        const continuationOf = {
            sourceScopeId: manifest.source.workspaceScopeId ?? null,
            sourceLogicalSessionId: manifest.source.logicalSessionId,
            sourceJournalGenerationId: manifest.source.journalGenerationId,
            verifiedCursor: manifest.capturedCursor,
            sourceManifestDigest: manifestDigest,
        };
        const appended = importedEvents.length > 0 ? await store.append(importedEvents) : [];
        const provenance = await store.append([
            {
                type: 'import_provenance',
                purpose: 'system',
                visibility: 'internal',
                timestamp: new Date().toISOString(),
                correlationId: `import-${manifestDigest}`,
                contentPolicy: 'reference',
                payload: {
                    manifestDigest,
                    continuationOf,
                    sourceQueueCountsAtCursor: countSourceQueue(sourceEvents),
                    targetQueueNeverPopulated: true,
                    importedEventCount: importedEvents.length,
                    terminalProofsProvenanceOnly: manifest.terminalProofs ?? [],
                    importSourceClosure: manifest.importSources ?? [],
                },
            },
        ]);
        return {
            ok: true,
            status: 'imported',
            writableReady: true,
            manifestDigest,
            targetLogicalSessionId: store.logicalSessionId,
            targetJournalId: store.journalId,
            targetJournalGenerationId: store.journalGenerationId,
            importedEventCount: importedEvents.length,
            provenanceRef: provenance[0],
            importedRefs: appended,
            continuationOf,
            queue: {entries: 0, bytes: 0},
            grantsRevived: false,
            nativeResumeRefsRevived: false,
        };
    } finally {
        await store.close();
    }
}

export function createDraftFromHistoricalInput(store, sourceEventRef) {
    const inputId = `input-${randomUUID()}`;
    const draft = {inputId, attemptId: null, state: 'draft', sourceEventRef};
    return {ok: true, draft, newIdentity: true};
}
