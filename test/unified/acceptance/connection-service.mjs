import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ConnectionError, ConnectionService, classifyConnectionFailure} from '../../../runtime/unified/services/connection-service.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'connection_service';
const IDS = ['connection_service-01', 'connection_service-02', 'connection_service-03', 'connection_service-04', 'connection_service-05'];
const MODULE = 'runtime/unified/services/connection-service.mjs';
const SELF = 'test/unified/acceptance/connection-service.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const isolation = createIsolatedRoot('connection-service');
const profiles = {
    claudeA: {env: {ANTHROPIC_BASE_URL: 'https://claude-a.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-A'}},
    piB: {env: {ANTHROPIC_BASE_URL: 'https://pi-b.example', ANTHROPIC_API_KEY: 'SECRET-B'}},
    noProxy: {env: {ANTHROPIC_BASE_URL: 'https://noproxy.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-C'}},
    tlsOff: {env: {ANTHROPIC_BASE_URL: 'https://tls.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-D', NODE_TLS_REJECT_UNAUTHORIZED: '0'}},
};
const caseSpecs = [
    {
        id: 'connection_service-01',
        expected: 'different CLI/profile variants use their own resolved routes, not global engine bindings',
        method: 'ConnectionService resolveVariant for claude/pi profile variants',
        source: {id: 'connection_service-01', method: 'connection service API probe'},
        run() {
            const service = new ConnectionService();
            const a = service.resolveVariant({engineId: 'anthropic/claude', providerProfileId: 'claudeA', modelId: 'm1', profile: profiles.claudeA});
            const b = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'piB', modelId: 'm2', profile: profiles.piB});
            const a2 = service.resolveVariant({engineId: 'anthropic/claude', providerProfileId: 'claudeA', modelId: 'm1', profile: profiles.claudeA});
            assert.equal(a.ok, true);
            assert.equal(b.ok, true);
            assert.notEqual(a.routeId, b.routeId);
            assert.notEqual(a.endpointRef, b.endpointRef);
            assert.notEqual(a.authRef, b.authRef);
            assert.equal(a2.routeId, a.routeId);
            assert.equal(a.globalBindingUsed, false);
            assert.equal(b.globalBindingUsed, false);
            const distinct = new Set([a.routeId, b.routeId]).size;
            return {claudeRoute: a.routeId, piRoute: b.routeId, distinctRoutes: distinct, endpointsDiffer: a.endpointRef !== b.endpointRef, authsDiffer: a.authRef !== b.authRef};
        },
    },
    {
        id: 'connection_service-02',
        expected: 'local adapter upstream chain is explicit; missing proxy field does not assert a direct route',
        method: 'ConnectionService localAdapter/upstreamChain and no-proxy profile observation',
        source: {id: 'connection_service-02', method: 'connection service API probe'},
        run() {
            const service = new ConnectionService();
            const local = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'noProxy', modelId: 'm', profile: profiles.noProxy, localAdapter: true});
            assert.deepEqual(local.upstreamChain, ['local_adapter', 'https://noproxy.example']);
            assert.equal(local.upstreamChainExplicit, true);
            assert.equal(local.proxyConfigured, false);
            assert.equal(local.directRouteAssumed, false);
            assert.equal(local.networkContextRef, 'network:unspecified');
            const proxied = service.resolveVariant({
                engineId: 'earendil/pi',
                providerProfileId: 'noProxy',
                modelId: 'm',
                profile: profiles.noProxy,
                upstreamChain: ['local_adapter', 'https://noproxy.example', 'http409'],
            });
            assert.equal(proxied.proxyConfigured, false);
            assert.equal(proxied.networkContextRef, 'network:unspecified');
            assert.deepEqual(proxied.upstreamChain, ['local_adapter', 'https://noproxy.example', 'http409']);
            return {localAdapterChain: local.upstreamChain, noProxyFieldMeansDirect: false, explicitChain: proxied.upstreamChain, networkRef: local.networkContextRef};
        },
    },
    {
        id: 'connection_service-03',
        expected: 'TLS verification is never disabled for smoke',
        method: 'ConnectionService with TLS-disabled profile env and explicit tlsDisabled flag',
        source: {id: 'connection_service-03', method: 'connection service API probe'},
        run() {
            const service = new ConnectionService();
            const normal = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'noProxy', modelId: 'm', profile: profiles.noProxy});
            assert.equal(normal.tlsVerification, true);
            assert.equal(normal.tlsMode, 'verify');
            assert.equal(normal.tlsDisabledForSmoke, false);
            let envError = null;
            try {
                service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'tlsOff', modelId: 'm', profile: profiles.tlsOff});
            } catch (error) {
                envError = error;
            }
            assert.ok(envError instanceof ConnectionError);
            assert.equal(envError.code, 'TLS_VERIFICATION_DISABLED');
            let flagError = null;
            try {
                service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'noProxy', modelId: 'm', profile: {...profiles.noProxy, tlsDisabled: true}});
            } catch (error) {
                flagError = error;
            }
            assert.equal(flagError?.code, 'TLS_VERIFICATION_DISABLED');
            return {normalTlsMode: normal.tlsMode, envTlsOffRejected: envError.code, flagTlsOffRejected: flagError.code, disabledForSmoke: false};
        },
    },
    {
        id: 'connection_service-04',
        expected: 'runtime config failure is not converted into provider error or retroactive cliStarted=false',
        method: 'classifyConnectionFailure stage matrix',
        source: {id: 'connection_service-04', method: 'failure classification probe'},
        run() {
            const runtime = classifyConnectionFailure({stage: 'runtime_config', error: {code: 'BAD_CONFIG'}});
            assert.equal(runtime.stage, 'runtime_config');
            assert.equal(runtime.providerError, false);
            assert.equal(runtime.cliStarted, null);
            assert.equal(runtime.retroactiveCliStartedFalse, false);
            const runtimeStarted = classifyConnectionFailure({stage: 'runtime_config', cliStartedObserved: true, error: {code: 'BAD_CONFIG'}});
            assert.equal(runtimeStarted.cliStarted, true);
            assert.equal(runtimeStarted.providerError, false);
            const provider = classifyConnectionFailure({stage: 'provider', cliStartedObserved: true, error: {code: 'HTTP_500'}});
            assert.equal(provider.providerError, true);
            assert.equal(provider.cliStarted, true);
            return {runtimeProviderError: false, runtimeCliStarted: null, observedStartedPreserved: true, providerError: true, retroactiveFalse: false};
        },
    },
    {
        id: 'connection_service-05',
        expected: 'UI/extension flow does not silently read user auth stores to bypass missing auth',
        method: 'source inspection and missing-auth refusal with no fallback',
        source: {id: 'connection_service-05', method: 'source inspection and API probe'},
        run() {
            const sourceText = readFileSync(new URL(`../../../${MODULE}`, import.meta.url), 'utf8');
            assert.equal(/readFileSync|readFile\(|require\(['"]node:fs|from ['"]node:fs/.test(sourceText), false);
            const service = new ConnectionService();
            const missing = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'empty', modelId: 'm', profile: {env: {ANTHROPIC_BASE_URL: 'https://empty.example'}}});
            assert.equal(missing.ok, false);
            assert.equal(missing.code, 'AUTH_SOURCE_MISSING');
            assert.equal(missing.authStoreFallback, false);
            const ok = service.resolveVariant({engineId: 'earendil/pi', providerProfileId: 'noProxy', modelId: 'm', profile: profiles.noProxy});
            assert.equal(ok.authStoreRead, false);
            return {fsImportPresent: false, missingAuthCode: missing.code, authStoreFallback: false, routeAuthStoreRead: ok.authStoreRead};
        },
    },
];
for (const spec of caseSpecs) spec.source = {...sourceOf([MODULE, SELF]), id: spec.id, method: spec.source.method};
if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`connection-service --verify failed: ${error.message}`);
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
