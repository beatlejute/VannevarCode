// Unified Claude adapter service: wraps the proven stream-json adapter with
// attempt acceptance, identity/drift checks, failure typing and load policy.

import {createHash} from 'node:crypto';
import {createAdapter, ADAPTER_VERSION} from './claude.mjs';

export const CLAUDE_SERVICE_SCHEMA_VERSION = 1;
export const CLAUDE_ACCEPTANCE_PREDICATE = Object.freeze({
    id: 'claude-stream-json-native-acceptance',
    version: 1,
    requiredFrame: 'run_finished',
    requiredOk: true,
});

function digest(value) {
    if (Buffer.isBuffer(value)) return createHash('sha256').update(value).digest('hex');
    return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

export function classifyClaudeFailure(kind, detail = {}) {
    if (kind === 'stderr' || kind === 'diagnostic') {
        return Object.freeze({kind: 'nonfatal_diagnostic', fatal: false, retryableRun: true, code: 'STDERR_DIAGNOSTIC', detail});
    }
    if (kind === 'parse') return Object.freeze({kind: 'parse_failure', fatal: true, retryableRun: false, code: 'FRAME_PARSE_FAILED', detail});
    if (kind === 'stdin') return Object.freeze({kind: 'stdin_failure', fatal: true, retryableRun: false, code: 'STDIN_WRITE_FAILED', detail});
    if (kind === 'spawn' || kind === 'exit_without_result') {
        return Object.freeze({kind: 'fatal_process_failure', fatal: true, retryableRun: false, code: kind === 'spawn' ? 'SPAWN_FAILED' : 'EXIT_WITHOUT_RESULT', detail});
    }
    return Object.freeze({kind: 'typed_failure', fatal: true, retryableRun: false, code: String(kind || 'UNKNOWN_FAILURE').toUpperCase(), detail});
}

export function evaluateClaudeAcceptance({attempt, frames = []} = {}) {
    if (!attempt || !attempt.attemptId || !attempt.runtimeId) {
        return Object.freeze({accepted: false, delivered: false, reason: 'ATTEMPT_MISSING', predicateId: CLAUDE_ACCEPTANCE_PREDICATE.id});
    }
    let acceptedFrame = null;
    let rejectedForeign = 0;
    let ignoredNonAccepting = 0;
    for (const frame of frames) {
        const type = frame?.type ?? frame?.eventType;
        if (!['run_finished', 'result', 'init', 'session_bound', 'write', 'drain', 'heartbeat', 'control_response'].includes(type)) {
            ignoredNonAccepting += 1;
            continue;
        }
        if (type !== 'run_finished' && type !== 'result') {
            ignoredNonAccepting += 1;
            continue;
        }
        const bindings = frame.payload ?? frame;
        const sameAttempt = bindings.attemptId === attempt.attemptId;
        const sameRuntime = bindings.runtimeId === attempt.runtimeId;
        const sameGeneration = bindings.generation === undefined || bindings.generation === attempt.generation;
        const sameSession = bindings.sessionId === undefined || attempt.nativeSessionRef === undefined || bindings.sessionId === attempt.nativeSessionRef;
        if (!sameAttempt || !sameRuntime || !sameGeneration || !sameSession) {
            rejectedForeign += 1;
            continue;
        }
        const ok = bindings.ok === true || bindings.is_error === false;
        if (!ok) return Object.freeze({accepted: false, delivered: false, reason: 'NATIVE_RESULT_FAILED', foreignFrames: rejectedForeign, predicateId: CLAUDE_ACCEPTANCE_PREDICATE.id});
        acceptedFrame = frame;
        break;
    }
    return Object.freeze({
        accepted: acceptedFrame !== null,
        delivered: acceptedFrame !== null,
        reason: acceptedFrame ? null : 'NO_MATCHING_NATIVE_ACCEPTANCE',
        foreignFrames: rejectedForeign,
        ignoredNonAccepting,
        predicateId: CLAUDE_ACCEPTANCE_PREDICATE.id,
        predicateVersion: CLAUDE_ACCEPTANCE_PREDICATE.version,
        acceptedFrameType: acceptedFrame?.type ?? acceptedFrame?.eventType ?? null,
    });
}

export async function acceptClaudeAttemptDurably({store, attempt, frames} = {}) {
    const evaluation = evaluateClaudeAcceptance({attempt, frames});
    if (!evaluation.accepted) {
        return Object.freeze({...evaluation, durableRecorded: false, writeDrainInitForeignNotDelivered: true});
    }
    const refs = await store.append([
        {
            type: 'delivery_receipt',
            purpose: 'user',
            visibility: 'internal',
            timestamp: new Date().toISOString(),
            correlationId: `attempt-${attempt.attemptId}`,
            contentPolicy: 'reference',
            payload: {
                attemptId: attempt.attemptId,
                runtimeId: attempt.runtimeId,
                generation: attempt.generation,
                predicateId: CLAUDE_ACCEPTANCE_PREDICATE.id,
                predicateVersion: CLAUDE_ACCEPTANCE_PREDICATE.version,
                delivered: true,
                acceptedBy: evaluation.acceptedFrameType,
            },
        },
    ]);
    return Object.freeze({...evaluation, durableRecorded: true, receiptRef: refs[0], state: 'delivered'});
}

export function createClaudeIdentity({
    runtimeId,
    engineVersion,
    binaryDigest,
    configDigest,
    adapterVersion = ADAPTER_VERSION,
    nativeSessionRef = null,
    launchPolicyDigest = null,
} = {}) {
    const identity = {
        schemaVersion: CLAUDE_SERVICE_SCHEMA_VERSION,
        engineId: 'anthropic/claude',
        runtimeId,
        engineVersion: engineVersion ?? 'UNKNOWN',
        binaryDigest: binaryDigest ?? 'UNKNOWN',
        configDigest: configDigest ?? 'UNKNOWN',
        adapterVersion,
        nativeSessionRef,
        launchPolicyDigest,
    };
    return Object.freeze({...identity, identityDigest: digest(identity)});
}

export function inheritsAdmission(recordedIdentity, currentIdentity) {
    if (!recordedIdentity || !currentIdentity) {
        return Object.freeze({inherits: false, reason: 'IDENTITY_MISSING', drift: ['identity']});
    }
    const drift = [];
    for (const key of ['engineVersion', 'binaryDigest', 'configDigest', 'adapterVersion', 'launchPolicyDigest']) {
        if (recordedIdentity[key] !== currentIdentity[key]) drift.push(key);
    }
    if (drift.length > 0) return Object.freeze({inherits: false, reason: 'BUILD_OR_CONFIG_DRIFT', drift});
    return Object.freeze({inherits: true, reason: null, drift: []});
}

export function correlateRuntimeControl({runtimeId, generation, frames = []} = {}) {
    const cancelFrames = frames.filter((f) => f?.type === 'cancel_requested' || f?.type === 'interrupt');
    const exitFrames = frames.filter((f) => f?.type === 'exit' || f?.type === 'run_finished');
    const matchedCancel = cancelFrames.filter((f) => f.runtimeId === runtimeId && (f.generation === undefined || f.generation === generation));
    const matchedExit = exitFrames.filter((f) => f.runtimeId === runtimeId && (f.generation === undefined || f.generation === generation));
    return Object.freeze({
        cancelCorrelated: matchedCancel.length > 0,
        exitCorrelated: matchedExit.length > 0,
        foreignCancelFrames: cancelFrames.length - matchedCancel.length,
        foreignExitFrames: exitFrames.length - matchedExit.length,
    });
}

export function resolveNativeLoadPolicy({form, verifiedLaunchPolicy = true, passiveAttach = false, toolCapable = false, nativeLoadRef = null} = {}) {
    if (!verifiedLaunchPolicy) {
        return Object.freeze({ok: false, code: 'VERIFIED_LAUNCH_POLICY_REQUIRED', toolsAllowed: false, runCreated: false});
    }
    if (passiveAttach) {
        return Object.freeze({
            ok: true,
            form: 'passive_attach',
            runCreated: false,
            toolsAllowed: false,
            toolExecutionBlocked: true,
            nativeLoadRef,
        });
    }
    if (form === 'separate') {
        return Object.freeze({ok: true, form: 'separate', runCreated: false, toolsAllowed: false, toolExecutionBlocked: true, nativeLoadRef});
    }
    if (form === 'combined') {
        if (!toolCapable) return Object.freeze({ok: true, form: 'combined', runCreated: true, toolsAllowed: false, nativeLoadRef});
        return Object.freeze({ok: false, code: 'COMBINED_LOAD_TOOLS_UNSAFE', form: 'combined', runCreated: false, toolsAllowed: false, nativeLoadRef});
    }
    return Object.freeze({ok: false, code: 'UNSUPPORTED_LOAD_FORM', form: form ?? null, toolsAllowed: false, runCreated: false, nativeLoadRef});
}

export function createClaudeUnifiedAdapter(options = {}) {
    const inner = createAdapter(options);
    const manifest = {
        engineId: 'anthropic/claude',
        adapterApiVersion: {major: 1, minor: 0},
        implementationVersion: ADAPTER_VERSION,
        platforms: ['win32'],
        runtimeRequirements: {node: '>=18'},
    };
    const attempts = new Map();
    return {
        manifest,
        inner,
        async probe() {
            return {ready: true, engineId: 'anthropic/claude', adapterVersion: ADAPTER_VERSION, capabilities: {text: true, tools: true, streamJson: true}};
        },
        async resolveCapabilities() {
            return {engineId: 'anthropic/claude', adapterVersion: ADAPTER_VERSION, text: true, tools: true};
        },
        async prepareLaunch({runtimeId, attemptId, generation = 1, nativeLoadRef = null} = {}) {
            const attempt = {attemptId: attemptId ?? `attempt-${runtimeId ?? 'default'}`, runtimeId: runtimeId ?? 'runtime-default', generation, nativeLoadRef};
            attempts.set(attempt.attemptId, attempt);
            return {ok: true, attempt};
        },
        async start(startOptions) {
            return inner.start(startOptions);
        },
        async prompt(handle, text) {
            return inner.prompt(handle, text);
        },
        async cancel(handle, runtimeId, generation) {
            return inner.interrupt(handle);
        },
        async close(handle) {
            return inner.close(handle);
        },
        subscribe(handle, onEvent) {
            return inner.subscribe?.(handle, onEvent) ?? (() => {});
        },
        snapshotRuntime(handle) {
            return inner.snapshotRuntime?.(handle) ?? {runtimeId: handle?.runtimeId ?? null};
        },
        evaluateAcceptance(attemptId, frames) {
            const attempt = attempts.get(attemptId);
            return evaluateClaudeAcceptance({attempt, frames});
        },
        getAttempts() {
            return [...attempts.values()];
        },
    };
}
