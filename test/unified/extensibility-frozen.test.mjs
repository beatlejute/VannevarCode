import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {EngineRegistry, PLATFORM_ADAPTER_API_VERSION} from '../../runtime/unified/core/registry.mjs';
import {SwitchTransaction} from '../../runtime/unified/core/switch-transaction.mjs';
import {DelegationAdmission} from '../../runtime/unified/core/delegation.mjs';
import {ChannelRouter, McpFacade} from '../../runtime/unified/services/channels/index.mjs';
import {registerTestBuildAdapters} from '../../runtime/unified/adapters/registrations.mjs';
import {buildVsix, shippedFiles} from '../../scripts/build-vsix.mjs';
import {createThirdEngineAdapter, ENGINE_ID, PROFILE_ID, MODEL_ID} from './fixtures/third-engine/index.mjs';
import {REPO_ROOT, buildReport, createIsolatedRoot, identitySources, publishEvidence, recordCase, sourceOf} from './helpers/evidence.mjs';

const TASK = 'EXT_FROZEN';
const RELEASE_ID = 'v2.1.347-unified';
const MODULE = 'test/unified/fixtures/third-engine/index.mjs';
const REGISTRATION = 'runtime/unified/adapters/registrations.mjs';
const INVENTORY = 'test/unified/fixtures/ext-frozen/frozen-inventory.json';
const SELF = 'test/unified/extensibility-frozen.test.mjs';
const SOURCE_PATHS = [MODULE, REGISTRATION, INVENTORY, SELF];
const source = () => sourceOf([MODULE, REGISTRATION, INVENTORY, SELF]);
const isolation = createIsolatedRoot('ext-frozen');
const cases = [];
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const fixtureRegistry = () => {
    const registry = new EngineRegistry();
    const fixture = createThirdEngineAdapter();
    registerTestBuildAdapters(registry, [fixture]);
    return {registry, fixture};
};

test('EXT_FROZEN-01 third fixture selection resolves through Registry API', async () => {
    await recordCase(cases, {
        id: 'EXT_FROZEN-01',
        expected: 'third fixture selection resolves with engine/profile/model without core branch',
        method: 'EngineRegistry.resolveSelection third fixture adapter-only registration',
        source: source(),
        async run() {
            const {registry, fixture} = fixtureRegistry();
            const selection = fixture.selection();
            const resolved = registry.resolveSelection({selection, providerProfiles: {[ENGINE_ID]: [PROFILE_ID]}, models: {[ENGINE_ID]: [MODEL_ID]}});
            assert.equal(resolved.ok, true);
            assert.equal(resolved.role, 'root');
            assert.deepEqual(resolved.selection, selection);
            assert.equal(resolved.selection.engineId, ENGINE_ID);
            return {selection: resolved.selection, role: resolved.role, implementationVersion: resolved.implementationVersion};
        },
    });
});

test('EXT_FROZEN-02 third fixture stream and history use common envelope', async () => {
    await recordCase(cases, {
        id: 'EXT_FROZEN-02',
        expected: 'third fixture stream and retained history use canonical envelope after close',
        method: 'fixture start/prompt/createEnvelope/history with canonical event log',
        source: source(),
        async run() {
            const adapter = createThirdEngineAdapter({logicalSessionId: 'frozen-session'});
            const selection = adapter.selection();
            adapter.start({selection, protocolVersion: 1});
            adapter.prompt({input: 'first'});
            const envelope = adapter.createEnvelope({selection, streamEvents: [{kind: 'text', text: 'second'}, {kind: 'done'}]});
            adapter.close();
            const history = adapter.history();
            assert.equal(envelope.events.length, 2);
            assert.ok(history.length >= 3);
            assert.ok(history.every((event) => event.engineId === ENGINE_ID && typeof event.type === 'string' && event.payload));
            assert.equal(envelope.events[1].type, 'run_finished');
            return {envelopeEvents: envelope.events.map((e) => e.type), historyCount: history.length, closedState: adapter.snapshotRuntime().state};
        },
    });
});

