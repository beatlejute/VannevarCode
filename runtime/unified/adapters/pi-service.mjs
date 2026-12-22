// Unified Pi RPC service helpers: incremental framing/correlation, error
// preservation, native attempt acceptance, heartbeat/stale guards, verified
// model mapping and unknown-status honesty.

import {createHash} from 'node:crypto';
import {ADAPTER_VERSION} from './pi.mjs';

export const PI_SERVICE_SCHEMA_VERSION = 1;
export const PI_ACCEPTANCE_PREDICATE = Object.freeze({id: 'pi-rpc-native-acceptance', version: 1});

function digest(value) {
    return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

export class PiRpcBuffer {
    #buffer = '';
    #decoder = new TextDecoder();

    feed(chunk) {
        const text = Buffer.isBuffer(chunk) ? this.#decoder.decode(chunk, {stream: true}) : String(chunk);
        this.#buffer += text;
        const frames = [];
        const errors = [];
        for (;;) {
            const idx = this.#buffer.indexOf('\n');
            if (idx < 0) break;
            const line = this.#buffer.slice(0, idx).trim();
            this.#buffer = this.#buffer.slice(idx + 1);
            if (!line) continue;
            try {
                frames.push(JSON.parse(line));
            } catch {
                errors.push({code: 'PARTIAL_JSON_INVALID', fatal: false, line: line.slice(0, 120)});
            }
        }
        return {frames, errors, partialBuffered: this.#buffer.length};
    }

    flush() {
        const rest = this.#buffer.trim();
        this.#buffer = '';
        return rest;
    }

    get pendingBytes() {
        return this.#buffer.length;
    }
}

export function correlateRpcFrames({frames = [], pendingRequests = []} = {}) {
    const pendingById = new Map(pendingRequests.map((request) => [request.id, request]));
    const correlated = [];
    const unmatched = [];
    for (const frame of frames) {
        const id = frame?.id ?? frame?.requestId ?? null;
        if (id !== null && pendingById.has(id)) {
            correlated.push({id, request: pendingById.get(id), frame});
            pendingById.delete(id);
        } else if (id === null && frame?.type === 'event') {
            correlated.push({id: null, request: null, frame, eventOnly: true});
        } else if (id !== null) {
            unmatched.push(frame);
        }
    }
    return {correlated, unmatched, remaining: [...pendingById.values()], lost: false};
}

export function handleStdinFailure({attemptId, error} = {}) {
    return Object.freeze({
        schemaVersion: PI_SERVICE_SCHEMA_VERSION,
        attemptId: attemptId ?? null,
        typed: 'stdin_error',
        fatal: true,
        code: error?.code || 'PI_STDIN_WRITE_FAILED',
        retryable: false,
        preserved: true,
    });
}

export function classifyPiHttpStatus(status) {
    const known = {400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 429: 'RATE_LIMITED', 500: 'PROVIDER_ERROR', 529: 'PROVIDER_OVERLOADED'};
    if (Number.isInteger(status) && Object.hasOwn(known, status)) return {known: true, status, code: known[status]};
    return {known: false, status: Number.isInteger(status) ? status : null, code: 'UNKNOWN_HTTP_STATUS', normalized: 'UNKNOWN'};
}

export function preservePiError({frames = []} = {}) {
    let specific = null;
    let trailingGeneric = null;
    for (const frame of frames) {
        const error = frame?.error;
        if (error && typeof error === 'object') {
            const code = error.code ?? error.type ?? null;
            const statusInfo = error.status !== undefined ? classifyPiHttpStatus(error.status) : null;
            const generic = code === 'GENERIC_EVENT' || code === 'RUN_FAILED_GENERIC' || error.generic === true;
            if (generic) trailingGeneric = {code: code ?? 'GENERIC_FAILURE', frameType: frame.type ?? null};
            else if (!specific) {
                specific = {
                    code: code ?? 'UNKNOWN_PROVIDER_ERROR',
                    message: typeof error.message === 'string' ? error.message : null,
                    status: statusInfo ? statusInfo.status : null,
                    statusKnown: statusInfo ? statusInfo.known : null,
                };
            }
        }
    }
    const unknownStatus = specific && specific.statusKnown === false;
    return Object.freeze({
        preservedError: specific ?? (trailingGeneric ? {code: trailingGeneric.code, genericOnly: true} : null),
        trailingGeneric,
        overwrittenByGeneric: false,
        unknownHttpStatus: unknownStatus ? 'UNKNOWN' : specific?.status ?? null,
        unknownStatusPreserved: Boolean(unknownStatus),
    });
}

export function evaluatePiAcceptance({attempt, frames = []} = {}) {
    if (!attempt?.attemptId || !attempt?.runtimeId) {
        return Object.freeze({accepted: false, delivered: false, reason: 'ATTEMPT_MISSING', predicateId: PI_ACCEPTANCE_PREDICATE.id});
    }
    let matched = null;
    let heartbeatIgnored = 0;
    let staleIgnored = 0;
    let unflushedIgnored = 0;
    for (const frame of frames) {
        const type = frame?.type;
        if (type === 'heartbeat' || type === 'ping') {
            heartbeatIgnored += 1;
            continue;
        }
        if (type !== 'message_end' && type !== 'agent_end' && type !== 'run_finished') continue;
        const bindings = frame.payload ?? frame;
        const stale = bindings.attemptId !== attempt.attemptId || bindings.runtimeId !== attempt.runtimeId || (bindings.generation !== undefined && bindings.generation !== attempt.generation);
        if (stale) {
            staleIgnored += 1;
            continue;
        }
        if (bindings.flushed !== true) {
            unflushedIgnored += 1;
            continue;
        }
        matched = frame;
        break;
    }
    return Object.freeze({
        accepted: matched !== null,
        delivered: matched !== null,
        reason: matched ? null : 'NO_FLUSHED_MATCHING_NATIVE_ACCEPTANCE',
        predicateId: PI_ACCEPTANCE_PREDICATE.id,
        predicateVersion: PI_ACCEPTANCE_PREDICATE.version,
        heartbeatIgnored,
        staleIgnored,
        unflushedIgnored,
    });
}

export function resolvePiWireModel({modelId, declaredMappings = []} = {}) {
    const mapping = declaredMappings.find((entry) => entry && entry.verified === true && entry.from === modelId);
    if (mapping && typeof mapping.to === 'string' && mapping.to.length > 0) {
        return Object.freeze({
            requestedModelId: modelId,
            wireModelId: mapping.to,
            mappingApplied: true,
            mappingProvenance: mapping.provenance ?? 'declared_verified',
            heuristicNormalization: false,
            suffixStrippedGlobally: false,
        });
    }
    return Object.freeze({
        requestedModelId: modelId,
        wireModelId: modelId,
        mappingApplied: false,
        mappingProvenance: null,
        heuristicNormalization: false,
        suffixStrippedGlobally: false,
    });
}

export function createPiServiceIdentity(parts = {}) {
    return Object.freeze({schemaVersion: PI_SERVICE_SCHEMA_VERSION, engineId: 'earendil/pi', adapterVersion: ADAPTER_VERSION, ...parts, digest: digest(parts)});
}
