import {readFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
    EngineRegistry,
    RegistryError,
    checkAdapterApiCompatibility,
} from '../../../runtime/unified/core/registry.mjs';
import {
    REPO_ROOT,
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';
import {makeFixtureAdapter} from '../helpers/registry-fixture.mjs';

const TASK = 'core_registry';
const IDS = [
    'core_registry-01',
    'core_registry-02',
    'core_registry-03',
    'core_registry-04',
];
const REGISTRY = 'runtime/unified/core/registry.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const FIXTURE_HELPER = 'test/unified/helpers/registry-fixture.mjs';
const SELF = 'test/unified/acceptance/core-registry.mjs';
const SOURCE_PATHS = [REGISTRY, CONTRACTS, FIXTURE_HELPER, SELF];

const sourceFor = (caseId) => ({...sourceOf([REGISTRY, CONTRACTS, FIXTURE_HELPER]), caseId});

const caseSpecs = [
    {
        id: 'core_registry-01',
        expected: 'unknown engine/profile/model returns typed refusal without fallback',
        method: 'Registry public API calls with a ready fixture adapter',
        source: sourceFor('core_registry-01'),
        async run() {
            const registry = new EngineRegistry();
            registry.registerAdapter(makeFixtureAdapter({engineId: 'test/fixture-alpha'}));
            await registry.probe('test/fixture-alpha');
            const selection = {engineId: 'test/fixture-alpha', providerProfileId: 'p1', modelId: 'm1'};
            const root = registry.resolveSelection({selection, role: 'root', providerProfiles: ['p1'], models: ['m1']});
            const child = registry.resolveSelection({selection, role: 'child', providerProfiles: ['p1'], models: ['m1']});
            assert.equal(root.ok, true);
            assert.equal(root.launchAdmitted, true);
            assert.deepEqual(child.selection, root.selection);
            assert.equal(child.launchAdmitted, true);
            const unknownEngine = registry.resolveSelection({
                selection: {...selection, engineId: 'test/not-registered'},
                role: 'root',
            });
            assert.equal(unknownEngine.ok, false);
            assert.equal(unknownEngine.status, 'unavailable');
            assert.equal(unknownEngine.code, 'ENGINE_UNKNOWN');
            assert.equal(unknownEngine.launchAdmitted, false);
            assert.equal(unknownEngine.selection.engineId, 'test/not-registered');
            const unknownProfile = registry.resolveSelection({
                selection,
                role: 'child',
                providerProfiles: ['p-other'],
            });
            assert.equal(unknownProfile.ok, false);
            assert.equal(unknownProfile.code, 'PROFILE_UNKNOWN');
            const unknownModel = registry.resolveSelection({
                selection,
                role: 'root',
                providerProfiles: ['p1'],
                models: ['m-other'],
            });
            assert.equal(unknownModel.ok, false);
            assert.equal(unknownModel.code, 'MODEL_UNKNOWN');
            return {
                readySelection: root.ok,
                unknownEngine: unknownEngine.code,
                unknownProfile: unknownProfile.code,
                unknownModel: unknownModel.code,
                childSameAsRoot: child.selection.engineId === root.selection.engineId,
            };
        },
    },
    {
        id: 'core_registry-02',
        expected: 'READY appears only after an explicit successful probe, never from absence of a check',
        method: 'Registry public API calls with real probe outcomes, negative cache and timeout',
        source: sourceFor('core_registry-02'),
        async run() {
            let now = 1_000_000;
            let probes = 0;
            let probeResult = {ready: true};
            const registry = new EngineRegistry({now: () => now, negativeCacheTtlMs: 30_000, probeTimeoutMs: 40});
            registry.registerAdapter(
                makeFixtureAdapter({
                    engineId: 'test/fixture-alpha',
                    probe: async () => {
                        probes += 1;
                        return probeResult;
                    },
                }),
            );
            const selection = {engineId: 'test/fixture-alpha', providerProfileId: 'p1', modelId: 'm1'};
            const before = registry.resolveSelection({selection, role: 'root'});
            assert.equal(before.ok, true);
            assert.equal(before.readiness.state, 'unverified');
            assert.equal(before.launchAdmitted, false);
            const readinessBefore = registry.getReadiness('test/fixture-alpha', {role: 'child'});
            assert.equal(readinessBefore.readiness.state, 'unverified');
            const ready = await registry.probe('test/fixture-alpha', {runtimeIdentity: 'fixture-eh'});
            assert.equal(ready.status, 'ready');
            assert.equal(probes, 1);
            const after = registry.resolveSelection({selection, role: 'root'});
            assert.equal(after.launchAdmitted, true);
            assert.equal(after.readiness.state, 'ready');
            await registry.probe('test/fixture-alpha', {runtimeIdentity: 'fixture-eh'});
            assert.equal(probes, 1, 'positive cache should avoid a second probe');
            registry.invalidate('test/fixture-alpha');
            probeResult = {ready: false, code: 'BINARY_MISSING'};
            const unavailable = await registry.probe('test/fixture-alpha', {runtimeIdentity: 'fixture-eh'});
            assert.equal(unavailable.status, 'unavailable');
            assert.equal(unavailable.code, 'BINARY_MISSING');
            assert.equal(probes, 2);
            const negativeCached = await registry.probe('test/fixture-alpha', {runtimeIdentity: 'fixture-eh'});
            assert.equal(negativeCached.cached, true);
            assert.equal(probes, 2);
            now += 30_001;
            probeResult = {ready: true};
            const retried = await registry.probe('test/fixture-alpha', {runtimeIdentity: 'fixture-eh'});
            assert.equal(retried.status, 'ready');
            assert.equal(probes, 3);
            const slow = new EngineRegistry({probeTimeoutMs: 25});
            slow.registerAdapter(
                makeFixtureAdapter({
                    engineId: 'test/fixture-slow',
                    probe: () => new Promise(() => {}),
                }),
            );
            const timedOut = await slow.probe('test/fixture-slow');
            assert.equal(timedOut.status, 'unavailable');
            assert.equal(timedOut.code, 'PROBE_TIMEOUT');
            return {
                beforeProbe: before.readiness.state,
                afterProbe: after.readiness.state,
                negativeCacheTtlMs: 30_000,
                timeoutCode: timedOut.code,
            };
        },
    },
    {
        id: 'core_registry-03',
        expected: 'an arbitrary fixture adapter registers and resolves through the same root/child interface with no engine-name core branch',
        method: 'Registry registration/resolution with arbitrary engine IDs and source inspection',
        source: sourceFor('core_registry-03'),
        async run() {
            const registry = new EngineRegistry();
            for (const engineId of ['vendor-x/new-engine', 'test/fixture-third']) {
                const registration = registry.registerAdapter(makeFixtureAdapter({engineId}));
                assert.equal(registration.ok, true);
            }
            await registry.probe('vendor-x/new-engine');
            await registry.probe('test/fixture-third');
            const selection = {engineId: 'vendor-x/new-engine', providerProfileId: 'p', modelId: 'm'};
            const root = registry.resolveSelection({selection, role: 'root'});
            const child = registry.resolveSelection({selection, role: 'child'});
            assert.equal(root.ok, true);
            assert.equal(child.ok, true);
            assert.equal(root.engineId, 'vendor-x/new-engine');
            assert.equal(child.engineId, 'vendor-x/new-engine');
            const listRoot = registry.listSelections({role: 'root'});
            const listChild = registry.listSelections({role: 'child'});
            assert.equal(listRoot.selections.length, 2);
            assert.equal(listChild.selections.length, 2);
            const coreText = readFileSync(path.join(REPO_ROOT, REGISTRY), 'utf8');
            const engineNamesInCore = ['anthropic/claude', 'earendil/pi'].filter((name) => coreText.includes(name));
            assert.deepEqual(engineNamesInCore, []);
            return {registeredEngineIds: registry.engineIds(), coreEngineNameBranches: engineNamesInCore.length};
        },
    },
    {
        id: 'core_registry-04',
        expected: 'adapter API version mismatch yields typed unavailable/unsupported',
        method: 'Registry registration, resolve and direct compatibility calls',
        source: sourceFor('core_registry-04'),
        async run() {
            const registry = new EngineRegistry();
            const registration = registry.registerAdapter(
                makeFixtureAdapter({
                    engineId: 'test/fixture-major-two',
                    adapterApiVersion: {major: 2, minor: 0},
                }),
            );
            assert.equal(registration.ok, true);
            assert.equal(registration.compatibility.ok, false);
            assert.equal(registration.compatibility.code, 'ADAPTER_API_MAJOR_MISMATCH');
            const resolved = registry.resolveSelection({
                selection: {engineId: 'test/fixture-major-two', providerProfileId: 'p', modelId: 'm'},
                role: 'child',
            });
            assert.equal(resolved.ok, false);
            assert.equal(resolved.status, 'unsupported');
            assert.equal(resolved.code, 'ADAPTER_API_MAJOR_MISMATCH');
            assert.equal(resolved.launchAdmitted, false);
            const probed = await registry.probe('test/fixture-major-two');
            assert.equal(probed.ok, false);
            assert.equal(probed.status, 'unsupported');
            const readiness = registry.getReadiness('test/fixture-major-two');
            assert.equal(readiness.ok, false);
            assert.equal(readiness.status, 'unsupported');
            const minor = checkAdapterApiCompatibility({major: 1, minor: 5}, {major: 1, minor: 0});
            assert.equal(minor.ok, false);
            assert.equal(minor.code, 'ADAPTER_API_MINOR_UNSUPPORTED');
            const unknown = checkAdapterApiCompatibility(undefined, {major: 1, minor: 0});
            assert.equal(unknown.ok, false);
            assert.equal(unknown.code, 'ADAPTER_API_VERSION_UNKNOWN');
            let missingMethod = null;
            try {
                const bad = makeFixtureAdapter({engineId: 'test/bad'});
                delete bad.prompt;
                registry.registerAdapter(bad);
            } catch (error) {
                missingMethod = error;
            }
            assert.ok(missingMethod instanceof RegistryError);
            assert.equal(missingMethod.code, 'INVALID_ADAPTER');
            let duplicate = null;
            try {
                registry.registerAdapter(makeFixtureAdapter({engineId: 'test/fixture-major-two'}));
            } catch (error) {
                duplicate = error;
            }
            assert.ok(duplicate instanceof RegistryError);
            assert.equal(duplicate.code, 'DUPLICATE_ENGINE');
            return {
                majorMismatch: resolved.code,
                minorMismatch: minor.code,
                unknownVersion: unknown.code,
                invalidAdapter: missingMethod.code,
                duplicate: duplicate.code,
            };
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`core-registry --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    const root = createIsolatedRoot('core-registry');
    await runAcceptance({
        task: TASK,
        caseSpecs,
        identity: identitySources(SOURCE_PATHS),
        isolationFactory() {
            return {
                root: root.root,
                before: {},
                cleanup() {
                    return root.cleanup();
                },
                after() {
                    return {};
                },
            };
        },
    });
}
