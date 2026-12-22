// Versioned canonical contracts shared by the unified runtime.
// Validators reject unknown schema versions and invalid bindings instead of
// coercing them: callers without an explicit migration must fail closed.

export const CONTRACT_SCHEMA_VERSION = 1;
export const STORAGE_SCHEMA_VERSION = 1;
export const JOURNAL_FORMAT_VERSION = 1;
export const MAX_FRAME_BYTES = 1_048_576;
export const MAX_FRAME_PAYLOAD_BYTES = MAX_FRAME_BYTES - 80;
export const MAX_GUARD_BYTES = 16 * 1024;
export const MAX_TERMINAL_ENVELOPE_BYTES = 8 * 1024;
export const ARTIFACT_CEILING_BYTES = 64 * 1024 * 1024;
export const QUEUE_MAX_ENTRIES = 100;
export const QUEUE_MAX_BYTES = 8 * 1024 * 1024;
export const DELIVERY_KINDS = Object.freeze(['prompt', 'native_continue']);
export const QUEUE_STATES = Object.freeze([
    'queued',
    'in_flight',
    'delivery_unknown',
    'delivered',
    'user_declined',
]);
export const RETIREMENT_REVIEW_REASONS = Object.freeze([
    'PROOF_BOUND_EXCEEDED',
    'COVERAGE_MISMATCH',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const PURPOSE = new Set(['user', 'channel', 'delegate', 'handoff', 'system']);
const VISIBILITY = new Set(['conversation', 'activity', 'internal']);
const CONTENT_POLICY = new Set(['original', 'redacted', 'reference']);
const CAPABILITIES = new Set([
    'file.read',
    'file.write',
    'file.edit',
    'process.execute',
    'mcp.call',
    'agent.delegate',
]);

export class ValidationError extends Error {
    constructor(code, path, message) {
        super(message ? `${code}: ${message} (${path})` : `${code} (${path})`);
        this.name = 'ValidationError';
        this.code = code;
        this.path = path;
        this.missing = code === 'MISSING_FIELD' || code === 'INVALID_TYPE';
    }
}

function fail(code, path, message) {
    throw new ValidationError(code, path, message);
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertObject(value, path, code = 'INVALID_TYPE') {
    if (!isObject(value)) fail(code, path, 'expected object');
    return value;
}

function assertKeys(value, path, required, optional = []) {
    const allowed = new Set([...required, ...optional]);
    for (const key of required) {
        if (!Object.hasOwn(value, key)) fail('MISSING_FIELD', `${path}.${key}`);
    }
    for (const key of Object.keys(value)) {
        if (!allowed.has(key)) fail('UNKNOWN_FIELD', `${path}.${key}`);
    }
}

function assertNonEmptyString(value, path) {
    if (typeof value !== 'string' || value.length === 0) fail('INVALID_TYPE', path, 'expected non-empty string');
    if (value.length > 65536) fail('VALUE_TOO_LONG', path);
    return value;
}

function assertUuid(value, path) {
    if (typeof value !== 'string' || !UUID_RE.test(value)) fail('INVALID_ID', path, 'expected UUID');
    return value;
}

function assertInt(value, path, min = 0) {
    if (!Number.isSafeInteger(value) || value < min) fail('INVALID_INTEGER', path, `expected integer >= ${min}`);
    return value;
}

function assertBool(value, path) {
    if (typeof value !== 'boolean') fail('INVALID_TYPE', path, 'expected boolean');
    return value;
}

function assertEnum(value, path, set) {
    if (typeof value !== 'string' || !set.has(value)) fail('INVALID_ENUM', path, `unexpected value ${String(value)}`);
    return value;
}

function assertIso(value, path) {
    if (typeof value !== 'string' || !ISO_RE.test(value) || Number.isNaN(Date.parse(value))) {
        fail('INVALID_TIMESTAMP', path);
    }
    return value;
}

function assertStringArray(value, path, {min = 0} = {}) {
    if (!Array.isArray(value) || value.length < min) fail('INVALID_TYPE', path, `expected array with >= ${min} items`);
    value.forEach((item, i) => assertNonEmptyString(item, `${path}[${i}]`));
    return value;
}

function assertJsonValue(value, path, seen = new Set()) {
    if (value === null) return;
    const type = typeof value;
    if (type === 'string' || type === 'boolean') return;
    if (type === 'number') {
        if (!Number.isFinite(value)) fail('INVALID_JSON', path, 'non-finite number');
        return;
    }
    if (type !== 'object') fail('INVALID_JSON', path, `unsupported JSON type ${type}`);
    if (seen.has(value)) fail('INVALID_JSON', path, 'cycle');
    seen.add(value);
    if (Array.isArray(value)) {
        value.forEach((item, i) => assertJsonValue(item, `${path}[${i}]`, seen));
    } else {
        for (const [key, child] of Object.entries(value)) {
            assertJsonValue(child, `${path}.${key}`, seen);
        }
    }
    seen.delete(value);
}

// Stable JSON for bounded size checks. Key order follows insertion here; the
// guard/terminal shapes are fixed-key records, so this is deterministic.
export function canonicalJson(value) {
    assertJsonValue(value, '$');
    return JSON.stringify(value);
}

export function utf8Bytes(value) {
    return Buffer.byteLength(canonicalJson(value), 'utf8');
}

export function createEventRef(journalId, journalGenerationId, seq) {
    const ref = {journalId, journalGenerationId, seq};
    validateEventRef(ref);
    return Object.freeze(ref);
}

export function validateEventRef(ref, expected = {}) {
    assertObject(ref, 'EventRef');
    assertKeys(ref, 'EventRef', ['journalId', 'journalGenerationId', 'seq']);
    assertUuid(ref.journalId, 'EventRef.journalId');
    assertUuid(ref.journalGenerationId, 'EventRef.journalGenerationId');
    assertInt(ref.seq, 'EventRef.seq', 1);
    if (expected.journalId !== undefined && ref.journalId !== expected.journalId) {
        fail('EVENT_REF_BINDING_MISMATCH', 'EventRef.journalId', 'journalId mismatch');
    }
    if (expected.journalGenerationId !== undefined && ref.journalGenerationId !== expected.journalGenerationId) {
        fail('EVENT_REF_BINDING_MISMATCH', 'EventRef.journalGenerationId', 'generation mismatch');
    }
    if (expected.seq !== undefined && ref.seq !== expected.seq) {
        fail('EVENT_REF_BINDING_MISMATCH', 'EventRef.seq', 'seq mismatch');
    }
    if (expected.journal && ref.journalId !== expected.journal.journalId) {
        fail('EVENT_REF_BINDING_MISMATCH', 'EventRef.journalId', 'journal mismatch');
    }
    return ref;
}

export function validateEventRefForEvent(ref, event, context = {}) {
    validateEventRef(ref, context);
    assertObject(event, 'event');
    if (!Number.isSafeInteger(event.seq) || event.seq !== ref.seq) {
        fail('EVENT_REF_BINDING_MISMATCH', 'EventRef.seq', 'ref does not address this event');
    }
    if (context.logicalSessionId !== undefined && event.logicalSessionId !== context.logicalSessionId) {
        fail('EVENT_REF_BINDING_MISMATCH', 'event.logicalSessionId', 'session mismatch');
    }
    if (context.ownerEpoch !== undefined && event.ownerEpoch !== context.ownerEpoch) {
        fail('EVENT_REF_BINDING_MISMATCH', 'event.ownerEpoch', 'ownerEpoch mismatch');
    }
    return ref;
}

export function validateEngineSelection(selection, {role = 'root'} = {}) {
    if (role !== 'root' && role !== 'child') fail('INVALID_ROLE', 'role');
    assertObject(selection, 'EngineSelection');
    assertKeys(selection, 'EngineSelection', ['engineId', 'providerProfileId', 'modelId']);
    assertNonEmptyString(selection.engineId, 'EngineSelection.engineId');
    assertNonEmptyString(selection.providerProfileId, 'EngineSelection.providerProfileId');
    assertNonEmptyString(selection.modelId, 'EngineSelection.modelId');
    return selection;
}

export function isDeliveryKind(kind) {
    return typeof kind === 'string' && DELIVERY_KINDS.includes(kind);
}

function validateNativeOwnershipKey(key, path) {
    assertObject(key, path);
    assertKeys(key, path, ['engineId', 'hostAuthority', 'nativeStoreIdentity', 'nativeSessionRef']);
    assertNonEmptyString(key.engineId, `${path}.engineId`);
    assertNonEmptyString(key.hostAuthority, `${path}.hostAuthority`);
    assertNonEmptyString(key.nativeStoreIdentity, `${path}.nativeStoreIdentity`);
    if (typeof key.nativeSessionRef !== 'string' && !isObject(key.nativeSessionRef)) {
        fail('INVALID_TYPE', `${path}.nativeSessionRef`);
    }
    if (isObject(key.nativeSessionRef)) assertJsonValue(key.nativeSessionRef, `${path}.nativeSessionRef`);
}

function validateNativeCursor(cursor, path, {nullable = true} = {}) {
    if (cursor === null && nullable) return;
    assertObject(cursor, path);
    assertKeys(cursor, path, ['schemaId', 'schemaVersion', 'value']);
    assertNonEmptyString(cursor.schemaId, `${path}.schemaId`);
    assertInt(cursor.schemaVersion, `${path}.schemaVersion`, 1);
    assertJsonValue(cursor.value, `${path}.value`);
}

function validateMethod(method, path) {
    assertObject(method, path);
    assertKeys(method, path, ['id', 'version']);
    assertNonEmptyString(method.id, `${path}.id`);
    assertInt(method.version, `${path}.version`, 1);
}

function validateChunkPrevious(previous, path) {
    assertObject(previous, path);
    assertKeys(previous, path, ['index', 'lastSeq', 'byteLength', 'sha256']);
    assertInt(previous.index, `${path}.index`, 0);
    assertInt(previous.lastSeq, `${path}.lastSeq`, 1);
    assertInt(previous.byteLength, `${path}.byteLength`, 48);
    if (typeof previous.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(previous.sha256)) {
        fail('INVALID_DIGEST', `${path}.sha256`);
    }
}

export function validateJournalChunkStartedPayload(payload, path = 'payload') {
    assertObject(payload, path);
    assertKeys(payload, path, ['journalGenerationId', 'chunkIndex', 'firstSeq', 'previousChunk']);
    assertUuid(payload.journalGenerationId, `${path}.journalGenerationId`);
    assertInt(payload.chunkIndex, `${path}.chunkIndex`, 0);
    assertInt(payload.firstSeq, `${path}.firstSeq`, 1);
    if (payload.chunkIndex === 0) {
        if (payload.firstSeq !== 1) fail('INVALID_GENESIS', `${path}.firstSeq`, 'genesis firstSeq must be 1');
        if (payload.previousChunk !== null) fail('INVALID_GENESIS', `${path}.previousChunk`, 'genesis previousChunk must be null');
    } else {
        if (payload.previousChunk === null) fail('MISSING_FIELD', `${path}.previousChunk`);
        validateChunkPrevious(payload.previousChunk, `${path}.previousChunk`);
        if (payload.previousChunk.index !== payload.chunkIndex - 1) {
            fail('INVALID_CHAIN', `${path}.previousChunk.index`, 'previous chunk index must be contiguous');
        }
        if (payload.previousChunk.lastSeq + 1 !== payload.firstSeq) {
            fail('INVALID_CHAIN', `${path}.firstSeq`, 'firstSeq must follow previous lastSeq');
        }
    }
    return payload;
}

export function validateNativeLoadDescriptor(descriptor, path = 'NativeSessionLoadDescriptor') {
    assertObject(descriptor, path);
    assertKeys(descriptor, path, [
        'schemaVersion',
        'launchReservationRef',
        'sourceStateRef',
        'configDigest',
        'nativeOwnershipKey',
        'method',
        'nativeCursor',
    ]);
    if (descriptor.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    validateEventRef(descriptor.launchReservationRef, {});
    validateEventRef(descriptor.sourceStateRef, {});
    assertNonEmptyString(descriptor.configDigest, `${path}.configDigest`);
    validateNativeOwnershipKey(descriptor.nativeOwnershipKey, `${path}.nativeOwnershipKey`);
    validateMethod(descriptor.method, `${path}.method`);
    validateNativeCursor(descriptor.nativeCursor, `${path}.nativeCursor`, {nullable: true});
    return descriptor;
}

export function validateNativeContinuationDescriptor(descriptor, path = 'NativeContinuationDescriptor') {
    assertObject(descriptor, path);
    assertKeys(descriptor, path, [
        'schemaVersion',
        'attemptId',
        'requestRef',
        'sourceStateRef',
        'configDigest',
        'nativeOwnershipKey',
        'method',
        'nativeCursor',
    ]);
    if (descriptor.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    assertNonEmptyString(descriptor.attemptId, `${path}.attemptId`);
    validateEventRef(descriptor.requestRef, {});
    validateEventRef(descriptor.sourceStateRef, {});
    assertNonEmptyString(descriptor.configDigest, `${path}.configDigest`);
    validateNativeOwnershipKey(descriptor.nativeOwnershipKey, `${path}.nativeOwnershipKey`);
    validateMethod(descriptor.method, `${path}.method`);
    validateNativeCursor(descriptor.nativeCursor, `${path}.nativeCursor`, {nullable: true});
    return descriptor;
}

export function validateCanonicalEvent(event, options = {}) {
    const path = options.path || 'event';
    assertObject(event, path);
    const required = [
        'schemaVersion',
        'type',
        'workspaceScopeId',
        'logicalSessionId',
        'seq',
        'ownerEpoch',
        'purpose',
        'visibility',
        'timestamp',
        'correlationId',
        'contentPolicy',
        'payload',
    ];
    const optional = [
        'segmentId',
        'runtimeId',
        'engineId',
        'adapterId',
        'generation',
        'runId',
        'agentId',
        'operationId',
        'causationId',
    ];
    assertKeys(event, path, required, optional);
    if (event.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    if (typeof event.type !== 'string' || !/^[a-z][a-z0-9_.-]{0,127}$/.test(event.type)) {
        fail('INVALID_TYPE', `${path}.type`);
    }
    assertNonEmptyString(event.workspaceScopeId, `${path}.workspaceScopeId`);
    assertNonEmptyString(event.logicalSessionId, `${path}.logicalSessionId`);
    assertInt(event.seq, `${path}.seq`, 1);
    assertInt(event.ownerEpoch, `${path}.ownerEpoch`, 0);
    assertEnum(event.purpose, `${path}.purpose`, PURPOSE);
    assertEnum(event.visibility, `${path}.visibility`, VISIBILITY);
    assertIso(event.timestamp, `${path}.timestamp`);
    assertNonEmptyString(event.correlationId, `${path}.correlationId`);
    assertEnum(event.contentPolicy, `${path}.contentPolicy`, CONTENT_POLICY);
    assertJsonValue(event.payload, `${path}.payload`);
    for (const key of optional) {
        if (!Object.hasOwn(event, key)) continue;
        if (key === 'generation') assertInt(event[key], `${path}.generation`, 0);
        else assertNonEmptyString(event[key], `${path}.${key}`);
    }
    if (options.expectedSessionId !== undefined && event.logicalSessionId !== options.expectedSessionId) {
        fail('EVENT_SESSION_MISMATCH', `${path}.logicalSessionId`);
    }
    if (options.expectedOwnerEpoch !== undefined && event.ownerEpoch !== options.expectedOwnerEpoch) {
        fail('EVENT_EPOCH_MISMATCH', `${path}.ownerEpoch`);
    }
    if (options.expectedWorkspaceScopeId !== undefined && event.workspaceScopeId !== options.expectedWorkspaceScopeId) {
        fail('EVENT_SCOPE_MISMATCH', `${path}.workspaceScopeId`);
    }
    if (options.expectedSeq !== undefined && event.seq !== options.expectedSeq) {
        fail('EVENT_SEQ_MISMATCH', `${path}.seq`, `expected ${options.expectedSeq}`);
    }
    if (event.type === 'journal_chunk_started') {
        validateJournalChunkStartedPayload(event.payload, `${path}.payload`);
    }
    if (event.type === 'native_session_load_descriptor') {
        validateNativeLoadDescriptor(event.payload, `${path}.payload`);
    }
    if (event.type === 'native_continuation_descriptor') {
        validateNativeContinuationDescriptor(event.payload, `${path}.payload`);
    }
    return event;
}

function validatePolicyRef(ref, path) {
    assertObject(ref, path);
    assertKeys(ref, path, ['id', 'revision', 'digest']);
    assertNonEmptyString(ref.id, `${path}.id`);
    assertInt(ref.revision, `${path}.revision`, 0);
    assertNonEmptyString(ref.digest, `${path}.digest`);
}

function validateResourceConstraint(constraint, capability, path) {
    assertObject(constraint, path);
    switch (constraint.kind) {
        case 'filesystem': {
            assertKeys(constraint, path, ['kind', 'rootUris', 'actions', 'linkPolicy'], ['exactUris', 'maxBytes']);
            assertStringArray(constraint.rootUris, `${path}.rootUris`, {min: 1});
            if (constraint.exactUris !== undefined) assertStringArray(constraint.exactUris, `${path}.exactUris`);
            assertStringArray(constraint.actions, `${path}.actions`, {min: 1});
            const allowed = new Set(['read', 'create', 'replace', 'edit']);
            for (const action of constraint.actions) assertEnum(action, `${path}.actions`, allowed);
            assertEnum(constraint.linkPolicy, `${path}.linkPolicy`, new Set(['reject', 'verified_executor']));
            if (constraint.maxBytes !== undefined) assertInt(constraint.maxBytes, `${path}.maxBytes`, 1);
            if (capability === 'file.read' && !(constraint.actions.length === 1 && constraint.actions[0] === 'read')) {
                fail('CAPABILITY_CONSTRAINT_MISMATCH', `${path}.actions`, 'file.read requires actions=["read"]');
            }
            if (capability === 'file.write' && !constraint.actions.every((a) => a === 'create' || a === 'replace')) {
                fail('CAPABILITY_CONSTRAINT_MISMATCH', `${path}.actions`, 'file.write allows create/replace only');
            }
            if (capability === 'file.edit' && !(constraint.actions.length === 1 && constraint.actions[0] === 'edit')) {
                fail('CAPABILITY_CONSTRAINT_MISMATCH', `${path}.actions`, 'file.edit requires actions=["edit"]');
            }
            return;
        }
        case 'process': {
            assertEnum(constraint.invocation, `${path}.invocation`, new Set(['exact_argv', 'trusted_shell']));
            if (constraint.invocation === 'exact_argv') {
                assertKeys(
                    constraint,
                    path,
                    ['kind', 'invocation', 'executableRef', 'argv', 'cwdUri', 'envPolicyRef', 'timeoutMs'],
                    ['networkPolicyRef'],
                );
                assertNonEmptyString(constraint.executableRef, `${path}.executableRef`);
                if (!Array.isArray(constraint.argv)) fail('INVALID_TYPE', `${path}.argv`);
                constraint.argv.forEach((arg, i) => {
                    if (typeof arg !== 'string') fail('INVALID_TYPE', `${path}.argv[${i}]`);
                });
            } else {
                assertKeys(
                    constraint,
                    path,
                    ['kind', 'invocation', 'shellIdentityRef', 'commandPolicyRef', 'cwdUri', 'envPolicyRef', 'timeoutMs'],
                    ['networkPolicyRef'],
                );
                assertNonEmptyString(constraint.shellIdentityRef, `${path}.shellIdentityRef`);
                validatePolicyRef(constraint.commandPolicyRef, `${path}.commandPolicyRef`);
            }
            assertNonEmptyString(constraint.cwdUri, `${path}.cwdUri`);
            validatePolicyRef(constraint.envPolicyRef, `${path}.envPolicyRef`);
            assertInt(constraint.timeoutMs, `${path}.timeoutMs`, 1);
            if (constraint.networkPolicyRef !== undefined) {
                validatePolicyRef(constraint.networkPolicyRef, `${path}.networkPolicyRef`);
            }
            if (capability !== 'process.execute') {
                fail('CAPABILITY_CONSTRAINT_MISMATCH', path, `${capability} cannot use process constraint`);
            }
            return;
        }
        case 'mcp': {
            assertKeys(constraint, path, ['kind', 'serverIdentity', 'toolNames', 'toolSchemaDigest'], ['argumentPolicyRef']);
            assertNonEmptyString(constraint.serverIdentity, `${path}.serverIdentity`);
            assertStringArray(constraint.toolNames, `${path}.toolNames`, {min: 1});
            assertNonEmptyString(constraint.toolSchemaDigest, `${path}.toolSchemaDigest`);
            if (constraint.argumentPolicyRef !== undefined) {
                validatePolicyRef(constraint.argumentPolicyRef, `${path}.argumentPolicyRef`);
            }
            if (capability !== 'mcp.call') fail('CAPABILITY_CONSTRAINT_MISMATCH', path, `${capability} cannot use mcp constraint`);
            return;
        }
        case 'delegation': {
            assertKeys(constraint, path, ['kind', 'maximumScopeRef', 'maxDepth', 'maxConcurrent'], ['allowedEngineIds']);
            assertNonEmptyString(constraint.maximumScopeRef, `${path}.maximumScopeRef`);
            if (constraint.allowedEngineIds !== undefined) {
                assertStringArray(constraint.allowedEngineIds, `${path}.allowedEngineIds`);
            }
            assertInt(constraint.maxDepth, `${path}.maxDepth`, 0);
            assertInt(constraint.maxConcurrent, `${path}.maxConcurrent`, 0);
            if (capability !== 'agent.delegate') {
                fail('CAPABILITY_CONSTRAINT_MISMATCH', path, `${capability} cannot use delegation constraint`);
            }
            return;
        }
        default:
            fail('UNKNOWN_CONSTRAINT_KIND', `${path}.kind`);
    }
}

export function validateToolScope(scope, path = 'ToolScope') {
    assertObject(scope, path);
    assertKeys(scope, path, ['schemaVersion', 'scopeId', 'policyRefs', 'entries']);
    if (scope.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    assertNonEmptyString(scope.scopeId, `${path}.scopeId`);
    if (!Array.isArray(scope.policyRefs)) fail('INVALID_TYPE', `${path}.policyRefs`);
    scope.policyRefs.forEach((ref, i) => validatePolicyRef(ref, `${path}.policyRefs[${i}]`));
    if (!Array.isArray(scope.entries)) fail('INVALID_TYPE', `${path}.entries`);
    scope.entries.forEach((entry, i) => {
        const p = `${path}.entries[${i}]`;
        assertObject(entry, p);
        assertKeys(entry, p, ['capability', 'constraints']);
        assertEnum(entry.capability, `${p}.capability`, CAPABILITIES);
        validateResourceConstraint(entry.constraints, entry.capability, `${p}.constraints`);
    });
    return scope;
}

export function validatePolicyGrant(grant, path = 'PolicyGrant') {
    assertObject(grant, path);
    assertKeys(
        grant,
        path,
        ['schemaVersion', 'grantId', 'issuerRef', 'policyRef', 'scope', 'appliesTo', 'duration', 'createdAt', 'delegable'],
        ['expiresAt', 'revokedAt'],
    );
    if (grant.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    assertNonEmptyString(grant.grantId, `${path}.grantId`);
    assertNonEmptyString(grant.issuerRef, `${path}.issuerRef`);
    validatePolicyRef(grant.policyRef, `${path}.policyRef`);
    validateToolScope(grant.scope, `${path}.scope`);
    assertObject(grant.appliesTo, `${path}.appliesTo`);
    assertKeys(grant.appliesTo, `${path}.appliesTo`, ['workspaceScopeId'], ['logicalSessionId']);
    assertNonEmptyString(grant.appliesTo.workspaceScopeId, `${path}.appliesTo.workspaceScopeId`);
    if (grant.appliesTo.logicalSessionId !== undefined) {
        assertNonEmptyString(grant.appliesTo.logicalSessionId, `${path}.appliesTo.logicalSessionId`);
    }
    assertEnum(grant.duration, `${path}.duration`, new Set(['session', 'workspace']));
    assertIso(grant.createdAt, `${path}.createdAt`);
    if (grant.expiresAt !== undefined) assertIso(grant.expiresAt, `${path}.expiresAt`);
    if (grant.revokedAt !== undefined) assertIso(grant.revokedAt, `${path}.revokedAt`);
    assertBool(grant.delegable, `${path}.delegable`);
    return grant;
}

function validateJournalCoordinates(coords, path) {
    assertObject(coords, path);
    assertKeys(coords, path, ['journalId', 'journalGenerationId']);
    assertUuid(coords.journalId, `${path}.journalId`);
    assertUuid(coords.journalGenerationId, `${path}.journalGenerationId`);
}

function validateMappingEntry(entry, path) {
    assertObject(entry, path);
    if (entry.kind === 'pair') {
        assertKeys(entry, path, ['kind', 'oldRef', 'newRef'], ['expectedType', 'bindings']);
        validateEventRef(entry.oldRef);
        validateEventRef(entry.newRef);
        if (entry.expectedType !== undefined) assertNonEmptyString(entry.expectedType, `${path}.expectedType`);
        if (entry.bindings !== undefined) {
            assertObject(entry.bindings, `${path}.bindings`);
            assertJsonValue(entry.bindings, `${path}.bindings`);
        }
        return entry;
    }
    if (entry.kind === 'preserve-range') {
        assertKeys(entry, path, ['kind', 'old', 'rule']);
        assertObject(entry.old, `${path}.old`);
        assertKeys(entry.old, `${path}.old`, ['journalId', 'journalGenerationId', 'seqStart', 'seqEnd']);
        assertUuid(entry.old.journalId, `${path}.old.journalId`);
        assertUuid(entry.old.journalGenerationId, `${path}.old.journalGenerationId`);
        assertInt(entry.old.seqStart, `${path}.old.seqStart`, 1);
        assertInt(entry.old.seqEnd, `${path}.old.seqEnd`, 1);
        if (entry.old.seqEnd < entry.old.seqStart) {
            fail('INVALID_RANGE', `${path}.old.seqEnd`, 'seqEnd must be >= seqStart');
        }
        assertObject(entry.rule, `${path}.rule`);
        assertKeys(entry.rule, `${path}.rule`, ['preserveSeq'], ['expectedType']);
        if (entry.rule.preserveSeq !== true) fail('INVALID_MAPPING_RULE', `${path}.rule.preserveSeq`);
        if (entry.rule.expectedType !== undefined) assertNonEmptyString(entry.rule.expectedType, `${path}.rule.expectedType`);
        return entry;
    }
    fail('INVALID_MAPPING_ENTRY', `${path}.kind`);
}

export function validateMappingRecord(record, path = 'MappingRecord') {
    assertObject(record, path);
    if (typeof record.type !== 'string') fail('MISSING_FIELD', `${path}.type`);
    switch (record.type) {
        case 'ref_mapping_started': {
            assertKeys(record, path, [
                'type',
                'migrationId',
                'source',
                'target',
                'capturedSourceCursor',
                'mappingSchemaVersion',
                'ruleVersion',
            ]);
            assertNonEmptyString(record.migrationId, `${path}.migrationId`);
            validateJournalCoordinates(record.source, `${path}.source`);
            validateJournalCoordinates(record.target, `${path}.target`);
            validateEventRef(record.capturedSourceCursor, record.source);
            if (record.mappingSchemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.mappingSchemaVersion`);
            assertNonEmptyString(record.ruleVersion, `${path}.ruleVersion`);
            return record;
        }
        case 'ref_mapping_batch': {
            assertKeys(record, path, ['type', 'migrationId', 'batchIndex', 'entries']);
            assertNonEmptyString(record.migrationId, `${path}.migrationId`);
            assertInt(record.batchIndex, `${path}.batchIndex`, 0);
            if (!Array.isArray(record.entries) || record.entries.length === 0) {
                fail('INVALID_TYPE', `${path}.entries`, 'batch entries must be non-empty');
            }
            record.entries.forEach((entry, i) => validateMappingEntry(entry, `${path}.entries[${i}]`));
            return record;
        }
        case 'ref_mapping_committed': {
            assertKeys(record, path, [
                'type',
                'migrationId',
                'startedRef',
                'batchCount',
                'entryCount',
                'firstBatchRef',
                'lastBatchRef',
                'coverage',
            ]);
            assertNonEmptyString(record.migrationId, `${path}.migrationId`);
            validateEventRef(record.startedRef);
            assertInt(record.batchCount, `${path}.batchCount`, 0);
            assertInt(record.entryCount, `${path}.entryCount`, 0);
            if (record.batchCount === 0) {
                if (record.firstBatchRef !== null || record.lastBatchRef !== null) {
                    fail('INVALID_MAPPING_COMMIT', `${path}.firstBatchRef`, 'empty migration must have null bounds');
                }
                if (record.entryCount !== 0) fail('INVALID_MAPPING_COMMIT', `${path}.entryCount`, 'empty migration has zero entries');
            } else {
                validateEventRef(record.firstBatchRef);
                validateEventRef(record.lastBatchRef);
            }
            assertObject(record.coverage, `${path}.coverage`);
            assertKeys(record.coverage, `${path}.coverage`, ['ruleVersion'], ['ranges']);
            assertNonEmptyString(record.coverage.ruleVersion, `${path}.coverage.ruleVersion`);
            return record;
        }
        default:
            fail('UNKNOWN_MAPPING_TYPE', `${path}.type`);
    }
}

// Validates a complete start -> batches -> commit control sequence without
// materialising a global EventRef table.
export function validateMappingSequence(records, {journalId, journalGenerationId, migrationId} = {}) {
    if (!Array.isArray(records)) fail('INVALID_TYPE', 'records');
    let start = null;
    let commit = null;
    const batches = [];
    records.forEach((record, i) => {
        validateMappingRecord(record, `records[${i}]`);
        if (migrationId !== undefined && record.type !== 'ref_mapping_committed' && record.migrationId !== migrationId) {
            fail('MAPPING_ID_CONFLICT', `records[${i}].migrationId`);
        }
        if (record.type === 'ref_mapping_started') {
            if (start) fail('DUPLICATE_MAPPING_START', `records[${i}]`);
            start = record;
        } else if (record.type === 'ref_mapping_batch') {
            if (!start) fail('BATCH_BEFORE_START', `records[${i}]`);
            if (commit) fail('BATCH_AFTER_COMMIT', `records[${i}]`);
            if (record.migrationId !== start.migrationId) fail('MAPPING_ID_CONFLICT', `records[${i}].migrationId`);
            batches.push(record);
        } else {
            if (commit) fail('DUPLICATE_MAPPING_COMMIT', `records[${i}]`);
            if (!start) fail('COMMIT_BEFORE_START', `records[${i}]`);
            if (record.migrationId !== start.migrationId) fail('MAPPING_ID_CONFLICT', `records[${i}].migrationId`);
            commit = record;
        }
    });
    if (!start) fail('MAPPING_START_MISSING', 'records');
    if (!commit) fail('MAPPING_COMMIT_MISSING', 'records');
    if (journalId !== undefined && start.target.journalId !== journalId) {
        fail('EVENT_REF_BINDING_MISMATCH', 'start.target.journalId');
    }
    if (journalGenerationId !== undefined && start.target.journalGenerationId !== journalGenerationId) {
        fail('EVENT_REF_BINDING_MISMATCH', 'start.target.journalGenerationId');
    }
    if (batches.length !== commit.batchCount) {
        fail('MAPPING_COUNT_MISMATCH', 'commit.batchCount', `${batches.length} batches present`);
    }
    let entries = 0;
    batches.forEach((batch, i) => {
        if (batch.batchIndex !== i) fail('MAPPING_BATCH_ORDER', `batches[${i}].batchIndex`);
        entries += batch.entries.length;
    });
    if (entries !== commit.entryCount) {
        fail('MAPPING_COUNT_MISMATCH', 'commit.entryCount', `${entries} entries present`);
    }
    return {start, batches, commit};
}

export function validateQueueItem(item, path = 'QueueItem') {
    assertObject(item, path);
    assertKeys(item, path, ['inputId', 'state', 'currentAttemptId', 'stateRevision']);
    assertNonEmptyString(item.inputId, `${path}.inputId`);
    assertEnum(item.state, `${path}.state`, new Set(QUEUE_STATES));
    if (item.currentAttemptId !== null) assertNonEmptyString(item.currentAttemptId, `${path}.currentAttemptId`);
    validateEventRef(item.stateRevision);
    if (['in_flight', 'delivery_unknown', 'delivered'].includes(item.state) && item.currentAttemptId === null) {
        fail('MISSING_ATTEMPT', `${path}.currentAttemptId`, `${item.state} requires currentAttemptId`);
    }
    return item;
}

export function checkQueueCAS(item, {inputId, expectedCurrentAttemptId, expectedStateRevision}) {
    validateQueueItem(item);
    if (item.inputId !== inputId) fail('QUEUE_CAS_CONFLICT', 'inputId');
    if (item.currentAttemptId !== expectedCurrentAttemptId) fail('QUEUE_CAS_CONFLICT', 'currentAttemptId');
    validateEventRef(expectedStateRevision);
    if (
        item.stateRevision.journalId !== expectedStateRevision.journalId ||
        item.stateRevision.journalGenerationId !== expectedStateRevision.journalGenerationId ||
        item.stateRevision.seq !== expectedStateRevision.seq
    ) {
        fail('QUEUE_CAS_CONFLICT', 'stateRevision');
    }
    return item;
}

export function queueEntryBytes(entry) {
    return utf8Bytes(entry);
}

export function validatePlannedDelivery(record, path = 'PlannedDelivery') {
    assertObject(record, path);
    assertKeys(
        record,
        path,
        [
            'schemaVersion',
            'attemptId',
            'kind',
            'logicalSessionId',
            'agentId',
            'segmentId',
            'ownerEpoch',
            'runtimeId',
            'generation',
            'runId',
            'purpose',
            'sourceRefs',
            'queueItemRef',
        ],
        ['projectionRef', 'deliveryCut', 'nativeLoadRef', 'nativeContinuationRef'],
    );
    if (record.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    assertNonEmptyString(record.attemptId, `${path}.attemptId`);
    if (!isDeliveryKind(record.kind)) fail('INVALID_DELIVERY_KIND', `${path}.kind`);
    assertNonEmptyString(record.logicalSessionId, `${path}.logicalSessionId`);
    assertNonEmptyString(record.agentId, `${path}.agentId`);
    assertNonEmptyString(record.segmentId, `${path}.segmentId`);
    assertInt(record.ownerEpoch, `${path}.ownerEpoch`, 0);
    assertNonEmptyString(record.runtimeId, `${path}.runtimeId`);
    assertInt(record.generation, `${path}.generation`, 0);
    assertNonEmptyString(record.runId, `${path}.runId`);
    assertEnum(record.purpose, `${path}.purpose`, PURPOSE);
    if (!Array.isArray(record.sourceRefs) || record.sourceRefs.length === 0) {
        fail('INVALID_TYPE', `${path}.sourceRefs`, 'at least one source ref is required');
    }
    record.sourceRefs.forEach((ref, i) => validateEventRef(ref, {}));
    if (record.queueItemRef !== null) validateEventRef(record.queueItemRef);
    for (const key of ['projectionRef', 'deliveryCut', 'nativeLoadRef', 'nativeContinuationRef']) {
        if (record[key] !== undefined) validateEventRef(record[key]);
    }
    if (record.kind === 'native_continue') {
        if (record.queueItemRef !== null) {
            fail('INVALID_DELIVERY_KIND', `${path}.queueItemRef`, 'native_continue must have null queueItemRef');
        }
        if (record.nativeContinuationRef === undefined) {
            fail('MISSING_FIELD', `${path}.nativeContinuationRef`, 'native_continue requires continuation descriptor ref');
        }
        if (record.nativeLoadRef !== undefined) {
            fail('INVALID_FIELD', `${path}.nativeLoadRef`, 'native_continue uses its continuation descriptor');
        }
    } else {
        if (record.nativeContinuationRef !== undefined) {
            fail('INVALID_FIELD', `${path}.nativeContinuationRef`, 'prompt cannot carry native continuation ref');
        }
    }
    return record;
}

export function validatePermissionRequest(request, path = 'PermissionRequest') {
    assertObject(request, path);
    const required = [
        'schemaVersion',
        'logicalSessionId',
        'workspaceScopeId',
        'ownerEpoch',
        'agentId',
        'segmentId',
        'runtimeId',
        'generation',
        'engineId',
        'adapterId',
        'runId',
        'operationId',
        'requestId',
        'deliveryAttemptId',
        'deliveryAttemptRef',
        'nativeSessionRef',
        'correlationInstanceId',
        'tool',
        'capability',
        'inputDigest',
        'scopeRef',
        'policyRefs',
        'resourceTargets',
        'argumentsRef',
        'enforcementRef',
        'preview',
        'riskClass',
        'createdAt',
        'timeoutMs',
        'expiresAt',
        'bindingNonce',
    ];
    assertKeys(request, path, required);
    if (request.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    for (const key of [
        'logicalSessionId',
        'workspaceScopeId',
        'agentId',
        'segmentId',
        'runtimeId',
        'engineId',
        'adapterId',
        'runId',
        'operationId',
        'requestId',
        'deliveryAttemptId',
        'correlationInstanceId',
        'tool',
        'inputDigest',
        'scopeRef',
        'enforcementRef',
        'bindingNonce',
    ]) {
        assertNonEmptyString(request[key], `${path}.${key}`);
    }
    assertInt(request.ownerEpoch, `${path}.ownerEpoch`, 0);
    assertInt(request.generation, `${path}.generation`, 0);
    validateEventRef(request.deliveryAttemptRef);
    if (request.nativeSessionRef !== null) assertJsonValue(request.nativeSessionRef, `${path}.nativeSessionRef`);
    assertEnum(request.capability, `${path}.capability`, CAPABILITIES);
    if (!Array.isArray(request.policyRefs)) fail('INVALID_TYPE', `${path}.policyRefs`);
    request.policyRefs.forEach((ref, i) => validatePolicyRef(ref, `${path}.policyRefs[${i}]`));
    if (!Array.isArray(request.resourceTargets)) fail('INVALID_TYPE', `${path}.resourceTargets`);
    request.resourceTargets.forEach((target, i) => {
        const p = `${path}.resourceTargets[${i}]`;
        assertObject(target, p);
        assertKeys(target, p, ['kind', 'display', 'resolvedRef']);
        assertNonEmptyString(target.kind, `${p}.kind`);
        if (typeof target.display !== 'string') fail('INVALID_TYPE', `${p}.display`);
        assertNonEmptyString(target.resolvedRef, `${p}.resolvedRef`);
    });
    assertObject(request.argumentsRef, `${path}.argumentsRef`);
    assertKeys(request.argumentsRef, `${path}.argumentsRef`, ['kind', 'sha256', 'size']);
    assertEnum(request.argumentsRef.kind, `${path}.argumentsRef.kind`, new Set(['inline', 'blob']));
    if (typeof request.argumentsRef.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(request.argumentsRef.sha256)) {
        fail('INVALID_DIGEST', `${path}.argumentsRef.sha256`);
    }
    assertInt(request.argumentsRef.size, `${path}.argumentsRef.size`, 0);
    assertObject(request.preview, `${path}.preview`);
    assertKeys(request.preview, `${path}.preview`, ['redactedArguments', 'redactionApplied', 'redactions']);
    assertJsonValue(request.preview.redactedArguments, `${path}.preview.redactedArguments`);
    assertBool(request.preview.redactionApplied, `${path}.preview.redactionApplied`);
    if (!Array.isArray(request.preview.redactions)) fail('INVALID_TYPE', `${path}.preview.redactions`);
    request.preview.redactions.forEach((r, i) => {
        const p = `${path}.preview.redactions[${i}]`;
        assertObject(r, p);
        assertKeys(r, p, ['fieldPath', 'reasonCode']);
        assertNonEmptyString(r.fieldPath, `${p}.fieldPath`);
        assertNonEmptyString(r.reasonCode, `${p}.reasonCode`);
    });
    assertEnum(request.riskClass, `${path}.riskClass`, new Set(['read', 'write', 'execution', 'external', 'delegation']));
    assertIso(request.createdAt, `${path}.createdAt`);
    assertInt(request.timeoutMs, `${path}.timeoutMs`, 1);
    assertIso(request.expiresAt, `${path}.expiresAt`);
    return request;
}

export function validatePermissionDecision(decision, path = 'PermissionDecision') {
    assertObject(decision, path);
    assertKeys(
        decision,
        path,
        [
            'schemaVersion',
            'decisionId',
            'requestId',
            'bindingDigest',
            'resolution',
            'origin',
            'policyRefs',
            'remember',
            'decidedAt',
            'reasonCode',
        ],
        ['principalRef', 'surfaceRef', 'grantRef'],
    );
    if (decision.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    assertNonEmptyString(decision.decisionId, `${path}.decisionId`);
    assertNonEmptyString(decision.requestId, `${path}.requestId`);
    assertNonEmptyString(decision.bindingDigest, `${path}.bindingDigest`);
    assertEnum(decision.resolution, `${path}.resolution`, new Set(['allow', 'deny', 'expired', 'cancelled']));
    assertEnum(decision.origin, `${path}.origin`, new Set(['user', 'policy', 'system']));
    if (!Array.isArray(decision.policyRefs)) fail('INVALID_TYPE', `${path}.policyRefs`);
    decision.policyRefs.forEach((ref, i) => validatePolicyRef(ref, `${path}.policyRefs[${i}]`));
    assertEnum(decision.remember, `${path}.remember`, new Set(['none', 'session', 'workspace']));
    assertIso(decision.decidedAt, `${path}.decidedAt`);
    assertNonEmptyString(decision.reasonCode, `${path}.reasonCode`);
    for (const key of ['principalRef', 'surfaceRef', 'grantRef']) {
        if (decision[key] !== undefined) assertNonEmptyString(decision[key], `${path}.${key}`);
    }
    return decision;
}

// A permission request binds to a planned delivery attempt. The existence of
// an earlier acceptance receipt is deliberately not required: the first
// native processing frame may carry the request itself.
export function validatePermissionBinding(request, plannedDelivery, plannedRef, context = {}) {
    validatePermissionRequest(request);
    validatePlannedDelivery(plannedDelivery);
    validateEventRef(plannedRef);
    const pairs = [
        ['logicalSessionId', request.logicalSessionId, plannedDelivery.logicalSessionId],
        ['agentId', request.agentId, plannedDelivery.agentId],
        ['segmentId', request.segmentId, plannedDelivery.segmentId],
        ['ownerEpoch', request.ownerEpoch, plannedDelivery.ownerEpoch],
        ['runtimeId', request.runtimeId, plannedDelivery.runtimeId],
        ['generation', request.generation, plannedDelivery.generation],
        ['runId', request.runId, plannedDelivery.runId],
        ['deliveryAttemptId', request.deliveryAttemptId, plannedDelivery.attemptId],
    ];
    for (const [field, actual, expected] of pairs) {
        if (actual !== expected) fail('PERMISSION_BINDING_MISMATCH', `PermissionRequest.${field}`);
    }
    if (
        request.deliveryAttemptRef.journalId !== plannedRef.journalId ||
        request.deliveryAttemptRef.journalGenerationId !== plannedRef.journalGenerationId ||
        request.deliveryAttemptRef.seq !== plannedRef.seq
    ) {
        fail('PERMISSION_BINDING_MISMATCH', 'PermissionRequest.deliveryAttemptRef');
    }
    for (const [field, expected] of Object.entries(context)) {
        if (expected !== undefined && request[field] !== expected) {
            fail('PERMISSION_BINDING_MISMATCH', `PermissionRequest.${field}`);
        }
    }
    return request;
}

function scanForRefArrays(value, path, errors) {
    if (Array.isArray(value)) {
        if (value.some((item) => isObject(item) && typeof item.journalId === 'string' && typeof item.seq === 'number')) {
            errors.push(new ValidationError('GUARD_REFS_ARRAY_FORBIDDEN', path));
        }
        return;
    }
    if (isObject(value)) {
        for (const [key, child] of Object.entries(value)) {
            if (/refs?$/i.test(key) && Array.isArray(child)) {
                errors.push(new ValidationError('GUARD_REFS_ARRAY_FORBIDDEN', `${path}.${key}`));
            }
            scanForRefArrays(child, `${path}.${key}`, errors);
        }
    }
}

export function validateProviderBinding(record, path = 'ProviderBinding') {
    assertObject(record, path);
    const refErrors = [];
    scanForRefArrays(record, path, refErrors);
    if (refErrors.length) throw refErrors[0];
    assertKeys(record, path, [
        'schemaVersion',
        'installBinding',
        'hostAuthority',
        'providerControlRootId',
        'initializationOperationId',
        'initializationOwnerInstanceId',
        'revision',
    ]);
    if (record.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    for (const key of [
        'installBinding',
        'hostAuthority',
        'providerControlRootId',
        'initializationOperationId',
        'initializationOwnerInstanceId',
    ]) {
        assertNonEmptyString(record[key], `${path}.${key}`);
    }
    assertInt(record.revision, `${path}.revision`, 0);
    const errors = [];
    scanForRefArrays(record, path, errors);
    if (errors.length) throw errors[0];
    const bytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
    if (bytes > MAX_GUARD_BYTES) {
        fail('GUARD_OVERSIZE', path, `${bytes} bytes > ${MAX_GUARD_BYTES}`);
    }
    return {record, bytes};
}

export function validateTerminalProof(envelope, options = {}) {
    const path = options.path || 'TerminalProof';
    assertObject(envelope, path);
    assertKeys(
        envelope,
        path,
        [
            'schemaVersion',
            'retirementId',
            'deletionMarker',
            'workspaceScopeId',
            'logicalSessionId',
            'runtimeId',
            'launchRef',
            'proofClass',
            'predicateId',
            'predicateVersion',
            'observedOutcome',
            'declaredBounds',
        ],
        ['coverage', 'closure', 'evidenceRef', 'retirementState', 'reasonCode'],
    );
    if (envelope.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    for (const key of [
        'retirementId',
        'deletionMarker',
        'workspaceScopeId',
        'logicalSessionId',
        'runtimeId',
        'proofClass',
        'predicateId',
        'observedOutcome',
    ]) {
        assertNonEmptyString(envelope[key], `${path}.${key}`);
    }
    assertInt(envelope.predicateVersion, `${path}.predicateVersion`, 1);
    validateEventRef(envelope.launchRef);
    assertObject(envelope.declaredBounds, `${path}.declaredBounds`);
    assertKeys(envelope.declaredBounds, `${path}.declaredBounds`, ['maxEncodedBytes', 'artifactCapBytes']);
    assertInt(envelope.declaredBounds.maxEncodedBytes, `${path}.declaredBounds.maxEncodedBytes`, 1);
    assertInt(envelope.declaredBounds.artifactCapBytes, `${path}.declaredBounds.artifactCapBytes`, 1);
    if (envelope.declaredBounds.maxEncodedBytes > MAX_TERMINAL_ENVELOPE_BYTES) {
        fail('PROOF_BOUND_EXCEEDED', `${path}.declaredBounds.maxEncodedBytes`);
    }
    if (envelope.declaredBounds.artifactCapBytes > ARTIFACT_CEILING_BYTES) {
        fail('PROOF_BOUND_EXCEEDED', `${path}.declaredBounds.artifactCapBytes`);
    }
    if (envelope.retirementState === 'review_required') {
        assertEnum(envelope.reasonCode, `${path}.reasonCode`, new Set(RETIREMENT_REVIEW_REASONS));
    } else if (envelope.reasonCode !== undefined) {
        fail('INVALID_FIELD', `${path}.reasonCode`, 'reasonCode requires retirementState=review_required');
    }
    if (envelope.coverage !== undefined) assertJsonValue(envelope.coverage, `${path}.coverage`);
    if (envelope.closure !== undefined) assertJsonValue(envelope.closure, `${path}.closure`);
    if (envelope.evidenceRef !== undefined) {
        const ref = envelope.evidenceRef;
        const p = `${path}.evidenceRef`;
        assertObject(ref, p);
        assertKeys(ref, p, ['schemaVersion', 'artifactId', 'sha256', 'encodedBytes']);
        if (ref.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${p}.schemaVersion`);
        assertNonEmptyString(ref.artifactId, `${p}.artifactId`);
        if (typeof ref.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(ref.sha256)) {
            fail('INVALID_DIGEST', `${p}.sha256`);
        }
        assertInt(ref.encodedBytes, `${p}.encodedBytes`, 1);
        if (ref.encodedBytes > envelope.declaredBounds.artifactCapBytes) {
            fail('PROOF_BOUND_EXCEEDED', `${p}.encodedBytes`, 'exceeds declared artifact cap');
        }
    }
    const bytes = utf8Bytes(envelope);
    if (bytes > envelope.declaredBounds.maxEncodedBytes) {
        fail('PROOF_BOUND_EXCEEDED', path, `${bytes} bytes > declared max ${envelope.declaredBounds.maxEncodedBytes}`);
    }
    if (bytes > MAX_TERMINAL_ENVELOPE_BYTES) {
        fail('PROOF_BOUND_EXCEEDED', path, `${bytes} bytes > ${MAX_TERMINAL_ENVELOPE_BYTES}`);
    }
    return {envelope, bytes};
}

export function validateToolWitness(witness, path = 'ToolWitness') {
    assertObject(witness, path);
    assertKeys(
        witness,
        path,
        ['schemaVersion', 'operationId', 'requestId', 'tool', 'capability', 'operationDigest', 'state'],
        ['grantRef', 'acceptanceReceiptRef', 'intentRef', 'outcome'],
    );
    if (witness.schemaVersion !== 1) fail('UNSUPPORTED_SCHEMA', `${path}.schemaVersion`);
    for (const key of ['operationId', 'requestId', 'tool', 'operationDigest']) {
        assertNonEmptyString(witness[key], `${path}.${key}`);
    }
    assertEnum(witness.capability, `${path}.capability`, CAPABILITIES);
    assertEnum(witness.state, `${path}.state`, new Set(['planned', 'allowed', 'denied', 'started', 'succeeded', 'failed', 'unknown', 'cancelled']));
    for (const key of ['grantRef', 'acceptanceReceiptRef']) {
        if (witness[key] !== undefined) assertNonEmptyString(witness[key], `${path}.${key}`);
    }
    if (witness.intentRef !== undefined) validateEventRef(witness.intentRef);
    if (witness.outcome !== undefined) assertNonEmptyString(witness.outcome, `${path}.outcome`);
    return witness;
}

export function listContractSchemas() {
    // The JSON files next to this module are the published schema documents;
    // callers read them directly. This list is the versioned inventory.
    return Object.freeze([
        'event-ref.schema.json',
        'canonical-event.schema.json',
        'engine-selection.schema.json',
        'policy-grant.schema.json',
        'mapping-record.schema.json',
        'delivery.schema.json',
        'provider-binding.schema.json',
        'terminal-proof.schema.json',
    ]);
}