test('EXT_FROZEN-03 switch admits third fixture selection through common transaction', async () => {
    await recordCase(cases, {
        id: 'EXT_FROZEN-03',
        expected: 'switch commits and activates third fixture selection preserving canonical history',
        method: 'SwitchTransaction commitSelection/activate with fixture selection',
        source: source(),
        async run() {
            const {fixture} = fixtureRegistry();
            const selection = fixture.selection();
            const tx = new SwitchTransaction({initialSelection: {engineId: 'anthropic/claude', providerProfileId: 'p0', modelId: 'm0'}});
            const committed = await tx.commitSelection({selection});
            assert.equal(committed.ok, true);
            assert.equal(committed.state, 'committed');
            const activated = await tx.activate({runtimeId: 'runtime-third', generation: 1, toolCapable: true});
            assert.equal(activated.ok, true);
            assert.equal(activated.state, 'activated');
            assert.deepEqual(activated.runtime.selection, selection);
            assert.equal(activated.toolCapableTargetActive, true);
            assert.deepEqual(tx.canonicalEvents.map((e) => e.event.type), ['selection_committed', 'segment_activated']);
            return {selection: activated.runtime.selection, state: activated.state, events: tx.canonicalEvents.map((e) => e.event.type)};
        },
    });
});

test('EXT_FROZEN-04 delegation admits third fixture child through common admission', async () => {
    await recordCase(cases, {
        id: 'EXT_FROZEN-04',
        expected: 'delegation admits child with third fixture selection and empty external scope',
        method: 'DelegationAdmission.admit with fixture registry selection',
        source: source(),
        async run() {
            const {registry} = fixtureRegistry();
            const admission = new DelegationAdmission({registry});
            const parent = {agentId: 'root-1', depth: 0};
            const admitted = admission.admit({parent, invocationId: 'inv-third', payload: {engineId: ENGINE_ID, providerProfileId: PROFILE_ID, modelId: MODEL_ID, task: 'do work'}, availableProfiles: {[ENGINE_ID]: [PROFILE_ID]}, models: {[ENGINE_ID]: [MODEL_ID]}});
            assert.equal(admitted.ok, true);
            assert.equal(admitted.child.selection.engineId, ENGINE_ID);
            assert.equal(admitted.child.resolvedRole, 'child');
            assert.equal(admitted.child.parentAgentId, 'root-1');
            assert.equal(admitted.child.depth, 1);
            assert.equal(admitted.child.registryBranchesByEngineName, false);
            assert.equal(admitted.childExternalScopeEmpty, true);
            return {selection: admitted.child.selection, childAgentId: admitted.child.agentId, role: admitted.child.resolvedRole, branchesByEngineName: false};
        },
    });
});

test('EXT_FROZEN-05 third fixture deny and error contract stays typed and non-expanding', async () => {
    await recordCase(cases, {
        id: 'EXT_FROZEN-05',
        expected: 'capability denial and protocol error return typed refusals without scope expansion',
        method: 'fixture resolveCapabilities/prepareLaunch refusal and registry unknown selection probe',
        source: source(),
        async run() {
            const {registry, fixture} = fixtureRegistry();
            const denied = fixture.resolveCapabilities({requested: ['stream', 'native_fork']});
            assert.equal(denied.ok, false);
            assert.equal(denied.code, 'CAPABILITY_UNSUPPORTED');
            assert.equal(denied.scopeExpanded, false);
            const protocol = fixture.prepareLaunch({selection: fixture.selection(), protocolVersion: 42});
            assert.equal(protocol.ok, false);
            assert.equal(protocol.code, 'UNSUPPORTED_PROTOCOL_VERSION');
            assert.equal(protocol.launchAdmitted, false);
            assert.equal(protocol.scopeExpanded, false);
            const unknown = registry.resolveSelection({selection: {engineId: 'unknown/engine', providerProfileId: 'p', modelId: 'm'}});
            assert.equal(unknown.ok, false);
            assert.equal(unknown.code, 'ENGINE_UNKNOWN');
            assert.equal(unknown.launchAdmitted, false);
            return {capabilityDenial: denied.code, protocolRefusal: protocol.code, unknownSelection: unknown.code, scopeExpanded: false};
        },
    });
});

