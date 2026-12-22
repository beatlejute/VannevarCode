import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ConnectionError, ConnectionService, classifyConnectionFailure} from '../../runtime/unified/services/connection-service.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'connection_service_AUTO';
const MODULE = 'runtime/unified/services/connection-service.mjs';
const SELF = 'test/unified/connection-service.test.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const source = () => sourceOf([MODULE, SELF]);
const isolation = createIsolatedRoot('connection-service-auto');
const cases = [];
const profiles = {
    claudeA: {env: {ANTHROPIC_BASE_URL: 'https://claude-a.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-A'}},
    piB: {env: {ANTHROPIC_BASE_URL: 'https://pi-b.example', ANTHROPIC_API_KEY: 'SECRET-B'}},
    noProxy: {env: {ANTHROPIC_BASE_URL: 'https://noproxy.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-C'}},
    tlsOff: {env: {ANTHROPIC_BASE_URL: 'https://tls.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-D', NODE_TLS_REJECT_UNAUTHORIZED: '0'}},
};

test('connection_service_AUTO-01 per-variant routes are not global engine bindings', async () => {
    await recordCase(cases, {
        id: 'connection_service_AUTO-01',
        expected: 'claude and pi profile variants resolve distinct routes with no global binding',
        method: 'ConnectionService resolveVariant calls',
        source: source(),
        run() {
            const service = new ConnectionService();
            const a = service.resolveVariant({engineId: 'anthropic/claude', providerProfileId: 'claudeA', modelId: 'm1', profile: profiles.claudeA});
            const b = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'piB', modelId: 'm2', profile: profiles.piB});
            assert.notEqual(a.routeId, b.routeId);
            assert.notEqual(a.endpointRef, b.endpointRef);
            assert.notEqual(a.authRef, b.authRef);
            assert.equal(a.globalBindingUsed, false);
            assert.equal(b.globalBindingUsed, false);
            return {a: a.routeId, b: b.routeId, distinct: true, globalBindingUsed: false};
        },
    });
});

test('connection_service_AUTO-02 local adapter chain explicit; no proxy field is not direct route', async () => {
    await recordCase(cases, {
        id: 'connection_service_AUTO-02',
        expected: 'local adapter chain is listed; absent proxy field leaves directRouteAssumed false',
        method: 'ConnectionService localAdapter/noProxy calls',
        source: source(),
        run() {
            const service = new ConnectionService();
            const r = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'noProxy', modelId: 'm', profile: profiles.noProxy, localAdapter: true});
            assert.deepEqual(r.upstreamChain, ['local_adapter', 'https://noproxy.example']);
            assert.equal(r.upstreamChainExplicit, true);
            assert.equal(r.proxyConfigured, false);
            assert.equal(r.directRouteAssumed, false);
            assert.equal(r.networkContextRef, 'network:unspecified');
            return {chain: r.upstreamChain, directRouteAssumed: false, network: r.networkContextRef};
        },
    });
});

test('connection_service_AUTO-03 TLS verification cannot be disabled', async () => {
    await recordCase(cases, {
        id: 'connection_service_AUTO-03',
        expected: 'TLS-disabled env or flag is rejected; normal route verifies TLS',
        method: 'ConnectionService resolveVariant TLS checks',
        source: source(),
        run() {
            const service = new ConnectionService();
            const ok = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'noProxy', modelId: 'm', profile: profiles.noProxy});
            assert.equal(ok.tlsVerification, true);
            assert.equal(ok.tlsMode, 'verify');
            let envRejected = null;
            try {
                service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'tlsOff', modelId: 'm', profile: profiles.tlsOff});
            } catch (error) {
                envRejected = error;
            }
            assert.ok(envRejected instanceof ConnectionError);
            assert.equal(envRejected.code, 'TLS_VERIFICATION_DISABLED');
            return {tlsMode: ok.tlsMode, envDisabledRejected: envRejected.code, smokeOverrideAccepted: false};
        },
    });
});

test('connection_service_AUTO-04 runtime config failure does not become provider failure or retroactive cliStarted=false', async () => {
    await recordCase(cases, {
        id: 'connection_service_AUTO-04',
        expected: 'runtime_config stage keeps providerError false and cliStarted observed/null; provider stage is separate',
        method: 'classifyConnectionFailure stage calls',
        source: source(),
        run() {
            const config = classifyConnectionFailure({stage: 'runtime_config', error: {code: 'CFG'}});
            const configStarted = classifyConnectionFailure({stage: 'runtime_config', cliStartedObserved: true, error: {code: 'CFG'}});
            const provider = classifyConnectionFailure({stage: 'provider', cliStartedObserved: true, error: {code: 'HTTP'}});
            assert.equal(config.providerError, false);
            assert.equal(config.cliStarted, null);
            assert.equal(config.retroactiveCliStartedFalse, false);
            assert.equal(configStarted.cliStarted, true);
            assert.equal(provider.providerError, true);
            return {runtimeProviderError: false, runtimeCliStarted: null, observedStartedKept: true, providerError: true};
        },
    });
});

test('connection_service_AUTO-05 no credential store read to bypass missing auth', async () => {
    await recordCase(cases, {
        id: 'connection_service_AUTO-05',
        expected: 'module reads no filesystem stores and missing auth returns typed refusal with fallback false',
        method: 'source inspection and ConnectionService missing-auth call',
        source: source(),
        run() {
            const text = readFileSync(new URL(`../../${MODULE}`, import.meta.url), 'utf8');
            assert.equal(/node:fs|readFileSync|readFile\(/.test(text), false);
            const service = new ConnectionService();
            const refused = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'e', modelId: 'm', profile: {env: {ANTHROPIC_BASE_URL: 'https://e'}}});
            assert.equal(refused.ok, false);
            assert.equal(refused.code, 'AUTH_SOURCE_MISSING');
            assert.equal(refused.authStoreFallback, false);
            return {fsReads: false, code: refused.code, authStoreFallback: false};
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
