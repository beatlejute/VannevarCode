import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {
    PiRpcBuffer,
    classifyPiHttpStatus,
    correlateRpcFrames,
    evaluatePiAcceptance,
    handleStdinFailure,
    preservePiError,
    resolvePiWireModel,
} from '../../runtime/unified/adapters/pi-service.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'P04_PI_AUTO';
const SERVICE = 'runtime/unified/adapters/pi-service.mjs';
const ADAPTER = 'runtime/unified/adapters/pi.mjs';
const SELF = 'test/unified/p04-pi.test.mjs';
const SOURCE_PATHS = [SERVICE, ADAPTER, SELF];
const source = () => sourceOf([SERVICE, ADAPTER, SELF]);
const isolation = createIsolatedRoot('p04-pi-auto');
const cases = [];

test('P04_PI_AUTO-01 RPC framing/correlation preserves partial JSON and stdin errors', async () => {
    await recordCase(cases, {
        id: 'P04_PI_AUTO-01',
        expected: 'split chunks reassemble frames; responses correlate by id; stdin failure typed and preserved',
        method: 'PiRpcBuffer/correlateRpcFrames/handleStdinFailure calls',
        source: source(),
        run() {
            const d = new PiRpcBuffer();
            const a = d.feed('{"id":1,"type":"response","ok":');
            assert.equal(a.frames.length, 0);
            assert.ok(a.partialBuffered > 0);
            const b = d.feed('true}\n{"type":"event","text":"A"}\n{"type":"event","text":"B"}\n');
            assert.equal(b.frames.length, 3);
            const corr = correlateRpcFrames({frames: b.frames, pendingRequests: [{id: 1}]});
            assert.equal(corr.correlated[0].id, 1);
            assert.equal(corr.unmatched.length, 0);
            const missing = d.feed('{bad}\n');
            assert.equal(missing.errors[0].code, 'PARTIAL_JSON_INVALID');
            const stdin = handleStdinFailure({attemptId: 'a', error: {code: 'EPIPE'}});
            assert.equal(stdin.fatal, true);
            assert.equal(stdin.code, 'EPIPE');
            return {partialBuffered: a.partialBuffered, frames: b.frames.length, correlated: 1, invalidErrorTyped: true, stdin: stdin.code};
        },
    });
});

test('P04_PI_AUTO-02 specific error survives trailing generic event; unknown HTTP status stays UNKNOWN', async () => {
    await recordCase(cases, {
        id: 'P04_PI_AUTO-02',
        expected: 'specific provider error preserved; generic trailing error not overwrite; 599 stays UNKNOWN',
        method: 'preservePiError/classifyPiHttpStatus calls',
        source: source(),
        run() {
            const preserved = preservePiError({frames: [{type: 'event', error: {code: 'MODEL_MISSING', status: 404}}, {type: 'event', error: {code: 'GENERIC_EVENT'}}]});
            assert.equal(preserved.preservedError.code, 'MODEL_MISSING');
            assert.equal(preserved.trailingGeneric.code, 'GENERIC_EVENT');
            assert.equal(preserved.overwrittenByGeneric, false);
            const unknown = preservePiError({frames: [{type: 'event', error: {code: 'PROVIDER_HTTP', status: 599}}]});
            assert.equal(unknown.unknownHttpStatus, 'UNKNOWN');
            assert.equal(classifyPiHttpStatus(599).normalized, 'UNKNOWN');
            return {specific: preserved.preservedError.code, overwritten: false, unknownStatus: unknown.unknownHttpStatus};
        },
    });
});

test('P04_PI_AUTO-03 heartbeat/stale/unflushed frames do not deliver; flushed matching frame does', async () => {
    await recordCase(cases, {
        id: 'P04_PI_AUTO-03',
        expected: 'only flushed matching attempt frame accepted; heartbeat/stale/unflushed counted and rejected',
        method: 'evaluatePiAcceptance frame calls',
        source: source(),
        run() {
            const attempt = {attemptId: 'a1', runtimeId: 'r1', generation: 1};
            const bad = evaluatePiAcceptance({attempt, frames: [{type: 'heartbeat'}, {type: 'message_end', attemptId: 'other', runtimeId: 'r1', flushed: true}, {type: 'message_end', attemptId: 'a1', runtimeId: 'r1', flushed: false}]});
            assert.equal(bad.accepted, false);
            assert.equal(bad.heartbeatIgnored, 1);
            assert.equal(bad.staleIgnored, 1);
            assert.equal(bad.unflushedIgnored, 1);
            const good = evaluatePiAcceptance({attempt, frames: [{type: 'heartbeat'}, {type: 'message_end', attemptId: 'a1', runtimeId: 'r1', generation: 1, flushed: true}]});
            assert.equal(good.accepted, true);
            assert.equal(good.delivered, true);
            return {rejected: bad.reason, heartbeatIgnored: 1, staleIgnored: 1, unflushedIgnored: 1, accepted: good.accepted};
        },
    });
});

test('P04_PI_AUTO-04 verified mapping only changes wire model; unknown model kept heuristically untouched', async () => {
    await recordCase(cases, {
        id: 'P04_PI_AUTO-04',
        expected: 'verified mapping applied; unknown/unverified model ids unchanged; no global suffix strip',
        method: 'resolvePiWireModel calls',
        source: source(),
        run() {
            const mappings = [{from: 'GLM-5.3-Flash[1m]', to: 'GLM-5.3-Flash', verified: true}, {from: 'Unverified[1m]', to: 'Unverified', verified: false}];
            const mapped = resolvePiWireModel({modelId: 'GLM-5.3-Flash[1m]', declaredMappings: mappings});
            const unknown = resolvePiWireModel({modelId: 'Other[1m]', declaredMappings: mappings});
            const unverified = resolvePiWireModel({modelId: 'Unverified[1m]', declaredMappings: mappings});
            assert.equal(mapped.wireModelId, 'GLM-5.3-Flash');
            assert.equal(mapped.mappingApplied, true);
            assert.equal(unknown.wireModelId, 'Other[1m]');
            assert.equal(unknown.heuristicNormalization, false);
            assert.equal(unverified.wireModelId, 'Unverified[1m]');
            assert.equal(mapped.suffixStrippedGlobally, false);
            return {mapped: mapped.wireModelId, unknown: unknown.wireModelId, unverified: unverified.wireModelId, heuristic: false};
        },
    });
});

after(() => {
    let cleanup = true;
    try {
        cleanup = isolation.cleanup();
    } catch {
        cleanup = false;
    }
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
