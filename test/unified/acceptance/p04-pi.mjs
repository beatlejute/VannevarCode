import assert from 'node:assert/strict';
import {
    PiRpcBuffer,
    classifyPiHttpStatus,
    correlateRpcFrames,
    createPiServiceIdentity,
    evaluatePiAcceptance,
    handleStdinFailure,
    preservePiError,
    resolvePiWireModel,
} from '../../../runtime/unified/adapters/pi-service.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'P04_PI';
const IDS = ['P04_PI-01', 'P04_PI-02', 'P04_PI-03', 'P04_PI-04'];
const SERVICE = 'runtime/unified/adapters/pi-service.mjs';
const ADAPTER = 'runtime/unified/adapters/pi.mjs';
const SELF = 'test/unified/acceptance/p04-pi.mjs';
const SOURCE_PATHS = [SERVICE, ADAPTER, SELF];
const isolation = createIsolatedRoot('p04-pi');
const caseSpecs = [
    {
        id: 'P04_PI-01',
        expected: 'RPC responses/events correlate; partial JSON/backpressure/stdin errors are not lost',
        method: 'PiRpcBuffer chunk splitting, correlateRpcFrames and handleStdinFailure probes',
        source: {id: 'P04_PI-01', ...sourceOf([SERVICE, ADAPTER])},
        run() {
            const decoder = new PiRpcBuffer();
            const r1 = decoder.feed('{"id":1,"type":"response","ok":');
            assert.equal(r1.frames.length, 0);
            assert.ok(r1.partialBuffered > 0);
            const r2 = decoder.feed('true}\n{"type":"event","event":"delta","text":"PO"}\n{"type":"event","event":"delta","text":"NG"}\n');
            assert.equal(r1.partialBuffered > 0, true);
            assert.equal(r2.frames.length, 3);
            assert.equal(r2.partialBuffered, 0);
            const correlation = correlateRpcFrames({frames: r2.frames, pendingRequests: [{id: 1, command: 'prompt'}]});
            assert.equal(correlation.unmatched.length, 0);
            assert.equal(correlation.correlated[0].id, 1);
            assert.equal(correlation.correlated.filter((c) => c.eventOnly).length, 2);
            const bad = decoder.feed('not-json\n{"id":2,"type":"response","ok":false}\n');
            assert.equal(bad.errors[0].code, 'PARTIAL_JSON_INVALID');
            assert.equal(bad.frames.length, 1);
            const stdin = handleStdinFailure({attemptId: 'a1', error: {code: 'EPIPE'}});
            assert.equal(stdin.fatal, true);
            assert.equal(stdin.code, 'EPIPE');
            assert.equal(stdin.preserved, true);
            return {partialBuffered: r1.partialBuffered, decodedFrames: r2.frames.length, correlated: correlation.correlated.length, eventOnly: correlation.correlated.filter((c) => c.eventOnly).length, invalidLineTyped: bad.errors[0].code, stdinError: stdin.code};
        },
    },
    {
        id: 'P04_PI-02',
        expected: 'specific provider/native error is not overwritten by trailing generic event; unknown HTTP status stays UNKNOWN',
        method: 'preservePiError and classifyPiHttpStatus calls',
        source: {id: 'P04_PI-02', ...sourceOf([SERVICE, ADAPTER])},
        run() {
            const preserved = preservePiError({
                frames: [
                    {type: 'event', error: {code: 'MODEL_NOT_FOUND', message: 'model missing', status: 404}},
                    {type: 'event', error: {code: 'GENERIC_EVENT', message: 'stream ended'}},
                ],
            });
            assert.equal(preserved.preservedError.code, 'MODEL_NOT_FOUND');
            assert.equal(preserved.preservedError.status, 404);
            assert.equal(preserved.preservedError.statusKnown, true);
            assert.equal(preserved.trailingGeneric.code, 'GENERIC_EVENT');
            assert.equal(preserved.overwrittenByGeneric, false);
            const unknown = preservePiError({frames: [{type: 'event', error: {code: 'PROVIDER_HTTP', status: 599, message: 'weird'}}, {type: 'event', error: {code: 'GENERIC_EVENT'}}]});
            assert.equal(unknown.preservedError.status, 599);
            assert.equal(unknown.preservedError.statusKnown, false);
            assert.equal(unknown.unknownHttpStatus, 'UNKNOWN');
            assert.equal(unknown.unknownStatusPreserved, true);
            const classified = classifyPiHttpStatus(599);
            assert.equal(classified.code, 'UNKNOWN_HTTP_STATUS');
            assert.equal(classified.normalized, 'UNKNOWN');
            return {specific: preserved.preservedError.code, trailingGeneric: preserved.trailingGeneric.code, genericOverwrote: false, unknownStatus: unknown.unknownHttpStatus, unknownClassified: classified.normalized};
        },
    },
    {
        id: 'P04_PI-03',
        expected: 'native acceptance requires flushed matching attempt; heartbeat/stale/unflushed frames do not deliver',
        method: 'evaluatePiAcceptance frame matrix',
        source: {id: 'P04_PI-03', ...sourceOf([SERVICE, ADAPTER])},
        run() {
            const attempt = {attemptId: 'a1', runtimeId: 'r1', generation: 1};
            const rejected = evaluatePiAcceptance({
                attempt,
                frames: [
                    {type: 'heartbeat'},
                    {type: 'message_end', attemptId: 'other', runtimeId: 'r1', flushed: true},
                    {type: 'message_end', attemptId: 'a1', runtimeId: 'r1', flushed: false},
                    {type: 'run_finished', attemptId: 'a1', runtimeId: 'r1', flushed: false},
                ],
            });
            assert.equal(rejected.accepted, false);
            assert.equal(rejected.delivered, false);
            assert.equal(rejected.heartbeatIgnored, 1);
            assert.equal(rejected.staleIgnored, 1);
            assert.equal(rejected.unflushedIgnored, 2);
            const accepted = evaluatePiAcceptance({
                attempt,
                frames: [
                    {type: 'heartbeat'},
                    {type: 'message_end', attemptId: 'a1', runtimeId: 'r1', generation: 1, flushed: true, text: 'PONG'},
                ],
            });
            assert.equal(accepted.accepted, true);
            assert.equal(accepted.delivered, true);
            assert.equal(accepted.heartbeatIgnored, 1);
            return {rejected: rejected.reason, deliveredOnUnflushed: false, accepted: accepted.accepted, predicate: accepted.predicateId};
        },
    },
    {
        id: 'P04_PI-04',
        expected: 'only verified mapping changes wire model; unknown model is not normalized heuristically',
        method: 'resolvePiWireModel calls with verified/unverified/absent mappings',
        source: {id: 'P04_PI-04', ...sourceOf([SERVICE, ADAPTER])},
        run() {
            const mappings = [
                {from: 'GLM-5.3-Flash[1m]', to: 'GLM-5.3-Flash', verified: true, provenance: 'declared_endpoint'},
                {from: 'Unverified[1m]', to: 'Unverified', verified: false},
            ];
            const mapped = resolvePiWireModel({modelId: 'GLM-5.3-Flash[1m]', declaredMappings: mappings});
            assert.equal(mapped.wireModelId, 'GLM-5.3-Flash');
            assert.equal(mapped.mappingApplied, true);
            assert.equal(mapped.suffixStrippedGlobally, false);
            const unknown = resolvePiWireModel({modelId: 'Unknown-Model[1m]', declaredMappings: mappings});
            assert.equal(unknown.wireModelId, 'Unknown-Model[1m]');
            assert.equal(unknown.mappingApplied, false);
            assert.equal(unknown.heuristicNormalization, false);
            assert.equal(unknown.suffixStrippedGlobally, false);
            const unverified = resolvePiWireModel({modelId: 'Unverified[1m]', declaredMappings: mappings});
            assert.equal(unverified.wireModelId, 'Unverified[1m]');
            const identity = createPiServiceIdentity({runtimeId: 'r1', engineVersion: '1.5.0', configDigest: 'c1'});
            assert.equal(identity.engineId, 'earendil/pi');
            assert.equal(typeof identity.digest, 'string');
            return {mapped: mapped.wireModelId, mappingApplied: true, unknownModel: unknown.wireModelId, heuristicNormalization: false, unverifiedUnchanged: unverified.wireModelId, identityEngine: identity.engineId};
        },
    },
];
if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`p04-pi --verify failed: ${error.message}`);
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
                before: {platform: process.platform, arch: process.arch},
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
