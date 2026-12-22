// Terminal retirement: bounded inline/artifact proof carrier, durable ordering
// (artifact -> envelope -> provider GC -> physical deletion), review_required
// handling distinguished from runtimeCleanupStatus and imported terminalProof
// provenance inventory.

import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
    writeSync,
} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {
    ARTIFACT_CEILING_BYTES,
    MAX_TERMINAL_ENVELOPE_BYTES,
    utf8Bytes,
    validateTerminalProof,
} from '../contracts/index.mjs';

export const RETIREMENT_SCHEMA_VERSION = 1;

export class RetirementError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'RetirementError';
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
        let written = 0;
        while (written < bytes.length) {
            const n = writeSync(fd, bytes, written, bytes.length - written);
            if (!n) throw new RetirementError('WRITE_FAILED', 'short write');
            written += n;
        }
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    renameSync(temp, filePath);
}

export function buildRetirementEnvelope({requiredFacts, baseEnvelope, artifactCapBytes = ARTIFACT_CEILING_BYTES, artifactDir} = {}) {
    if (!baseEnvelope || typeof baseEnvelope !== 'object') throw new RetirementError('INVALID_ARGUMENT', 'baseEnvelope is required');
    const declaredBounds = {maxEncodedBytes: MAX_TERMINAL_ENVELOPE_BYTES, artifactCapBytes};
    const envelopeBase = {...baseEnvelope, declaredBounds};
    const inline = {...envelopeBase, closure: requiredFacts};
    let inlineBytes;
    try {
        inlineBytes = utf8Bytes(inline);
    } catch (error) {
        throw new RetirementError('INVALID_FACTS', 'required proof facts are not JSON serialisable', {reason: error?.message});
    }
    if (inlineBytes <= MAX_TERMINAL_ENVELOPE_BYTES) {
        validateTerminalProof(inline);
        return {inline: true, envelope: inline, envelopeBytes: inlineBytes, artifact: null};
    }
    if (typeof artifactDir !== 'string' || !artifactDir) throw new RetirementError('INVALID_ARGUMENT', 'artifactDir is required for inline overflow');
    const artifactBytes = Buffer.from(`${JSON.stringify(requiredFacts)}\n`, 'utf8');
    if (artifactBytes.length > artifactCapBytes || artifactBytes.length > ARTIFACT_CEILING_BYTES) {
        throw new RetirementError('PROOF_BOUND_EXCEEDED', 'required facts exceed declared artifact cap', {
            artifactBytes: artifactBytes.length,
            artifactCapBytes,
        });
    }
    const artifactId = `artifact-${sha256(Buffer.from(`${envelopeBase.retirementId}:${envelopeBase.runtimeId}`)).slice(0, 24)}`;
    const artifactSha = sha256(artifactBytes);
    const artifactPath = path.join(artifactDir, 'evidence', `${artifactId}.json`);
    const envelope = {
        ...envelopeBase,
        evidenceRef: {
            schemaVersion: 1,
            artifactId,
            sha256: artifactSha,
            encodedBytes: artifactBytes.length,
        },
    };
    validateTerminalProof(envelope);
    return {
        inline: false,
        envelope,
        envelopeBytes: utf8Bytes(envelope),
        artifact: {artifactId, path: artifactPath, bytes: artifactBytes, sha256: artifactSha, encodedBytes: artifactBytes.length},
    };
}

