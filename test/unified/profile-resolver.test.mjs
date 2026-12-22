import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {resolveProfileConnection} from '../../runtime/unified/services/profile-resolver.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'profile_resolver_AUTO';
const MODULE = 'runtime/unified/services/profile-resolver.mjs';
const SELF = 'test/unified/profile-resolver.test.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const source = () => sourceOf([MODULE, SELF]);
const isolation = createIsolatedRoot('profile-resolver-auto');
const cases = [];
const hashRef = (p, v) => `${p}:${createHash('sha256').update(v).digest('hex').slice(0, 24)}`;
const profiles = {
    p1: {env: {ANTHROPIC_BASE_URL: 'https://profile.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-PROFILE', HTTPS_PROXY: 'http://proxy:9999'}},
    p2: {env: {ANTHROPIC_BASE_URL: 'https://other.example', ANTHROPIC_API_KEY: 'SECRET-OTHER'}},
    noAuth: {env: {ANTHROPIC_BASE_URL: 'https://noauth.example'}},
};
const selection = {engineId: 'test/engine', providerProfileId: 'p1', modelId: 'GLM-5.3-Flash[1m]'};

test('profile_resolver_AUTO-01 layered env precedence', async () => {
    await recordCase(cases, {
        id: 'profile_resolver_AUTO-01',
        expected: 'profile overrides window overrides host for endpoint/model',
        method: 'resolveProfileConnection layered fixtures',
        source: source(),
        run() {
            const layered = resolveProfileConnection({
                hostEnv: {ANTHROPIC_BASE_URL: 'https://host.example', ANTHROPIC_DEFAULT_OPUS_MODEL: 'host-model', ANTHROPIC_AUTH_TOKEN: 'SECRET-HOST'},
                windowEnv: {ANTHROPIC_BASE_URL: 'https://window.example', ANTHROPIC_MODEL: 'window-model'},
                profiles,
                selection: {...selection, modelId: undefined},
            });
            assert.equal(layered.endpointRef, hashRef('endpoint', 'https://profile.example'));
            assert.equal(layered.requestedModelId, 'window-model');
            assert.equal(layered.effectiveModelSource, 'window_env');
            const windowOnly = resolveProfileConnection({hostEnv: {ANTHROPIC_BASE_URL: 'https://host.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-HOST'}, windowEnv: {ANTHROPIC_BASE_URL: 'https://window.example'}, profiles: {pw: {env: {ANTHROPIC_AUTH_TOKEN: 'S'}}}, selection: {engineId: 'test/engine', providerProfileId: 'pw', modelId: 'm'}});
            assert.equal(windowOnly.endpointRef, hashRef('endpoint', 'https://window.example'));
            return {profileEndpointRef: layered.endpointRef, model: layered.requestedModelId, windowEndpointRef: windowOnly.endpointRef};
        },
    });
});

test('profile_resolver_AUTO-02 requested/configured/observed/response model fields stay separate', async () => {
    await recordCase(cases, {
        id: 'profile_resolver_AUTO-02',
        expected: 'response model never becomes observed wire evidence; wire observation requires wire_request source',
        method: 'resolveProfileConnection mapping/observation calls',
        source: source(),
        run() {
            const mapping = [{endpoint: 'https://profile.example', models: {'GLM-5.3-Flash[1m]': 'GLM-5.3-Flash'}}];
            const responseOnly = resolveProfileConnection({profiles, selection, declaredEndpointMappings: mapping, observed: {responseModelId: 'resp'}});
            assert.equal(responseOnly.requestedModelId, 'GLM-5.3-Flash[1m]');
            assert.equal(responseOnly.configuredModelId, 'GLM-5.3-Flash');
            assert.equal(responseOnly.observedWireModelId, null);
            assert.equal(responseOnly.responseModelId, 'resp');
            const wire = resolveProfileConnection({profiles, selection, declaredEndpointMappings: mapping, observed: {responseModelId: 'resp', wireModelId: 'wire', source: 'wire_request'}});
            assert.equal(wire.observedWireModelId, 'wire');
            assert.equal(wire.responseModelId, 'resp');
            return {requested: responseOnly.requestedModelId, configured: responseOnly.configuredModelId, responseOnlyWire: null, wireObserved: wire.observedWireModelId};
        },
    });
});

