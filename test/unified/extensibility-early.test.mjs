import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {EngineRegistry} from '../../runtime/unified/core/registry.mjs';
import {PRODUCTION_ENGINE_IDS, registerProductionAdapters, registerTestBuildAdapters} from '../../runtime/unified/adapters/registrations.mjs';
import {createThirdEngineAdapter, ENGINE_ID, PROFILE_ID, MODEL_ID} from './fixtures/third-engine/index.mjs';
import {buildReport, createIsolatedRoot, identitySources, publishEvidence, recordCase, sourceOf} from './helpers/evidence.mjs';

const TASK = 'EXT_EARLY';
const MODULE = 'test/unified/fixtures/third-engine/index.mjs';
const REGISTRATION = 'runtime/unified/adapters/registrations.mjs';
const SELF = 'test/unified/extensibility-early.test.mjs';
const SOURCE_PATHS = [MODULE, REGISTRATION, SELF];
const source = () => sourceOf([MODULE, REGISTRATION, SELF]);
const isolation = createIsolatedRoot('ext-early');
const cases = [];

test('EXT_EARLY-01 selection carries third fixture engine/profile/model', async () => {
    await recordCase(cases, {
        id: 'EXT_EARLY-01',
        expected: 'selection contains engine/profile/model of the third fixture',
        method: 'EngineRegistry.resolveSelection with test-build fixture registration',
        source: source(),
        async run() {
            const registry = new EngineRegistry();
            const fixture = createThirdEngineAdapter();
            const registered = registerTestBuildAdapters(registry, [fixture]);
            assert.deepEqual(registered, [ENGINE_ID]);
            const selection = fixture.selection();
            assert.equal(selection.engineId, ENGINE_ID);
            assert.equal(selection.providerProfileId, PROFILE_ID);
            assert.equal(selection.modelId, MODEL_ID);
            const resolved = registry.resolveSelection({selection, providerProfiles: {[ENGINE_ID]: [PROFILE_ID]}, models: {[ENGINE_ID]: [MODEL_ID]}});
            assert.equal(resolved.ok, true);
            assert.equal(resolved.selection.engineId, ENGINE_ID);
            assert.equal(resolved.selection.providerProfileId, PROFILE_ID);
            assert.equal(resolved.selection.modelId, MODEL_ID);
            const probed = await registry.probe(ENGINE_ID, {runtimeIdentity: 'ext-early', timeoutMs: 1000});
            assert.equal(probed.status, 'ready');
            return {selection: resolved.selection, registered, status: probed.status};
        },
    });
});

test('EXT_EARLY-02 fixture stream becomes common event envelope', async () => {
    await recordCase(cases, {
        id: 'EXT_EARLY-02',
        expected: 'fixture stream is converted into the shared canonical event envelope',
        method: 'fixture.createEnvelope with canonical event log',
        source: source(),
        async run() {
            const fixture = createThirdEngineAdapter({logicalSessionId: 'sess-1'});
            const selection = fixture.selection();
            const envelope = fixture.createEnvelope({selection, streamEvents: [{kind: 'text', text: 'hello'}, {kind: 'done', outcome: 'succeeded'}, {kind: 'vendor-custom', value: 7}]});
            assert.equal(envelope.schemaVersion, 1);
            assert.deepEqual(envelope.selection, selection);
            assert.deepEqual(envelope.events.map((e) => e.type), ['text_delta', 'run_finished', 'vendor_event']);
            assert.ok(envelope.events.every((e) => e.engineId === ENGINE_ID && e.seq > 0 && e.payload));
            assert.equal(envelope.events[0].payload.text, 'hello');
            return {selection: envelope.selection, eventTypes: envelope.events.map((e) => e.type), sequences: envelope.events.map((e) => e.seq)};
        },
    });
});

test('EXT_EARLY-03 capability error does not expand scope', async () => {
    await recordCase(cases, {
        id: 'EXT_EARLY-03',
        expected: 'unsupported capability returns typed refusal without granting extra scope',
        method: 'fixture.resolveCapabilities requested unsupported capability',
        source: source(),
        async run() {
            const fixture = createThirdEngineAdapter();
            const refused = fixture.resolveCapabilities({requested: ['stream', 'native_fork']});
            assert.equal(refused.ok, false);
            assert.equal(refused.code, 'CAPABILITY_UNSUPPORTED');
            assert.deepEqual(refused.unsupported, ['native_fork']);
            assert.equal(refused.expandedCapabilities.length, 0);
            assert.equal(refused.scopeExpanded, false);
            assert.ok(!refused.granted.includes('native_fork'));
            return {code: refused.code, granted: refused.granted, unsupported: refused.unsupported, scopeExpanded: false};
        },
    });
});

test('EXT_EARLY-04 unknown protocol version returns typed refusal', async () => {
    await recordCase(cases, {
        id: 'EXT_EARLY-04',
        expected: 'unknown protocol version yields a typed refusal without admitting launch',
        method: 'fixture.prepareLaunch unsupported protocol version probe',
        source: source(),
        async run() {
            const fixture = createThirdEngineAdapter();
            const selection = fixture.selection();
            const refused = fixture.prepareLaunch({selection, protocolVersion: 99});
            assert.equal(refused.ok, false);
            assert.equal(refused.code, 'UNSUPPORTED_PROTOCOL_VERSION');
            assert.equal(refused.typed, true);
            assert.equal(refused.launchAdmitted, false);
            assert.deepEqual(refused.supported, [1]);
            assert.equal(refused.scopeExpanded, false);
            return {code: refused.code, typed: true, launchAdmitted: false, supported: refused.supported};
        },
    });
});

test('EXT_EARLY-05 fixture is registered only by test-build entry and excluded from production', async () => {
    await recordCase(cases, {
        id: 'EXT_EARLY-05',
        expected: 'fixture is test-build-only and production registry/build configuration excludes it',
        method: 'registration inventory and production/test registry separation probe',
        source: source(),
        async run() {
            const fixture = createThirdEngineAdapter();
            assert.equal(fixture.manifest.testOnly, true);
            assert.equal(fixture.manifest.registration, 'test-build-only');
            assert.ok(!PRODUCTION_ENGINE_IDS.includes(ENGINE_ID));
            const productionRegistry = new EngineRegistry();
            const productionRegistered = registerProductionAdapters(productionRegistry, [fixture]);
            assert.deepEqual(productionRegistered, []);
            assert.equal(productionRegistry.hasEngine(ENGINE_ID), false);
            const testRegistry = new EngineRegistry();
            const testRegistered = registerTestBuildAdapters(testRegistry, [fixture]);
            assert.deepEqual(testRegistered, [ENGINE_ID]);
            assert.equal(testRegistry.hasEngine(ENGINE_ID), true);
            return {productionIds: [...PRODUCTION_ENGINE_IDS], productionRegistered, testRegistered};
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
        conclusion: cases.length === 5 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