export function executeTerminalRetirement({
    storeRoot,
    sessionId,
    runtimeId,
    baseEnvelope,
    requiredFacts,
    sourceDir,
    artifactCapBytes = ARTIFACT_CEILING_BYTES,
    hooks = {},
    providerGc,
} = {}) {
    if (typeof storeRoot !== 'string' || !sessionId || !runtimeId) throw new RetirementError('INVALID_ARGUMENT', 'storeRoot, sessionId and runtimeId are required');
    const root = path.resolve(storeRoot);
    const tombstoneDir = path.join(root, 'tombstones', sessionId);
    const artifactDir = tombstoneDir;
    const plan = buildRetirementEnvelope({
        requiredFacts,
        baseEnvelope: {...baseEnvelope, deletionMarker: baseEnvelope?.deletionMarker ?? `deletion-${sessionId}`},
        artifactCapBytes,
        artifactDir,
    });
    const envelopePath = path.join(tombstoneDir, 'cleanup', `${runtimeId}.json`);
    const envelopeBytes = Buffer.from(`${JSON.stringify(plan.envelope)}\n`, 'utf8');
    try {
        if (plan.artifact) {
            if (existsSync(plan.artifact.path)) {
                const existing = readFileSync(plan.artifact.path);
                if (sha256(existing) !== plan.artifact.sha256) throw new RetirementError('ARTIFACT_CONFLICT', 'existing artifact bytes differ');
            } else {
                if (hooks.beforeArtifact) hooks.beforeArtifact(plan);
                writeDurable(plan.artifact.path, plan.artifact.bytes);
            }
            if (hooks.afterArtifact) hooks.afterArtifact(plan);
        }
        if (!existsSync(envelopePath)) {
            if (hooks.beforeEnvelope) hooks.beforeEnvelope(plan);
            writeDurable(envelopePath, envelopeBytes);
        } else {
            const existing = readFileSync(envelopePath);
            if (!existing.equals(envelopeBytes)) throw new RetirementError('ENVELOPE_CONFLICT', 'existing terminal envelope differs');
        }
        if (hooks.afterEnvelope) hooks.afterEnvelope(plan);
        if (typeof providerGc === 'function') providerGc({runtimeId, sessionId, envelopePath});
        if (hooks.afterProviderGc) hooks.afterProviderGc(plan);
        if (sourceDir && existsSync(sourceDir)) {
            if (hooks.beforeSourceDelete) hooks.beforeSourceDelete(plan);
            rmSync(sourceDir, {recursive: true, force: true});
            if (existsSync(sourceDir)) throw new RetirementError('SOURCE_DELETE_FAILED', 'source directory still exists');
        }
        if (hooks.afterSourceDelete) hooks.afterSourceDelete(plan);
        return {
            ok: true,
            state: 'retired',
            runtimeCleanupStatus: baseEnvelope?.runtimeCleanupStatus ?? 'clean',
            envelopePath,
            envelopeBytes: envelopeBytes.length,
            artifactPath: plan.artifact?.path ?? null,
            artifactBytes: plan.artifact?.encodedBytes ?? 0,
            inline: plan.inline,
            retirementId: plan.envelope.retirementId,
            evidenceRef: plan.envelope.evidenceRef ?? null,
            ordering: ['artifact', 'envelope', 'providerGc', 'sourceDeletion'],
        };
    } catch (error) {
        if (error instanceof RetirementError) throw error;
        throw new RetirementError(error?.code || 'RETIREMENT_FAILED', 'terminal retirement did not complete', {
            reason: error?.message,
            sourcePreserved: sourceDir ? existsSync(sourceDir) : null,
        });
    }
}

export function evaluateRetirementProof({completion, envelope, runtimeCleanupStatus = 'clean'} = {}) {
    let validation;
    try {
        validation = validateTerminalProof(envelope);
    } catch (error) {
        const reasonCode = error?.code === 'PROOF_BOUND_EXCEEDED' ? 'PROOF_BOUND_EXCEEDED' : 'RETIREMENT_PROOF_INVALID';
        return Object.freeze({
            decision: completion?.deadConfirmed ? completion.decision : 'cleanup_unknown',
            durableCompletionPreserved: Boolean(completion?.deadConfirmed),
            retirementState: 'review_required',
            reasonCode,
            runtimeCleanupStatus,
            historyLedgerSeparate: true,
            validationError: error?.code || error?.message,
        });
    }
    if (!completion || completion.deadConfirmed !== true) {
        return Object.freeze({
            decision: 'cleanup_unknown',
            durableCompletionPreserved: false,
            retirementState: 'pending',
            reasonCode: 'NO_ADMITTED_COMPLETION',
            runtimeCleanupStatus,
            historyLedgerSeparate: true,
            envelopeBytes: validation.bytes,
        });
    }
    const coverage = completion.coverage ?? envelope.coverage;
    if (completion.reasonCode === 'COVERAGE_MISMATCH' || completion.coverageMismatch === true) {
        return Object.freeze({
            decision: completion.decision,
            durableCompletionPreserved: true,
            retirementState: 'review_required',
            reasonCode: 'COVERAGE_MISMATCH',
            runtimeCleanupStatus,
            historyLedgerSeparate: true,
            envelopeBytes: validation.bytes,
        });
    }
    return Object.freeze({
        decision: completion.decision,
        durableCompletionPreserved: true,
        retirementState: 'ready',
        reasonCode: null,
        runtimeCleanupStatus,
        historyLedgerSeparate: true,
        envelopeBytes: validation.bytes,
        coverage,
    });
}