test('profile_resolver_AUTO-03 GLM mapping exact only for declared endpoint', async () => {
    await recordCase(cases, {
        id: 'profile_resolver_AUTO-03',
        expected: 'declared endpoint maps model; another endpoint keeps suffix',
        method: 'resolveProfileConnection declared vs non-declared endpoints',
        source: source(),
        run() {
            const mapping = [{endpoint: 'https://profile.example', models: {'GLM-5.3-Flash[1m]': 'GLM-5.3-Flash'}}];
            const declared = resolveProfileConnection({profiles, selection, declaredEndpointMappings: mapping});
            const other = resolveProfileConnection({profiles, selection: {...selection, providerProfileId: 'p2'}, declaredEndpointMappings: mapping});
            assert.equal(declared.configuredModelId, 'GLM-5.3-Flash');
            assert.deepEqual(declared.transformationReasons, ['declared_endpoint_model_mapping']);
            assert.equal(other.configuredModelId, 'GLM-5.3-Flash[1m]');
            assert.deepEqual(other.transformationReasons, []);
            return {declared: declared.configuredModelId, other: other.configuredModelId};
        },
    });
});

test('profile_resolver_AUTO-04 missing source/unsupported combo does not fallback', async () => {
    await recordCase(cases, {
        id: 'profile_resolver_AUTO-04',
        expected: 'unknown profile, missing auth and unsupported engine/profile return typed refusal with fallback false',
        method: 'resolveProfileConnection negative calls',
        source: source(),
        run() {
            const unknown = resolveProfileConnection({profiles, selection: {...selection, providerProfileId: 'missing'}});
            const auth = resolveProfileConnection({profiles, selection: {...selection, providerProfileId: 'noAuth'}});
            const engine = resolveProfileConnection({profiles, selection, availableEngines: ['other/engine']});
            const mismatch = resolveProfileConnection({profiles: {pm: {engineId: 'other/engine', env: {ANTHROPIC_BASE_URL: 'https://x', ANTHROPIC_AUTH_TOKEN: 't'}}}, selection: {...selection, providerProfileId: 'pm'}});
            assert.equal(unknown.code, 'PROFILE_UNKNOWN');
            assert.equal(auth.code, 'AUTH_SOURCE_MISSING');
            assert.equal(engine.code, 'ENGINE_UNSUPPORTED');
            assert.equal(mismatch.code, 'UNSUPPORTED_COMBINATION');
            assert.equal([unknown, auth, engine, mismatch].every((r) => r.fallback === false), true);
            return {unknown: unknown.code, auth: auth.code, engine: engine.code, mismatch: mismatch.code, fallback: false};
        },
    });
});

test('profile_resolver_AUTO-05 synthetic secret values and raw URLs absent from diagnostics', async () => {
    await recordCase(cases, {
        id: 'profile_resolver_AUTO-05',
        expected: 'projection/diagnostics contain only field names and hashed refs',
        method: 'resolveProfileConnection with synthetic secrets and JSON leak scan',
        source: source(),
        run() {
            const result = resolveProfileConnection({
                hostEnv: {HTTPS_PROXY: 'http://u:PROXYPASS@proxy.secret:8080'},
                profiles: {s: {env: {ANTHROPIC_BASE_URL: 'https://secret.example/?key=URLSECRET', ANTHROPIC_AUTH_TOKEN: 'TOKEN-SECRET', HTTPS_PROXY: 'http://u:PROXYPASS@proxy.secret:8080'}}},
                selection: {engineId: 'e', providerProfileId: 's', modelId: 'm'},
            });
            assert.equal(result.ok, true);
            const text = JSON.stringify(result) + JSON.stringify(result.diagnostics);
            for (const needle of ['TOKEN-SECRET', 'URLSECRET', 'https://secret.example', 'PROXYPASS', 'proxy.secret']) assert.equal(text.includes(needle), false);
            assert.ok(result.authFieldNames.includes('ANTHROPIC_AUTH_TOKEN'));
            return {leaks: 0, endpointRef: result.endpointRef, networkRef: result.networkContextRef, authFields: result.authFieldNames};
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
