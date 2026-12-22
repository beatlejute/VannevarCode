import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {
    ARTIFACT_CEILING_BYTES,
    MAX_GUARD_BYTES,
    MAX_TERMINAL_ENVELOPE_BYTES,
    ValidationError,
    isDeliveryKind,
    validateCanonicalEvent,
    validateEventRef,
    validateEventRefForEvent,
    validateNativeContinuationDescriptor,
    validateNativeLoadDescriptor,
    validatePermissionBinding,
    validatePermissionRequest,
    validatePlannedDelivery,
    validateProviderBinding,
    validateTerminalProof,
    validateToolWitness,
} from '../../runtime/unified/contracts/index.mjs';
import {
    REPO_ROOT,
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sha256File,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'core_schemas_AUTO';
const FIXTURE = 'test/unified/fixtures/contracts/goldens.json';
const MODULE = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/core-schemas.test.mjs';
const SCHEMA_DIR = 'runtime/unified/contracts/schemas';
const SOURCE_PATHS = [
    MODULE,
    FIXTURE,
    SELF,
    ...readdirSync(path.join(REPO_ROOT, SCHEMA_DIR))
        .filter((n) => n.endsWith('.json'))
        .map((n) => `${SCHEMA_DIR}/${n}`),
];
const fixture = JSON.parse(readFileSync(path.join(REPO_ROOT, FIXTURE), 'utf8'));
const fixtureBytesBefore = readFileSync(path.join(REPO_ROOT, FIXTURE));
const isolationRoot = createIsolatedRoot('core-schemas-auto');
const cases = [];

function expectCode(fn, code) {
    let thrown = null;
    try {
        fn();
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown, `expected ${code}`);
    assert.ok(thrown instanceof ValidationError, `expected ValidationError, got ${thrown?.name}`);
    assert.equal(thrown.code, code, `expected ${code}, got ${thrown.code}`);
}

const source = () => sourceOf([MODULE, FIXTURE, SELF]);

test('core_schemas_AUTO-01 separates runtime generation and ownerEpoch from journalGenerationId', async () => {
    await recordCase(cases, {
        id: 'core_schemas_AUTO-01',
        expected: 'runtime generation/ownerEpoch and journalGenerationId occupy separate typed fields',
        method: 'contract validator calls on valid and invalid fixtures',
        source: source(),
        run() {
            validateCanonicalEvent(fixture.event);
            validateEventRef(fixture.eventRef);
            const badEpoch = {...fixture.event, ownerEpoch: fixture.ids.journalGenerationId};
            expectCode(() => validateCanonicalEvent(badEpoch), 'INVALID_INTEGER');
            expectCode(
                () => validateCanonicalEvent({...fixture.event, journalGenerationId: fixture.ids.journalGenerationId}),
                'UNKNOWN_FIELD',
            );
            expectCode(() => validateEventRef({...fixture.eventRef, generation: 2}), 'UNKNOWN_FIELD');
            return {generation: fixture.event.generation, ownerEpoch: fixture.event.ownerEpoch, journalGenerationId: fixture.eventRef.journalGenerationId};
        },
    });
});

test('core_schemas_AUTO-02 rejects cross-generation refs and wrong event bindings', async () => {
    await recordCase(cases, {
        id: 'core_schemas_AUTO-02',
        expected: 'refs from another generation or addressing another event/session/epoch are rejected',
        method: 'contract validator calls',
        source: source(),
        run() {
            validateEventRefForEvent(fixture.eventRef, fixture.event, {logicalSessionId: 'session-1', ownerEpoch: 3});
            expectCode(
                () => validateEventRef(fixture.otherGenerationRef, {journalGenerationId: fixture.ids.journalGenerationId}),
                'EVENT_REF_BINDING_MISMATCH',
            );
            expectCode(
                () => validateEventRefForEvent(fixture.eventRef, {...fixture.event, seq: 8}, {}),
                'EVENT_REF_BINDING_MISMATCH',
            );
            expectCode(
                () => validateEventRefForEvent(fixture.eventRef, fixture.event, {logicalSessionId: 'other-session'}),
                'EVENT_REF_BINDING_MISMATCH',
            );
            return {rejected: ['cross-generation', 'seq-mismatch', 'session-mismatch']};
        },
    });
});

test('core_schemas_AUTO-03 keeps load descriptor passive and delivery kinds limited to prompt/native_continue', async () => {
    await recordCase(cases, {
        id: 'core_schemas_AUTO-03',
        expected: 'load descriptor creates no run; only prompt and native_continue are delivery kinds',
        method: 'contract validator calls',
        source: source(),
        run() {
            validateNativeLoadDescriptor(fixture.nativeLoadDescriptor);
            validateNativeContinuationDescriptor(fixture.nativeContinuationDescriptor);
            validatePlannedDelivery(fixture.plannedPrompt);
            assert.deepEqual(['prompt', 'native_continue', 'native_load'].map(isDeliveryKind), [true, true, false]);
            expectCode(
                () => validatePlannedDelivery({...fixture.plannedPrompt, kind: 'native_load'}),
                'INVALID_DELIVERY_KIND',
            );
            const continuation = {
                ...fixture.plannedPrompt,
                kind: 'native_continue',
                queueItemRef: null,
                nativeContinuationRef: fixture.eventRef,
            };
            validatePlannedDelivery(continuation);
            expectCode(
                () => validatePlannedDelivery({...continuation, queueItemRef: fixture.eventRef}),
                'INVALID_DELIVERY_KIND',
            );
            return {deliveryKinds: ['prompt', 'native_continue'], passiveDescriptorAccepted: true};
        },
    });
});

test('core_schemas_AUTO-04 bounds guard and terminal proof schemas', async () => {
    await recordCase(cases, {
        id: 'core_schemas_AUTO-04',
        expected: 'guard <=16 KiB rejects ref arrays; terminal schema has declared encoded bounds',
        method: 'contract validator calls and JSON byte counts',
        source: source(),
        run() {
            const guard = validateProviderBinding(fixture.providerBinding);
            assert.ok(guard.bytes <= MAX_GUARD_BYTES);
            expectCode(
                () => validateProviderBinding({...fixture.providerBinding, launchRefs: [fixture.eventRef]}),
                'GUARD_REFS_ARRAY_FORBIDDEN',
            );
            expectCode(
                () => validateProviderBinding({...fixture.providerBinding, installBinding: 'x'.repeat(MAX_GUARD_BYTES)}),
                'GUARD_OVERSIZE',
            );
            const terminal = validateTerminalProof(fixture.terminalProof);
            assert.ok(terminal.bytes <= MAX_TERMINAL_ENVELOPE_BYTES);
            assert.equal(fixture.terminalProof.declaredBounds.artifactCapBytes, ARTIFACT_CEILING_BYTES);
            expectCode(
                () =>
                    validateTerminalProof({
                        ...fixture.terminalProof,
                        declaredBounds: {maxEncodedBytes: MAX_TERMINAL_ENVELOPE_BYTES + 1, artifactCapBytes: ARTIFACT_CEILING_BYTES},
                    }),
                'PROOF_BOUND_EXCEEDED',
            );
            expectCode(
                () => validateTerminalProof({...fixture.terminalProof, closure: {x: 'y'.repeat(MAX_TERMINAL_ENVELOPE_BYTES)}}),
                'PROOF_BOUND_EXCEEDED',
            );
            return {guardBytes: guard.bytes, terminalBytes: terminal.bytes, declared: fixture.terminalProof.declaredBounds};
        },
    });
});

test('core_schemas_AUTO-05 accepts first permission binding without an acceptance receipt', async () => {
    await recordCase(cases, {
        id: 'core_schemas_AUTO-05',
        expected: 'prompt and first permission binding require a planned delivery, not a prior acceptance receipt',
        method: 'contract validator calls',
        source: source(),
        run() {
            const request = {
                schemaVersion: 1,
                logicalSessionId: 'session-1',
                workspaceScopeId: 'scope-1',
                ownerEpoch: 3,
                agentId: 'agent-1',
                segmentId: 'segment-1',
                runtimeId: 'runtime-1',
                generation: 2,
                engineId: 'test/alpha',
                adapterId: 'test/alpha/v1',
                runId: 'run-1',
                operationId: 'operation-1',
                requestId: 'request-1',
                deliveryAttemptId: 'attempt-1',
                deliveryAttemptRef: fixture.eventRef,
                nativeSessionRef: null,
                correlationInstanceId: 'correlation-instance-1',
                tool: 'Read',
                capability: 'file.read',
                inputDigest: 'sha256:' + 'b'.repeat(64),
                scopeRef: 'scope-1',
                policyRefs: [{id: 'policy-1', revision: 1, digest: 'sha256:policy'}],
                resourceTargets: [{kind: 'file', display: 'fixture.txt', resolvedRef: 'file:///tmp/fixture.txt'}],
                argumentsRef: {kind: 'inline', sha256: 'c'.repeat(64), size: 12},
                enforcementRef: 'gate:attestation-1',
                preview: {redactedArguments: {path: 'fixture.txt'}, redactionApplied: false, redactions: []},
                riskClass: 'read',
                createdAt: '2026-12-17T10:00:00.000Z',
                timeoutMs: 120000,
                expiresAt: '2026-12-17T10:02:00.000Z',
                bindingNonce: 'nonce-1',
            };
            validatePermissionRequest(request);
            validatePermissionBinding(request, fixture.plannedPrompt, fixture.eventRef);
            expectCode(
                () => validatePermissionBinding({...request, generation: 3}, fixture.plannedPrompt, fixture.eventRef),
                'PERMISSION_BINDING_MISMATCH',
            );
            const witness = validateToolWitness({
                schemaVersion: 1,
                operationId: 'operation-1',
                requestId: 'request-1',
                tool: 'Read',
                capability: 'file.read',
                operationDigest: 'sha256:' + 'd'.repeat(64),
                state: 'planned',
            });
            assert.equal(Object.hasOwn(witness, 'acceptanceReceiptRef'), false);
            return {boundWithoutReceipt: true, witnessAccepted: true};
        },
    });
});

after(() => {
    const cleanup = isolationRoot.cleanup();
    const fixtureAfter = sha256File(path.join(REPO_ROOT, FIXTURE));
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 5 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {
            root: isolationRoot.root,
            cleanup,
            before: {fixtureSha256: sourceOf([FIXTURE]).refs[0].sha256},
            after() {
                return {};
            },
        },
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {
        fixtureUnchanged: readFileSync(path.join(REPO_ROOT, FIXTURE)).equals(fixtureBytesBefore),
        fixtureSha256After: fixtureAfter,
    };
    publishEvidence(TASK, report);
});
