import {readFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
    ARTIFACT_CEILING_BYTES,
    MAX_GUARD_BYTES,
    MAX_TERMINAL_ENVELOPE_BYTES,
    ValidationError,
    isDeliveryKind,
    utf8Bytes,
    validateCanonicalEvent,
    validateEngineSelection,
    validateEventRef,
    validateEventRefForEvent,
    validateNativeContinuationDescriptor,
    validateNativeLoadDescriptor,
    validatePermissionBinding,
    validatePermissionRequest,
    validatePlannedDelivery,
    validatePolicyGrant,
    validateProviderBinding,
    validateTerminalProof,
    validateToolWitness,
} from '../../../runtime/unified/contracts/index.mjs';
import {
    REPO_ROOT,
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'core_schemas';
const IDS = [
    'core_schemas-01',
    'core_schemas-02',
    'core_schemas-03',
    'core_schemas-04',
    'core_schemas-05',
];
const FIXTURE = 'test/unified/fixtures/contracts/goldens.json';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SCHEMAS = [
    'event-ref.schema.json',
    'canonical-event.schema.json',
    'engine-selection.schema.json',
    'policy-grant.schema.json',
    'mapping-record.schema.json',
    'delivery.schema.json',
    'provider-binding.schema.json',
    'terminal-proof.schema.json',
].map((name) => `runtime/unified/contracts/schemas/${name}`);
const SOURCE_PATHS = [CONTRACTS, FIXTURE, ...SCHEMAS, 'test/unified/acceptance/core-schemas.mjs'];

function loadFixture() {
    return JSON.parse(readFileSync(path.join(REPO_ROOT, FIXTURE), 'utf8'));
}

function expectCode(fn, code) {
    let thrown = null;
    try {
        fn();
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown, `expected ${code}`);
    assert.ok(thrown instanceof ValidationError, `expected ValidationError, got ${thrown.name}`);
    assert.equal(thrown.code, code, `expected ${code}, got ${thrown.code}: ${thrown.message}`);
    return thrown.code;
}

function sourceFor(caseId) {
    return {...sourceOf([CONTRACTS, FIXTURE]), caseId};
}

const caseSpecs = [
    {
        id: 'core_schemas-01',
        expected: 'runtime generation and ownerEpoch are distinct from journalGenerationId',
        method: 'schema/fixture validators (positive and negative calls)',
        source: sourceFor('core_schemas-01'),
        run() {
            const fx = loadFixture();
            validateCanonicalEvent(fx.event);
            validateEventRef(fx.eventRef);
            validateEngineSelection(fx.selection, {role: 'root'});
            validateEngineSelection(fx.selection, {role: 'child'});
            const eventWithUuidEpoch = {...fx.event, ownerEpoch: fx.ids.journalGenerationId};
            const epochCode = expectCode(() => validateCanonicalEvent(eventWithUuidEpoch), 'INVALID_INTEGER');
            const wrongFieldEvent = {...fx.event, journalGenerationId: fx.ids.journalGenerationId};
            const eventFieldCode = expectCode(() => validateCanonicalEvent(wrongFieldEvent), 'UNKNOWN_FIELD');
            const refWithEpoch = {...fx.eventRef, ownerEpoch: 3};
            const refFieldCode = expectCode(() => validateEventRef(refWithEpoch), 'UNKNOWN_FIELD');
            return {
                positive: 'event with generation=2, ownerEpoch=3 and UUID journalGenerationId accepted',
                negativeEpochAsUuid: epochCode,
                negativeEventCarryingJournalGenerationId: eventFieldCode,
                negativeRefCarryingOwnerEpoch: refFieldCode,
            };
        },
    },
    {
        id: 'core_schemas-02',
        expected: 'cross-generation refs and wrong event bindings are rejected',
        method: 'schema/fixture validators',
        source: sourceFor('core_schemas-01'),
        run() {
            const fx = loadFixture();
            validateEventRef(fx.eventRef, {
                journalId: fx.ids.journalId,
                journalGenerationId: fx.ids.journalGenerationId,
                seq: 7,
            });
            validateEventRefForEvent(fx.eventRef, fx.event, {logicalSessionId: 'session-1', ownerEpoch: 3});
            const crossGen = expectCode(
                () => validateEventRef(fx.otherGenerationRef, {journalGenerationId: fx.ids.journalGenerationId}),
                'EVENT_REF_BINDING_MISMATCH',
            );
            const wrongSeqEvent = {...fx.event, seq: 8};
            const wrongSeq = expectCode(
                () => validateEventRefForEvent(fx.eventRef, wrongSeqEvent, {}),
                'EVENT_REF_BINDING_MISMATCH',
            );
            const wrongSession = expectCode(
                () => validateEventRefForEvent(fx.eventRef, fx.event, {logicalSessionId: 'session-2'}),
                'EVENT_REF_BINDING_MISMATCH',
            );
            const wrongEpoch = expectCode(
                () => validateEventRefForEvent(fx.eventRef, fx.event, {ownerEpoch: 4}),
                'EVENT_REF_BINDING_MISMATCH',
            );
            const badRefShape = expectCode(
                () => validateEventRef({...fx.eventRef, extra: true}),
                'UNKNOWN_FIELD',
            );
            return {negativeCrossGeneration: crossGen, negativeSeq: wrongSeq, negativeSession: wrongSession, negativeEpoch: wrongEpoch, negativeShape: badRefShape};
        },
    },
    {
        id: 'core_schemas-03',
        expected: 'load descriptor creates no run; prompt and native_continue are the only delivery kinds',
        method: 'schema/fixture validators',
        source: sourceFor('core_schemas-03'),
        run() {
            const fx = loadFixture();
            validateNativeLoadDescriptor(fx.nativeLoadDescriptor);
            validateNativeContinuationDescriptor(fx.nativeContinuationDescriptor);
            validatePlannedDelivery(fx.plannedPrompt);
            assert.equal(isDeliveryKind('prompt'), true);
            assert.equal(isDeliveryKind('native_continue'), true);
            assert.equal(isDeliveryKind('native_load'), false);
            const thirdKind = expectCode(
                () => validatePlannedDelivery({...fx.plannedPrompt, kind: 'native_load'}),
                'INVALID_DELIVERY_KIND',
            );
            const nativeContinue = {
                ...fx.plannedPrompt,
                attemptId: 'attempt-2',
                kind: 'native_continue',
                queueItemRef: null,
                nativeContinuationRef: fx.eventRef,
            };
            delete nativeContinue.nativeLoadRef;
            validatePlannedDelivery(nativeContinue);
            const continueWithQueue = expectCode(
                () => validatePlannedDelivery({...nativeContinue, queueItemRef: fx.eventRef}),
                'INVALID_DELIVERY_KIND',
            );
            const promptWithContinuation = expectCode(
                () => validatePlannedDelivery({...fx.plannedPrompt, nativeContinuationRef: fx.eventRef}),
                'INVALID_FIELD',
            );
            const descriptorHasRunBinding = ['runId', 'attemptId', 'kind'].filter((k) =>
                Object.hasOwn(fx.nativeLoadDescriptor, k),
            );
            assert.deepEqual(descriptorHasRunBinding, []);
            return {thirdKind, continueWithQueue, promptWithContinuation, loadDescriptorRunFields: descriptorHasRunBinding};
        },
    },
    {
        id: 'core_schemas-04',
        expected: 'guard <=16 KiB rejects ref arrays; terminal schema declares encoded bounds',
        method: 'schema/fixture validators and real UTF-8 size checks',
        source: sourceFor('core_schemas-04'),
        run() {
            const fx = loadFixture();
            const validGuard = validateProviderBinding(fx.providerBinding);
            assert.ok(validGuard.bytes <= MAX_GUARD_BYTES);
            const withRefsArray = {...fx.providerBinding, launchRefs: [fx.eventRef]};
            const refsCode = expectCode(() => validateProviderBinding(withRefsArray), 'GUARD_REFS_ARRAY_FORBIDDEN');
            const nestedRefs = {...fx.providerBinding, nested: {refs: [fx.eventRef]}};
            const nestedCode = expectCode(() => validateProviderBinding(nestedRefs), 'GUARD_REFS_ARRAY_FORBIDDEN');
            const unknownKey = {...fx.providerBinding, padding: 'x'};
            const oversizeCode = expectCode(() => validateProviderBinding(unknownKey), 'UNKNOWN_FIELD');
            // Check both the key allowlist and the byte size bound through an
            // allowed-ish large value path: change installBinding length.
            const longBinding = {...fx.providerBinding, installBinding: 'x'.repeat(MAX_GUARD_BYTES + 10)};
            const boundCode = expectCode(() => validateProviderBinding(longBinding), 'GUARD_OVERSIZE');
            const validTerminal = validateTerminalProof(fx.terminalProof);
            assert.ok(validTerminal.bytes <= MAX_TERMINAL_ENVELOPE_BYTES);
            assert.equal(fx.terminalProof.declaredBounds.artifactCapBytes, ARTIFACT_CEILING_BYTES);
            const missingBounds = {...fx.terminalProof};
            delete missingBounds.declaredBounds;
            const missingBoundsCode = expectCode(() => validateTerminalProof(missingBounds), 'MISSING_FIELD');
            const badBound = {...fx.terminalProof, declaredBounds: {...fx.terminalProof.declaredBounds, maxEncodedBytes: MAX_TERMINAL_ENVELOPE_BYTES + 1}};
            const badBoundCode = expectCode(() => validateTerminalProof(badBound), 'PROOF_BOUND_EXCEEDED');
            const oversized = {
                ...fx.terminalProof,
                closure: {note: 'z'.repeat(MAX_TERMINAL_ENVELOPE_BYTES + 10)},
            };
            const oversizedCode = expectCode(() => validateTerminalProof(oversized), 'PROOF_BOUND_EXCEEDED');
            const badArtifact = {
                ...fx.terminalProof,
                evidenceRef: {schemaVersion: 1, artifactId: 'art-1', sha256: 'a'.repeat(64), encodedBytes: ARTIFACT_CEILING_BYTES + 1},
            };
            const badArtifactCode = expectCode(() => validateTerminalProof(badArtifact), 'PROOF_BOUND_EXCEEDED');
            assert.ok(utf8Bytes(fx.terminalProof) <= MAX_TERMINAL_ENVELOPE_BYTES);
            return {
                guardBytes: validGuard.bytes,
                guardRefsArray: refsCode,
                guardNestedRefs: nestedCode,
                guardUnknownField: oversizeCode,
                guardOversize: boundCode,
                terminalBytes: validTerminal.bytes,
                missingBounds: missingBoundsCode,
                declaredBoundTooLarge: badBoundCode,
                envelopeOversize: oversizedCode,
                artifactOversize: badArtifactCode,
            };
        },
    },
    {
        id: 'core_schemas-05',
        expected: 'prompt and first permission binding do not require an existing acceptance receipt',
        method: 'schema/fixture validators on PermissionRequest and permission binding',
        source: sourceFor('core_schemas-05'),
        run() {
            const fx = loadFixture();
            const policyRef = {id: 'policy-1', revision: 1, digest: 'sha256:policy'};
            const grant = {
                schemaVersion: 1,
                grantId: 'grant-1',
                issuerRef: 'user',
                policyRef,
                scope: {
                    schemaVersion: 1,
                    scopeId: 'scope-1',
                    policyRefs: [policyRef],
                    entries: [
                        {
                            capability: 'file.read',
                            constraints: {
                                kind: 'filesystem',
                                rootUris: ['file:///tmp'],
                                actions: ['read'],
                                linkPolicy: 'reject',
                            },
                        },
                    ],
                },
                appliesTo: {workspaceScopeId: 'scope-1', logicalSessionId: 'session-1'},
                duration: 'session',
                createdAt: '2026-12-17T10:00:00.000Z',
                delegable: false,
            };
            validatePolicyGrant(grant);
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
                deliveryAttemptRef: fx.eventRef,
                nativeSessionRef: null,
                correlationInstanceId: 'correlation-instance-1',
                tool: 'Read',
                capability: 'file.read',
                inputDigest: 'sha256:' + 'b'.repeat(64),
                scopeRef: 'scope-1',
                policyRefs: [policyRef],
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
            assert.equal(Object.hasOwn(request, 'acceptanceReceiptRef'), false);
            validatePermissionBinding(request, fx.plannedPrompt, fx.eventRef, {engineId: 'test/alpha'});
            const badRuntime = {...request, runtimeId: 'runtime-other'};
            const mismatchCode = expectCode(
                () => validatePermissionBinding(badRuntime, fx.plannedPrompt, fx.eventRef),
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
            assert.equal(witness.acceptanceReceiptRef, undefined);
            return {
                positive: 'planned prompt + first permission request bound without acceptance receipt',
                mismatchCode,
                witnessState: witness.state,
                witnessHasReceipt: Object.hasOwn(witness, 'acceptanceReceiptRef'),
            };
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({
            task: TASK,
            ids: IDS,
            sources: SOURCE_PATHS,
        });
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`core-schemas --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    const isolation = createIsolatedRoot('core-schemas');
    // Snapshot read-only fixtures before the run; publication happens after cleanup.
    const fixtureBefore = loadFixture();
    const fixtureAbs = path.join(REPO_ROOT, FIXTURE);
    const beforeBytes = readFileSync(fixtureAbs);
    try {
        await runAcceptance({
            task: TASK,
            caseSpecs,
            identity: identitySources(SOURCE_PATHS),
            isolationFactory() {
                return {
                    root: isolation.root,
                    before: {
                        fixtureSha256: sourceOf([FIXTURE]).refs[0].sha256,
                        fixtureKeys: Object.keys(fixtureBefore).length,
                    },
                    cleanup() {
                        return isolation.cleanup();
                    },
                    after() {
                        const afterBytes = readFileSync(fixtureAbs);
                        return {fixtureUnchanged: beforeBytes.equals(afterBytes)};
                    },
                };
            },
        });
    } finally {
        // runAcceptance performs bounded cleanup; this guards early throws.
        try {
            isolation.cleanup();
        } catch {
            // bounded cleanup is reported by the probe
        }
    }
}
