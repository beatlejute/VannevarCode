import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {
    EngineRegistry,
    checkAdapterApiCompatibility,
} from '../../runtime/unified/core/registry.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';
import {makeFixtureAdapter} from './helpers/registry-fixture.mjs';

const TASK = 'core_registry_AUTO';
const REGISTRY = 'runtime/unified/core/registry.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const FIXTURE_HELPER = 'test/unified/helpers/registry-fixture.mjs';
const SELF = 'test/unified/core-registry.test.mjs';
const SOURCE_PATHS = [REGISTRY, CONTRACTS, FIXTURE_HELPER, SELF];
const isolation = createIsolatedRoot('core-registry-auto');
const cases = [];
const source = () => sourceOf([REGISTRY, CONTRACTS, FIXTURE_HELPER, SELF]);

test('core_registry_AUTO-01 unknown engine/profile/model never falls back', async () => {
    await recordCase(cases, {
        id: 'core_registry_AUTO-01',
        expected: 'unknown engine/profile/model gives a typed refusal, never another engine',
        method: 'EngineRegistry resolveSelection calls',
        source: source(),
        async run() {
            const registry = new EngineRegistry();
            registry.registerAdapter(makeFixtureAdapter({engineId: 'test/fixture-alpha'}));
            await registry.probe('test/fixture-alpha');
            const selection = {engineId: 'test/fixture-alpha', providerProfileId: 'p1', modelId: 'm1'};
            const ready = registry.resolveSelection({selection, role: 'root', providerProfiles: ['p1'], models: ['m1']});
            assert.equal(ready.launchAdmitted, true);
            const unknownEngine = registry.resolveSelection({
                selection: {...selection, engineId: 'test/unknown'},
                role: 'child',
            });
            assert.equal(unknownEngine.ok, false);
            assert.equal(unknownEngine.code, 'ENGINE_UNKNOWN');
            assert.equal(unknownEngine.selection.engineId, 'test/unknown');
            const unknownProfile = registry.resolveSelection({selection, role: 'root', providerProfiles: ['other']});
            assert.equal(unknownProfile.code, 'PROFILE_UNKNOWN');
            const unknownModel = registry.resolveSelection({selection, role: 'child', models: {[selection.engineId]: ['other']}});
            assert.equal(unknownModel.code, 'MODEL_UNKNOWN');
            return {unknownEngine: unknownEngine.code, unknownProfile: unknownProfile.code, unknownModel: unknownModel.code};
        },
    });
});

test('core_registry_AUTO-02 capability READY requires a successful probe', async () => {
    await recordCase(cases, {
        id: 'core_registry_AUTO-02',
        expected: 'unverified readiness is not READY; negative probe stays unavailable and is cached for 30s',
        method: 'EngineRegistry registration/probe/readiness calls with fake clock',
        source: source(),
        async run() {
            let now = 500_000;
            let calls = 0;
            let answer = {ready: true};
            const registry = new EngineRegistry({now: () => now, negativeCacheTtlMs: 30_000, probeTimeoutMs: 40});
            registry.registerAdapter(
                makeFixtureAdapter({
                    engineId: 'test/fixture-alpha',
                    probe: async () => {
                        calls += 1;
                        return answer;
                    },
                }),
            );
            const selection = {engineId: 'test/fixture-alpha', providerProfileId: 'p', modelId: 'm'};
            assert.equal(registry.getReadiness('test/fixture-alpha').readiness.state, 'unverified');
            assert.equal(registry.resolveSelection({selection}).launchAdmitted, false);
            assert.equal((await registry.probe('test/fixture-alpha')).status, 'ready');
            assert.equal(registry.resolveSelection({selection}).launchAdmitted, true);
            registry.invalidate('test/fixture-alpha');
            answer = {ready: false, code: 'NOT_INSTALLED'};
            const first = await registry.probe('test/fixture-alpha');
            assert.equal(first.status, 'unavailable');
            assert.equal(first.code, 'NOT_INSTALLED');
            const second = await registry.probe('test/fixture-alpha');
            assert.equal(second.cached, true);
            assert.equal(calls, 2);
            now += 30_001;
            answer = {ready: true};
            assert.equal((await registry.probe('test/fixture-alpha')).status, 'ready');
            assert.equal(calls, 3);
            const slow = new EngineRegistry({probeTimeoutMs: 20});
            slow.registerAdapter(makeFixtureAdapter({engineId: 'test/slow', probe: () => new Promise(() => {})}));
            const timeout = await slow.probe('test/slow');
            assert.equal(timeout.code, 'PROBE_TIMEOUT');
            return {initial: 'unverified', calls, timeout: timeout.code};
        },
    });
});

test('core_registry_AUTO-03 arbitrary fixture registers with no engine-name branch in core', async () => {
    await recordCase(cases, {
        id: 'core_registry_AUTO-03',
        expected: 'a new fixture adapter registers and resolves identically for root and child without core branches',
        method: 'EngineRegistry calls with arbitrary engine id and source inspection',
        source: source(),
        async run() {
            const registry = new EngineRegistry();
            const engineId = 'fixture/vendor-z';
            registry.registerAdapter(makeFixtureAdapter({engineId}));
            await registry.probe(engineId);
            const selection = {engineId, providerProfileId: 'profile-z', modelId: 'model-z'};
            const root = registry.resolveSelection({selection, role: 'root'});
            const child = registry.resolveSelection({selection, role: 'child'});
            assert.equal(root.ok, true);
            assert.equal(child.ok, true);
            assert.equal(root.engineId, child.engineId);
            assert.equal(root.launchAdmitted, child.launchAdmitted);
            const text = readFileSync(new URL(`../../${REGISTRY}`, import.meta.url), 'utf8');
            assert.equal(text.includes('anthropic/claude'), false);
            assert.equal(text.includes('earendil/pi'), false);
            return {engineId, rootReady: root.readiness.state, childReady: child.readiness.state};
        },
    });
});

test('core_registry_AUTO-04 API version mismatch is typed unsupported', async () => {
    await recordCase(cases, {
        id: 'core_registry_AUTO-04',
        expected: 'major/minor/unknown API mismatches give typed unsupported/unavailable results',
        method: 'EngineRegistry registration/resolve/probe and compatibility function',
        source: source(),
        async run() {
            const registry = new EngineRegistry();
            const reg = registry.registerAdapter(
                makeFixtureAdapter({engineId: 'test/major-two', adapterApiVersion: {major: 2, minor: 0}}),
            );
            assert.equal(reg.compatibility.ok, false);
            const resolved = registry.resolveSelection({
                selection: {engineId: 'test/major-two', providerProfileId: 'p', modelId: 'm'},
            });
            assert.equal(resolved.ok, false);
            assert.equal(resolved.status, 'unsupported');
            assert.equal(resolved.code, 'ADAPTER_API_MAJOR_MISMATCH');
            assert.equal((await registry.probe('test/major-two')).status, 'unsupported');
            assert.equal(checkAdapterApiCompatibility({major: 1, minor: 3}, {major: 1, minor: 1}).code, 'ADAPTER_API_MINOR_UNSUPPORTED');
            assert.equal(checkAdapterApiCompatibility({major: 1}, {major: 1, minor: 0}).code, 'ADAPTER_API_VERSION_UNKNOWN');
            return {major: resolved.code, probeStatus: (await registry.probe('test/major-two')).status};
        },
    });
});

after(() => {
    const cleanup = isolation.cleanup();
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
