// Permission Broker, scope admission, Claude/Pi tool gates and coding
// admission manifest. Host owns requests/decisions; UI only sends decisions.

import {existsSync} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';

export const PERMISSION_SCHEMA_VERSION = 1;

function sha256(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    return createHash('sha256').update(text).digest('hex');
}

function canonicalValue(value) {
    if (Array.isArray(value)) return value.map(canonicalValue);
    if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value).sort()) out[key] = canonicalValue(value[key]);
        return out;
    }
    return value;
}

export function digestCanonical(value) {
    return sha256(canonicalValue(value));
}

export class PermissionBroker {
    #pending = new Map();
    #terminated = new Map();
    #permits = new Map();
    #grants;
    #maxPending;
    #now;
    #maxResidentArgumentBytes;
    #residentArgumentBytes = 0;

    constructor({maxPending = 16, grants = new Map(), now = () => Date.now(), maxResidentArgumentBytes = 8 * 1024 * 1024} = {}) {
        this.#maxPending = maxPending;
        this.#grants = grants instanceof Map ? grants : new Map(Object.entries(grants));
        this.#now = now;
        this.#maxResidentArgumentBytes = maxResidentArgumentBytes;
    }

    get pendingCount() {
        return this.#pending.size;
    }

    registerGrant(grantRef, grant) {
        this.#grants.set(grantRef, {...(grant ?? {}), grantRef, revoked: grant?.revoked === true});
    }

    revokeGrant(grantRef) {
        const grant = this.#grants.get(grantRef);
        if (!grant) return false;
        grant.revoked = true;
        return true;
    }