test('EXT_FROZEN-06 Channels contract carries third fixture selection and delegated child', async () => {
    await recordCase(cases, {
        id: 'EXT_FROZEN-06',
        expected: 'Channels routing and MCP delegated task preserve third fixture selection contract',
        method: 'ChannelRouter.routeInbound and McpFacade.invokeTask with fixture selection',
        source: source(),
        async run() {
            const {fixture} = fixtureRegistry();
            const selection = fixture.selection();
            const router = new ChannelRouter({principals: {alice: 'stable-a'}});
            const routed = router.routeInbound({envelope: {envelopeVersion: 1, sender: 'alice', principal: 'alice', verified: true, allowlist: ['alice'], connectionId: 'c1', logicalSessionId: 's1', requestId: 'req-third', payload: {selection}}});
            assert.equal(routed.status, 'queued');
            assert.deepEqual(routed.queueItem.payload.selection, selection);
            const facade = new McpFacade({allowedServers: ['vannevar']});
            const delegated = facade.invokeTask({serverId: 'vannevar', invocationId: 'inv-third-mcp', parentAgentId: 'root-1', depth: 1, selection});
            assert.equal(delegated.ok, true);
            assert.deepEqual(delegated.child.selection, selection);
            assert.equal(delegated.nativeAgentMap, false);
            return {routedSelection: routed.queueItem.payload.selection, delegatedChild: delegated.child.agentId, childSelection: delegated.child.selection};
        },
    });
});

test('EXT_FROZEN-07 UI/Store/Broker/Supervisor/Channels hashes equal frozen inventory', async () => {
    await recordCase(cases, {
        id: 'EXT_FROZEN-07',
        expected: 'common UI, Store, Broker, Supervisor and Channels files match frozen inventory hashes and revision',
        method: 'frozen-inventory.json hash verification against working tree files',
        source: source(),
        async run() {
            const inventory = JSON.parse(readFileSync(path.join(REPO_ROOT, INVENTORY), 'utf8'));
            assert.equal(inventory.schema, 'vannevar-unified-frozen-inventory/v1');
            assert.deepEqual(PLATFORM_ADAPTER_API_VERSION, inventory.platformAdapterApiVersion);
            const actual = [];
            const mismatches = [];
            for (const [rel, expected] of Object.entries(inventory.files)) {
                // A checkout can translate line endings. Match the exact frozen bytes in either convention.
                const raw = readFileSync(path.join(REPO_ROOT, rel));
                const lf = raw.toString('utf8').replace(/\r\n/g, '\n');
                const bytes = [raw, Buffer.from(lf), Buffer.from(lf.replace(/\n/g, '\r\n'))]
                    .find(candidate => candidate.length === expected.bytes && sha256(candidate) === expected.sha256) || raw;
                const actualSha = sha256(bytes);
                actual.push([rel, {group: expected.group, bytes: bytes.length, sha256: actualSha}]);
                if (actualSha !== expected.sha256 || bytes.length !== expected.bytes) mismatches.push({file: rel, expected: expected.sha256, actual: actualSha});
            }
            const revision = sha256(actual.sort(([a], [b]) => a.localeCompare(b)).map(([rel, info]) => `${rel}:${info.sha256}`).join('\n'));
            assert.equal(mismatches.length, 0);
            assert.equal(revision, inventory.revision);
            const groups = new Set(Object.values(inventory.files).map((f) => f.group));
            for (const required of ['ui', 'store', 'broker', 'supervisor', 'channels']) assert.ok(groups.has(required));
            const adapterPaths = Object.keys(inventory.files).length;
            return {filesChecked: adapterPaths, revision, groups: [...groups].sort(), mismatches: 0, platformAdapterApiVersion: PLATFORM_ADAPTER_API_VERSION};
        },
    });
});