export function reAdmitRetirement({state, evidence, recheckOnly = false} = {}) {
    if (state?.retirementState !== 'review_required' && recheckOnly) {
        return Object.freeze({retirementState: state?.retirementState ?? 'pending', cleared: false, reason: 'NOT_REVIEW_REQUIRED'});
    }
    if (recheckOnly || !evidence) {
        return Object.freeze({
            retirementState: 'review_required',
            cleared: false,
            reason: recheckOnly ? 'RECHECK_ALONE_CANNOT_CLEAR_REVIEW' : 'EVIDENCE_REQUIRED',
            previousReasonCode: state?.reasonCode ?? null,
        });
    }
    if (evidence.schemaVersion !== 1 || evidence.schemaValid !== true) {
        return Object.freeze({retirementState: 'review_required', cleared: false, reason: 'SCHEMA_INVALID'});
    }
    if (evidence.withinBounds !== true) {
        return Object.freeze({retirementState: 'review_required', cleared: false, reason: 'PROOF_BOUND_EXCEEDED'});
    }
    if (evidence.coverageComplete !== true) {
        return Object.freeze({retirementState: 'review_required', cleared: false, reason: 'COVERAGE_MISMATCH'});
    }
    if (evidence.admitted !== true) {
        return Object.freeze({retirementState: 'review_required', cleared: false, reason: 'NOT_ADMITTED'});
    }
    return Object.freeze({
        retirementState: 'ready',
        cleared: true,
        reason: null,
        evidenceId: evidence.evidenceId ?? null,
        previousReasonCode: state?.reasonCode ?? null,
    });
}

export function collectReachableTerminalProofs({events = [], storeRoot} = {}) {
    const root = path.resolve(storeRoot);
    const reachable = new Map();
    for (const item of events) {
        const event = item.event ?? item;
        if (event.type !== 'terminal_retirement_ref') continue;
        const payload = event.payload ?? {};
        const retirementId = payload.retirementId;
        if (typeof retirementId !== 'string') continue;
        if (!reachable.has(retirementId)) reachable.set(retirementId, payload);
    }
    const proofs = [];
    for (const [retirementId, payload] of reachable.entries()) {
        const sessionId = payload.logicalSessionId ?? payload.sessionId;
        const runtimeId = payload.runtimeId;
        if (!sessionId || !runtimeId) continue;
        const envelopePath = path.join(root, 'tombstones', sessionId, 'cleanup', `${runtimeId}.json`);
        const envelopeBytes = readFileSync(envelopePath);
        const envelope = JSON.parse(envelopeBytes.toString('utf8'));
        let artifactBytes = null;
        if (envelope.evidenceRef) {
            const artifactPath = path.join(root, 'tombstones', sessionId, 'evidence', `${envelope.evidenceRef.artifactId}.json`);
            artifactBytes = readFileSync(artifactPath);
            if (sha256(artifactBytes) !== envelope.evidenceRef.sha256) throw new RetirementError('HASH_MISMATCH', 'retained artifact hash mismatch');
        }
        proofs.push({
            sourceRef: {retirementId, sessionId, runtimeId},
            envelope: envelopeBytes,
            artifact: artifactBytes,
            artifactId: envelope.evidenceRef?.artifactId ?? null,
        });
    }
    return proofs;
}