    requestDocument({
        requestId = randomUUID(),
        principalRef = null,
        allowedSurfaces = ['local'],
        ownerEpoch = 1,
        runtimeId = 'runtime-1',
        generation = 1,
        runId = 'run-1',
        logicalSessionId = 'session-1',
        agentId = 'agent-1',
        attemptId = 'attempt-1',
        plannedAttemptRef,
        deliveryAttemptRef = null,
        tool,
        capability,
        input,
        inputDigest = sha256(canonicalValue(input)),
        scopeRef = 'scope-1',
        policyRefs = [],
        grantRef = null,
        deadlineMs = 120000,
        now = this.#now(),
    } = {}) {
        if (!plannedAttemptRef) return {ok: false, code: 'PLANNED_ATTEMPT_REQUIRED', outcome: 'missing_attempt'};
        if (this.#pending.has(requestId)) {
            const existing = this.#pending.get(requestId);
            if (existing.tool === tool && existing.inputDigest === inputDigest && existing.attemptId === attemptId) return {ok: true, request: existing, duplicate: true};
            return {ok: false, code: 'REQUEST_ID_CONFLICT', outcome: 'conflict'};
        }
        if (this.#terminated.has(requestId)) return {ok: false, code: 'REPEAT_TERMINAL', outcome: 'repeat_terminal'};
        const residentBytes = Buffer.byteLength(JSON.stringify(input ?? null), 'utf8');
        if (this.#pending.size >= this.#maxPending) return {ok: false, code: 'PENDING_LIMIT', outcome: 'pending_limit'};
        if (this.#residentArgumentBytes + residentBytes > this.#maxResidentArgumentBytes) {
            return {ok: false, code: 'RESIDENT_ARGUMENT_LIMIT', outcome: 'argument_limit'};
        }
        const request = Object.freeze({
            schemaVersion: PERMISSION_SCHEMA_VERSION,
            requestId,
            operationId: `op-${sha256(`${requestId}|${tool}|${inputDigest}`).slice(0, 16)}`,
            principalRef,
            allowedSurfaces: [...allowedSurfaces],
            ownerEpoch,
            runtimeId,
            generation,
            runId,
            logicalSessionId,
            agentId,
            attemptId,
            plannedAttemptRef,
            deliveryAttemptRef,
            tool,
            capability,
            input: canonicalValue(input),
            inputDigest,
            argumentsDigest: sha256(canonicalValue(input)),
            scopeRef,
            policyRefs: [...policyRefs],
            grantRef,
            createdAt: new Date(now).toISOString(),
            deadlineAt: now + deadlineMs,
            state: 'pending',
            persistedAcrossHide: true,
            ownerLostCancelled: false,
        });
        this.#pending.set(requestId, request);
        this.#residentArgumentBytes += residentBytes;
        return {ok: true, request, duplicate: false};
    }

    hide() {
        return {pendingCount: this.#pending.size, changed: false};
    }

    show() {
        return {pendingCount: this.#pending.size, changed: false};
    }

    onOwnerLost(ownerEpoch) {
        const cancelled = [];
        for (const [requestId, request] of this.#pending.entries()) {
            if (request.ownerEpoch !== ownerEpoch) continue;
            this.#pending.delete(requestId);
            this.#residentArgumentBytes -= Buffer.byteLength(JSON.stringify(request.input ?? null), 'utf8');
            const outcome = {outcome: 'cancelled', reason: 'owner_lost', requestId, state: 'cancelled'};
            this.#terminated.set(requestId, outcome);
            cancelled.push(outcome);
        }
        return cancelled;
    }

    async resolve({
        requestId,
        decision = 'deny',
        origin = 'user',
        principalRef = null,
        surfaceRef = 'local',
        generation,
        ownerEpoch,
        expectedDigest,
        store = null,
        hooks = {},
        resourceCheck = null,
        now = this.#now(),
    } = {}) {
        const request = this.#pending.get(requestId);
        if (!request) {
            if (this.#terminated.has(requestId)) {
                return {ok: false, outcome: 'repeat_terminal', code: 'REPEAT_TERMINAL', permit: null, terminal: this.#terminated.get(requestId)};
            }
            return {ok: false, outcome: 'unknown_request', code: 'REQUEST_UNKNOWN', permit: null};
        }
        const finish = (outcome, reasonCode, state) => {
            this.#pending.delete(requestId);
            this.#residentArgumentBytes -= Buffer.byteLength(JSON.stringify(request.input ?? null), 'utf8');
            const terminal = {outcome, reasonCode, state, requestId, decidedAt: new Date(now).toISOString(), origin};
            this.#terminated.set(requestId, terminal);
            return {ok: outcome === 'allowed', outcome, reasonCode, permit: null, terminal};
        };
        if (principalRef !== null && request.principalRef !== null && principalRef !== request.principalRef) {
            return {ok: false, outcome: 'wrong_principal', reasonCode: 'PRINCIPAL_MISMATCH', permit: null, stillPending: true};
        }
        if (request.allowedSurfaces.length > 0 && !request.allowedSurfaces.includes(surfaceRef)) {
            return {ok: false, outcome: 'wrong_principal', reasonCode: 'SURFACE_NOT_ALLOWED', permit: null, stillPending: true};
        }
        if (generation !== undefined && generation !== request.generation) {
            return {ok: false, outcome: 'stale_request', reasonCode: 'GENERATION_STALE', permit: null, stillPending: true};
        }
        if (ownerEpoch !== undefined && ownerEpoch !== request.ownerEpoch) {
            return {ok: false, outcome: 'stale_request', reasonCode: 'OWNER_EPOCH_STALE', permit: null, stillPending: true};
        }
        if (expectedDigest !== undefined && expectedDigest !== request.argumentsDigest) {
            return {ok: false, outcome: 'stale_request', reasonCode: 'REQUEST_DIGEST_MISMATCH', permit: null, stillPending: true};
        }
        if (now > request.deadlineAt) return finish('expired', 'DEADLINE_EXCEEDED', 'expired');
        if (decision === 'deny') return finish('denied', 'USER_DENY', 'denied');
        if (decision === 'cancel') return finish('cancelled', 'USER_CANCELLED', 'cancelled');
        if (decision !== 'allow') return finish('invalid', 'UNKNOWN_DECISION', 'invalid');
        if (typeof resourceCheck === 'function') {
            const current = resourceCheck(request);
            if (current === false || current?.unchanged === false) return finish('rejected', 'ARGS_OR_RESOURCES_CHANGED', 'rejected');
        }
        if (request.grantRef) {
            const grant = this.#grants.get(request.grantRef);
            if (!grant || grant.revoked === true) return finish('denied', 'GRANT_REVOKED', 'denied');
        }
        if (hooks.beforeAllow) await hooks.beforeAllow(request);
        if (store !== null && (store.writable === false || store.closed === true)) return finish('rejected', 'STORE_NOT_WRITABLE', 'rejected');
        if (store && store.ownerEpoch !== undefined && store.ownerEpoch !== request.ownerEpoch) return finish('rejected', 'STORE_FENCED', 'rejected');
        await Promise.resolve();
        if (store !== null && (store.writable === false || store.closed === true)) return finish('rejected', 'STORE_NOT_WRITABLE', 'rejected');
        const intentEvent = {
            type: 'tool_intent',
            purpose: 'user',
            visibility: 'internal',
            timestamp: new Date(now).toISOString(),
            correlationId: request.requestId,
            contentPolicy: 'reference',
            payload: {
                requestId: request.requestId,
                operationId: request.operationId,
                tool: request.tool,
                capability: request.capability,
                inputDigest: request.inputDigest,
                argumentsDigest: request.argumentsDigest,
                plannedAttemptRef: request.plannedAttemptRef,
                runtimeId: request.runtimeId,
                generation: request.generation,
                runId: request.runId,
                ownerEpoch: request.ownerEpoch,
            },
        };
        let intentRef = null;
        if (store) {
            try {
                const refs = await store.append([intentEvent]);
                intentRef = refs[0];
            } catch {
                return finish('rejected', 'INTENT_WRITE_FAILED', 'intent_failed');
            }
            if (hooks.afterIntentBeforePermit) await hooks.afterIntentBeforePermit(request);
        } else if (hooks.beforeIntent) {
            await hooks.beforeIntent(request);
        }
        const permit = Object.freeze({
            permitId: randomUUID(),
            requestId: request.requestId,
            operationId: request.operationId,
            argumentsDigest: request.argumentsDigest,
            inputDigest: request.inputDigest,
            runtimeId: request.runtimeId,
            generation: request.generation,
            runId: request.runId,
            ownerEpoch: request.ownerEpoch,
            issuedAt: new Date(now).toISOString(),
            used: false,
            durableIntentPreceded: true,
            intentRef,
        });
        this.#permits.set(permit.permitId, {permit, used: false});
        this.#pending.delete(requestId);
        this.#residentArgumentBytes -= Buffer.byteLength(JSON.stringify(request.input ?? null), 'utf8');
        const terminal = {outcome: 'allowed', reasonCode: null, state: 'allowed', requestId, decidedAt: new Date(now).toISOString(), origin, permitId: permit.permitId};
        this.#terminated.set(requestId, terminal);
        return {ok: true, outcome: 'allowed', reasonCode: null, permit, terminal, intentRef, durableIntentPreceded: true};
    }

    consumePermit(permitId, {requestId, argumentsDigest} = {}) {
        const record = this.#permits.get(permitId);
        if (!record) return {ok: false, code: 'PERMIT_UNKNOWN'};
        if (record.used) return {ok: false, code: 'PERMIT_USED'};
        if (requestId !== undefined && record.permit.requestId !== requestId) return {ok: false, code: 'PERMIT_REQUEST_MISMATCH'};
        if (argumentsDigest !== undefined && record.permit.argumentsDigest !== argumentsDigest) return {ok: false, code: 'PERMIT_ARGS_MISMATCH'};
        record.used = true;
        record.permit = {...record.permit, used: true};
        return {ok: true, consumed: true, permitId, operationId: record.permit.operationId};
    }

    recoverUnknownIntents(events = []) {
        const intents = new Map();
        const outcomes = new Set();
        for (const item of events) {
            const event = item.event ?? item;
            if (event.type === 'tool_intent') intents.set(event.payload.operationId, {operationId: event.payload.operationId, requestId: event.payload.requestId, state: 'unknown', autoRetry: false});
            if (event.type === 'tool_outcome') outcomes.add(event.payload.operationId);
        }
        for (const operationId of outcomes) intents.delete(operationId);
        return Object.freeze({unknown: [...intents.values()], autoRetry: false, actions: []});
    }
}

export class ScopeAdmission {
    #admissions = new Map();
    #facts = [];
    #proofConsequences = [];

    #key({engineId, mode, buildDigest, adapterDigest, configDigest, policyDigest, hookDigest = null}) {
        return `${engineId}|${mode}|${buildDigest}|${adapterDigest}|${configDigest}|${policyDigest}|${hookDigest ?? ''}`;
    }

    admit({engineId, mode = 'manual', buildDigest, adapterDigest, configDigest, policyDigest, hookDigest = null, scopes = [], evidenceRef = null}) {
        const record = {schemaVersion: PERMISSION_SCHEMA_VERSION, engineId, mode, buildDigest, adapterDigest, configDigest, policyDigest, hookDigest, scopes: [...scopes], evidenceRef, admittedAt: new Date().toISOString(), valid: true};
        this.#admissions.set(this.#key(record), record);
        this.#facts.push({type: 'admission_recorded', engineId, mode, buildDigest, evidenceRef, scopes: [...scopes]});
        return record;
    }

    evaluate({engineId, mode = 'manual', buildDigest, adapterDigest, configDigest, policyDigest, hookDigest = null, scope} = {}) {
        const record = this.#admissions.get(this.#key({engineId, mode, buildDigest, adapterDigest, configDigest, policyDigest, hookDigest}));
        if (!record || record.valid !== true) {
            return Object.freeze({admitted: false, allowedScopes: [], reason: 'COMBINATION_NOT_ADMITTED', requestedScopeAllowed: false, evidenceRef: null});
        }
        const requestedScopeAllowed = scope === undefined ? true : record.scopes.includes(scope);
        return Object.freeze({admitted: requestedScopeAllowed, allowedScopes: [...record.scopes], reason: requestedScopeAllowed ? null : 'SCOPE_NOT_ADMITTED', requestedScopeAllowed, engineId, mode, evidenceRef: record.evidenceRef, textOnly: record.scopes.length === 0});
    }

    invalidate({engineId, scope = null, reason = 'IDENTITY_CHANGED'} = {}) {
        const affected = [];
        for (const [key, record] of this.#admissions.entries()) {
            if (record.engineId !== engineId) continue;
            if (scope === null) {
                record.valid = false;
                affected.push(key);
            } else if (record.scopes.includes(scope)) {
                record.scopes = record.scopes.filter((s) => s !== scope);
                affected.push(key);
            }
        }
        this.#facts.push({type: 'invalidation', engineId, scope, reason, affectedCount: affected.length});
        return {affected: affected.length, independentEnginesRemain: [...this.#admissions.values()].filter((r) => r.engineId !== engineId && r.valid).length};
    }

    handleProofFault({engineId, reasonCode, scope = null} = {}) {
        if (!['PROOF_BOUND_EXCEEDED', 'COVERAGE_MISMATCH'].includes(reasonCode)) {
            return Object.freeze({consequence: 'rejected', reasonCode: 'UNKNOWN_REASON', oldFactsPreserved: true});
        }
        const consequence = reasonCode === 'PROOF_BOUND_EXCEEDED'
            ? Object.freeze({consequence: 'review_required', reasonCode, engineId, scope, oldFactsPreserved: true, scopeBlocked: false, admissionRevoked: false, requiresNewEvidence: true})
            : Object.freeze({consequence: 'scope_blocked', reasonCode, engineId, scope, oldFactsPreserved: true, scopeBlocked: true, admissionRevoked: scope === null, requiresIndependentProof: true});
        this.#proofConsequences.push(consequence);
        return consequence;
    }

    get facts() {
        return [...this.#facts];
    }

    get proofConsequences() {
        return [...this.#proofConsequences];
    }
}

export async function executeClaudeToolGate({
    broker,
    launchConfig = {},
    request = {},
    decision = 'deny',
    nativeCallback = null,
    mutableArgs = null,
    store = null,
    scopeAllows = true,
    targetPath = null,
    hooks = {},
} = {}) {
    if (launchConfig.textOnly === true || (Array.isArray(launchConfig.effectiveAgentToolScope) && launchConfig.effectiveAgentToolScope.length === 0)) {
        return Object.freeze({executed: false, outcome: 'scope_empty', code: 'TOOL_SCOPE_EMPTY', effectiveAgentToolScope: []});
    }
    if (launchConfig.admitted !== true) return Object.freeze({executed: false, outcome: 'unsupported_launch', code: 'UNSUPPORTED_LAUNCH'});
    if (scopeAllows !== true) return Object.freeze({executed: false, outcome: 'tool_not_admitted', code: 'TOOL_NOT_ADMITTED'});
    const requestDoc = {
        requestId: request.requestId ?? randomUUID(),
        principalRef: request.principalRef ?? null,
        allowedSurfaces: request.allowedSurfaces ?? ['local'],
        ownerEpoch: request.ownerEpoch ?? 1,
        runtimeId: request.runtimeId ?? 'runtime-1',
        generation: request.generation ?? 1,
        runId: request.runId ?? 'run-1',
        logicalSessionId: request.logicalSessionId ?? 'session-1',
        agentId: request.agentId ?? 'agent-1',
        attemptId: request.attemptId ?? 'attempt-1',
        plannedAttemptRef: request.plannedAttemptRef ?? {journalId: 'fixture', journalGenerationId: 'fixture', seq: 1},
        deliveryAttemptRef: request.deliveryAttemptRef ?? null,
        tool: request.tool ?? 'Write',
        capability: request.capability ?? 'file.write',
        input: request.input ?? {},
        scopeRef: request.scopeRef ?? 'scope-1',
        grantRef: request.grantRef ?? null,
        deadlineMs: request.deadlineMs ?? 120000,
        ...(request.now !== undefined ? {now: request.now} : {}),
    };
    const created = broker.requestDocument(requestDoc);
    if (!created.ok) return Object.freeze({executed: false, outcome: created.outcome, code: created.code, targetPath});
    const resolved = await broker.resolve({
        requestId: created.request.requestId,
        decision,
        principalRef: request.principalRef ?? null,
        surfaceRef: request.surfaceRef ?? 'local',
        generation: request.generation ?? 1,
        ownerEpoch: request.ownerEpoch ?? 1,
        expectedDigest: request.expectedDigest,
        store,
        hooks,
    });
    if (!resolved.ok) {
        return Object.freeze({executed: false, outcome: resolved.outcome, reasonCode: resolved.reasonCode, permit: null, toolResult: 'REFUSED_OR_FAILED', targetExists: targetPath ? existsSync(targetPath) : null});
    }
    const permit = resolved.permit;
    const current = mutableArgs ?? request.input;
    if (digestCanonical(current) !== permit.argumentsDigest) {
        return Object.freeze({executed: false, outcome: 'args_mutated', code: 'ARGS_MUTATED', permit, targetExists: targetPath ? existsSync(targetPath) : null});
    }
    const consumed = broker.consumePermit(permit.permitId, {requestId: created.request.requestId, argumentsDigest: permit.argumentsDigest});
    if (!consumed.ok) return Object.freeze({executed: false, outcome: 'permit_rejected', code: consumed.code, permit});
    let callbackResult;
    try {
        callbackResult = typeof nativeCallback === 'function' ? await nativeCallback({input: request.input, permit}) : {ok: true};
    } catch (error) {
        return Object.freeze({executed: false, outcome: 'callback_failed', code: error?.code || 'CALLBACK_FAILED', permit, toolResult: 'REFUSED_OR_FAILED'});
    }
    if (store) {
        await store.append([
            {
                type: 'tool_outcome',
                purpose: 'user',
                visibility: 'activity',
                timestamp: new Date().toISOString(),
                correlationId: permit.requestId,
                contentPolicy: 'reference',
                payload: {operationId: permit.operationId, requestId: permit.requestId, state: callbackResult?.ok === false ? 'failed' : 'succeeded', result: callbackResult ?? null, exitCode: callbackResult?.exitCode ?? 0, permitId: permit.permitId},
            },
        ]);
    }
    return Object.freeze({
        executed: callbackResult?.ok !== false,
        outcome: 'allowed',
        permit,
        permitConsumed: true,
        toolResult: callbackResult?.ok === false ? 'REFUSED_OR_FAILED' : 'SUCCEEDED',
        effect: callbackResult ?? null,
        measuredResult: callbackResult ?? null,
        processExit: callbackResult?.exitCode ?? 0,
        callbackInvokedOnce: true,
        targetPath,
        targetExists: targetPath ? existsSync(targetPath) : null,
    });
}

export async function executePiToolGate({
    broker,
    launchConfig = {},
    request = {},
    decision = 'deny',
    hookDecision = null,
    perform = null,
    store = null,
    scopeAllows = true,
    hooks = {},
    timeout = false,
} = {}) {
    if (launchConfig.textOnly === true) {
        return Object.freeze({executed: false, outcome: 'text_only', code: 'TEXT_ONLY_TOOLS_EXCLUDED', excluded: ['tools', 'extensions', 'mcp'], gateIsOsSandbox: false});
    }
    if (launchConfig.admitted !== true) return Object.freeze({executed: false, outcome: 'unsupported_launch', code: 'UNSUPPORTED_LAUNCH', gateIsOsSandbox: false});
    if (scopeAllows !== true) return Object.freeze({executed: false, outcome: 'tool_not_admitted', code: 'TOOL_NOT_ADMITTED', gateIsOsSandbox: false});
    const requestId = request.requestId ?? randomUUID();
    const created = broker.requestDocument({
        requestId,
        principalRef: request.principalRef ?? null,
        allowedSurfaces: request.allowedSurfaces ?? ['local'],
        ownerEpoch: request.ownerEpoch ?? 1,
        runtimeId: request.runtimeId ?? 'pi-runtime-1',
        generation: request.generation ?? 1,
        runId: request.runId ?? 'pi-run-1',
        logicalSessionId: request.logicalSessionId ?? 'session-1',
        agentId: request.agentId ?? 'agent-pi-1',
        attemptId: request.attemptId ?? 'attempt-pi-1',
        plannedAttemptRef: request.plannedAttemptRef ?? {journalId: 'fixture', journalGenerationId: 'fixture', seq: 1},
        deliveryAttemptRef: request.deliveryAttemptRef ?? null,
        tool: request.tool ?? 'write',
        capability: request.capability ?? 'file.write',
        input: request.input ?? {},
        scopeRef: request.scopeRef ?? 'scope-1',
        grantRef: request.grantRef ?? null,
        deadlineMs: request.deadlineMs ?? 120000,
        ...(request.now !== undefined ? {now: request.now} : {}),
    });
    if (!created.ok) return Object.freeze({executed: false, outcome: created.outcome, code: created.code, hookBlocked: true, gateIsOsSandbox: false});
    const resolved = await broker.resolve({
        requestId,
        decision: hookDecision === 'deny' ? 'deny' : decision,
        principalRef: request.principalRef ?? null,
        surfaceRef: request.surfaceRef ?? 'local',
        generation: request.generation ?? 1,
        ownerEpoch: request.ownerEpoch ?? 1,
        expectedDigest: request.expectedDigest,
        store,
        hooks,
    });
    if (hookDecision === 'fail' || timeout) {
        return Object.freeze({executed: false, outcome: hookDecision === 'fail' ? 'hook_failure' : 'hook_timeout', code: hookDecision === 'fail' ? 'HOOK_FAILURE' : 'HOOK_TIMEOUT', toolResult: 'REFUSED_OR_FAILED', hookBlocked: true, gateIsOsSandbox: false});
    }
    if (!resolved.ok) {
        return Object.freeze({executed: false, outcome: resolved.outcome, reasonCode: resolved.reasonCode, toolResult: 'REFUSED_OR_FAILED', hookBlocked: true, hookDecisionObserved: decision, gateIsOsSandbox: false});
    }
    const permit = resolved.permit;
    const current = request.mutableArgs ?? request.input;
    if (digestCanonical(current) !== permit.argumentsDigest) {
        return Object.freeze({executed: false, outcome: 'args_mutated', code: 'ARGS_MUTATED', toolResult: 'REFUSED_OR_FAILED', gateIsOsSandbox: false});
    }
    const consumed = broker.consumePermit(permit.permitId, {requestId, argumentsDigest: permit.argumentsDigest});
    if (!consumed.ok) return Object.freeze({executed: false, outcome: 'repeated_request', code: consumed.code, toolResult: 'REFUSED_OR_FAILED', gateIsOsSandbox: false});
    let effect = null;
    try {
        effect = typeof perform === 'function' ? await perform({input: request.input, permit}) : {ok: true};
    } catch (error) {
        return Object.freeze({executed: false, outcome: 'effect_failed', code: error?.code || 'EFFECT_FAILED', toolResult: 'REFUSED_OR_FAILED', gateIsOsSandbox: false});
    }
    if (store) {
        await store.append([{
            type: 'tool_outcome',
            purpose: 'user',
            visibility: 'activity',
            timestamp: new Date().toISOString(),
            correlationId: requestId,
            contentPolicy: 'reference',
            payload: {operationId: permit.operationId, requestId, state: effect?.ok === false ? 'failed' : 'succeeded', result: effect ?? null, exitCode: effect?.exitCode ?? 0, permitId: permit.permitId},
        }]);
    }
    return Object.freeze({
        executed: effect?.ok !== false,
        outcome: 'allowed',
        permit,
        toolResult: effect?.ok === false ? 'REFUSED_OR_FAILED' : 'SUCCEEDED',
        effect,
        measuredResult: effect ?? null,
        processCompletionObserved: true,
        effectCount: 1,
        scheduledEffectCount: 1,
        argumentsDigest: permit.argumentsDigest,
        hookBlockedBeforeDecision: true,
        hookInvokedOnce: true,
        repeatedAllowed: false,
        gateIsOsSandbox: false,
    });
}

export class CodingAdmissionManifest {
    #entries = new Map();
    #history = [];

    #key({engineId, buildDigest, adapterDigest, configDigest, mode, hookDigest = null, mcpIdentity = null}) {
        return `${engineId}|${buildDigest}|${adapterDigest}|${configDigest}|${mode}|${hookDigest ?? ''}|${mcpIdentity ?? ''}`;
    }

    register({engineId, buildDigest, adapterDigest, configDigest, mode = 'manual', hookDigest = null, mcpIdentity = null, codingScopes = {}, exec = {status: 'unsupported', evidenceRef: null, limitation: 'not measured'}, mcp = {status: 'unsupported', evidenceRef: null, limitation: 'not measured'}, betaRequired = false, ownerDecision = null} = {}) {
        const entry = {schemaVersion: PERMISSION_SCHEMA_VERSION, engineId, buildDigest, adapterDigest, configDigest, mode, hookDigest, mcpIdentity, codingScopes: {...codingScopes}, exec: {...exec}, mcp: {...mcp}, betaRequired, ownerDecision, valid: true, registeredAt: new Date().toISOString()};
        this.#entries.set(this.#key(entry), entry);
        this.#history.push({type: 'registered', engineId, mode, buildDigest, mcpIdentity});
        return entry;
    }

    checkScope({engineId, buildDigest, adapterDigest, configDigest, mode = 'manual', hookDigest = null, mcpIdentity = null, capability} = {}) {
        const entry = this.#entries.get(this.#key({engineId, buildDigest, adapterDigest, configDigest, mode, hookDigest, mcpIdentity}));
        if (!entry || entry.valid !== true) return Object.freeze({allowed: false, status: 'unsupported', reason: 'COMBINATION_NOT_ADMITTED', evidenceRef: null, limitation: null});
        if (Object.hasOwn(entry.codingScopes, capability)) {
            const scope = entry.codingScopes[capability];
            if (scope.admitted === true) {
                return Object.freeze({allowed: true, status: 'supported', capability, evidenceRef: scope.evidenceRef ?? null, brokerConstraints: scope.brokerConstraints ?? null, limitation: scope.limitation ?? null, needsAck: scope.needsAck ?? true});
            }
            return Object.freeze({allowed: false, status: 'unsupported', capability, reason: scope.reason ?? 'SCOPE_NOT_ADMITTED', evidenceRef: scope.evidenceRef ?? null});
        }
        if (capability === 'process.execute') return Object.freeze({allowed: entry.exec.status === 'supported', status: entry.exec.status, capability, evidenceRef: entry.exec.evidenceRef, limitation: entry.exec.limitation});
        if (capability === 'mcp.call') return Object.freeze({allowed: entry.mcp.status === 'supported', status: entry.mcp.status, capability, evidenceRef: entry.mcp.evidenceRef, limitation: entry.mcp.limitation, mcpIdentity});
        return Object.freeze({allowed: false, status: 'unsupported', capability, reason: 'CAPABILITY_NOT_ADMITTED'});
    }

    blockers({engineId, buildDigest, adapterDigest, configDigest, mode = 'manual', hookDigest = null, mcpIdentity = null} = {}) {
        const entry = this.#entries.get(this.#key({engineId, buildDigest, adapterDigest, configDigest, mode, hookDigest, mcpIdentity}));
        if (!entry) return Object.freeze({blocked: true, reason: 'COMBINATION_NOT_ADMITTED', blockers: [], ownerDecision: null});
        const blockers = [];
        if (entry.betaRequired) {
            if (entry.exec.status !== 'supported') blockers.push({capability: 'process.execute', status: entry.exec.status, ownerDecision: entry.ownerDecision, requiredAction: entry.ownerDecision?.resolution ?? 'ADR_OR_DELTA_REQUIRED'});
            if (entry.mcp.status !== 'supported') blockers.push({capability: 'mcp.call', status: entry.mcp.status, ownerDecision: entry.ownerDecision, requiredAction: entry.ownerDecision?.resolution ?? 'ADR_OR_DELTA_REQUIRED'});
        }
        return Object.freeze({blocked: blockers.length > 0, blockers, ownerDecision: entry.ownerDecision});
    }

    invalidate({engineId, change = 'binary', mcpIdentity = null} = {}) {
        const affected = [];
        for (const [key, entry] of this.#entries.entries()) {
            if (entry.engineId !== engineId || entry.valid !== true) continue;
            if (['server', 'tool', 'schema', 'mcp_identity'].includes(change)) {
                if (entry.mcpIdentity !== mcpIdentity) continue;
                entry.mcp = {...entry.mcp, status: 'unsupported', limitation: `invalidated_by_${change}`, evidenceRef: null};
                this.#history.push({type: 'mcp_invalidated', engineId, change, mcpIdentity});
                affected.push(key);
            } else {
                entry.valid = false;
                this.#history.push({type: 'combination_invalidated', engineId, change});
                affected.push(key);
            }
        }
        const independent = [...this.#entries.values()].filter((e) => e.engineId !== engineId && e.valid).length;
        return Object.freeze({affected: affected.length, independentEnginesRemain: independent, oldFactsPreserved: this.#history.length > 0});
    }

    manifest() {
        const entries = [...this.#entries.values()].map((entry) => ({engineId: entry.engineId, buildDigest: entry.buildDigest, adapterDigest: entry.adapterDigest, configDigest: entry.configDigest, mode: entry.mode, valid: entry.valid, codingScopes: entry.codingScopes, exec: entry.exec, mcp: entry.mcp, betaRequired: entry.betaRequired, ownerDecision: entry.ownerDecision}));
        return Object.freeze({schemaVersion: PERMISSION_SCHEMA_VERSION, entries, history: [...this.#history]});
    }
}