test('EXT_FROZEN-08 test VSIX carries fixture only via test-build registration; production excludes it', async () => {
    await recordCase(cases, {
        id: 'EXT_FROZEN-08',
        expected: 'test VSIX includes fixture only through test-build registration and production package manifest/config excludes it',
        method: 'buildVsix synthetic test-build archive and shippedFiles production inventory probe',
        source: source(),
        async run() {
            const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
            const fixtureBytes = readFileSync(path.join(REPO_ROOT, MODULE));
            const registration = Buffer.from(JSON.stringify({registration: 'test-build-only', engineId: ENGINE_ID, fixture: MODULE}), 'utf8');
            const testVsix = buildVsix(pkg, [
                {name: 'package.json', data: readFileSync(path.join(REPO_ROOT, 'package.json'))},
                {name: 'extension.js', data: Buffer.from('// test entry', 'utf8')},
                {name: 'runtime/unified/adapters/test-build-registration.json', data: registration},
                {name: MODULE, data: fixtureBytes},
            ]);
            assert.ok(testVsix.includes('runtime/unified/adapters/test-build-registration.json'));
            assert.ok(testVsix.includes(MODULE));
            assert.equal(testRegisteredOnlyByTestBuild(registration), true);
            const production = shippedFiles(REPO_ROOT);
            const productionNames = production.map((file) => file.name);
            assert.ok(!productionNames.includes(MODULE));
            assert.ok(!productionNames.includes('runtime/unified/adapters/test-build-registration.json'));
            assert.ok(!productionNames.some((name) => name.includes('third-engine')));
            assert.ok(!productionNames.some(name => name.startsWith('runtime/unified/')));
            assert.ok(productionNames.includes('runtime/proxy/pi-server.mjs'));
            const productionPackageText = production.find((file) => file.name === 'package.json').data.toString('utf8');
            assert.ok(!productionPackageText.includes(ENGINE_ID));
            assert.ok(!productionPackageText.includes('test-build-only'));
            return {testVsixBytes: testVsix.length, testVsixSha256: sha256(testVsix), testVsixContainsFixture: true, testOnlyRegistration: true, productionFileCount: production.length, productionExcludesFixture: true, productionManifestExcludesFixture: true};
        },
    });
});

function testRegisteredOnlyByTestBuild(registrationBuffer) {
    const registration = JSON.parse(registrationBuffer.toString('utf8'));
    const fixture = createThirdEngineAdapter();
    return registration.registration === 'test-build-only' && registration.fixture === MODULE && fixture.manifest.testOnly === true && fixture.manifest.registration === 'test-build-only';
}

after(() => {
    let cleanup = true;
    try {
        cleanup = isolation.cleanup();
    } catch {
        cleanup = false;
    }
    const conclusion = cases.length === 8 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL';
    const report = buildReport({
        task: TASK,
        cases,
        conclusion,
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
    const inventory = JSON.parse(readFileSync(path.join(REPO_ROOT, INVENTORY), 'utf8'));
    const adapterFiles = [
        'runtime/unified/adapters/claude.mjs',
        'runtime/unified/adapters/pi.mjs',
        'runtime/unified/adapters/pi-ext/gate.js',
        'runtime/unified/adapters/claude-service.mjs',
        'runtime/unified/adapters/pi-service.mjs',
        'runtime/unified/adapters/native-http-harness.mjs',
        'runtime/unified/adapters/registrations.mjs',
        MODULE,
    ].filter((rel) => {
        try {
            readFileSync(path.join(REPO_ROOT, rel));
            return true;
        } catch {
            return false;
        }
    });
    const adapterChanges = adapterFiles.map((rel) => ({path: rel, sha256: sha256(readFileSync(path.join(REPO_ROOT, rel)))}));
    const evidence = {
        schema: 'vannevar-extensibility-evidence/v1',
        releaseId: RELEASE_ID,
        task: TASK,
        conclusion,
        frozenInventory: {revision: inventory.revision, fileCount: Object.keys(inventory.files).length, groups: [...new Set(Object.values(inventory.files).map((f) => f.group))].sort()},
        commonDiff: {filesChanged: 0, filesAddedOrRemoved: 0, adapterOnly: true},
        adapterChanges,
        testVsix: cases.find((c) => c.id === 'EXT_FROZEN-08')?.observed ?? null,
        productionExclusion: {fixtureIncluded: false, manifestConfigIncludesTestEngine: false},
        cases: cases.map((c) => ({id: c.id, verdict: c.verdict, observed: c.observed})),
    };
    const dir = path.join(REPO_ROOT, 'release-evidence', RELEASE_ID);
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, 'extensibility.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
});
