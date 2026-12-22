import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {resolveProfileConnection} from '../../../runtime/unified/services/profile-resolver.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'profile_resolver';
const IDS = ['profile_resolver-01', 'profile_resolver-02', 'profile_resolver-03', 'profile_resolver-04', 'profile_resolver-05'];
const MODULE = 'runtime/unified/services/profile-resolver.mjs';
const SELF = 'test/unified/acceptance/profile-resolver.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const isolation = createIsolatedRoot('profile-resolver');
const hashRef = (prefix, value) => `${prefix}:${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
const profiles = {
    p1: {env: {ANTHROPIC_BASE_URL: 'https://profile.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-PROFILE', HTTPS_PROXY: 'http://secret-proxy:9999'}},
    p2: {env: {ANTHROPIC_BASE_URL: 'https://other.example', ANTHROPIC_API_KEY: 'SECRET-OTHER'}},
    noAuth: {env: {ANTHROPIC_BASE_URL: 'https://noauth.example'}},
};
const selection = {engineId: 'test/engine', providerProfileId: 'p1', modelId: 'GLM-5.3-Flash[1m]'};
const caseSpecs = [
    {
        id: 'profile_resolver-01',
        expected: 'host env → effective window env → profile env precedence is preserved',
        method: 'resolveProfileConnection with layered env fixtures and hashed endpoint refs',
        source: {id: 'profile_resolver-01'},
        run() {
            const layered = resolveProfileConnection({
                hostEnv: {ANTHROPIC_BASE_URL: 'https://host.example', ANTHROPIC_DEFAULT_OPUS_MODEL: 'host-model', ANTHROPIC_AUTH_TOKEN: 'SECRET-HOST'},
                windowEnv: {ANTHROPIC_BASE_URL: 'https://window.example', ANTHROPIC_MODEL: 'window-model'},
                profiles,
                selection: {...selection, modelId: undefined},
            });
            assert.equal(layered.ok, true);
            assert.equal(layered.endpointRef, hashRef('endpoint', 'https://profile.example'));
            assert.equal(layered.requestedModelId, 'window-model');
            assert.equal(layered.effectiveModelSource, 'window_env');
            const windowOnly = resolveProfileConnection({
                hostEnv: {ANTHROPIC_BASE_URL: 'https://host.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-HOST'},
                windowEnv: {ANTHROPIC_BASE_URL: 'https://window.example'},
                profiles: {pwin: {env: {ANTHROPIC_AUTH_TOKEN: 'SECRET-WIN'}}},
                selection: {engineId: 'test/engine', providerProfileId: 'pwin', modelId: 'm'},
            });
            assert.equal(windowOnly.endpointRef, hashRef('endpoint', 'https://window.example'));
            const hostOnly = resolveProfileConnection({
                hostEnv: {ANTHROPIC_BASE_URL: 'https://host.example', ANTHROPIC_AUTH_TOKEN: 'SECRET-HOST'},
                profiles: {phost: {env: {ANTHROPIC_AUTH_TOKEN: 'SECRET-PHOST'}}},
                selection: {engineId: 'test/engine', providerProfileId: 'phost', modelId: 'm'},
            });
            assert.equal(hostOnly.endpointRef, hashRef('endpoint', 'https://host.example'));
            return {profileEndpointRef: layered.endpointRef, effectiveModel: layered.requestedModelId, windowEndpointRef: windowOnly.endpointRef, hostEndpointRef: hostOnly.endpointRef};
        },
    },
    {
        id: 'profile_resolver-02',
        expected: 'requested/configured/observed wire IDs are separate; response model is not wire evidence',
        method: 'resolveProfileConnection mapping/observation separation calls',
        source: {id: 'profile_resolver-02'},
        run() {
            const mapping = [{endpoint: 'https://profile.example', models: {'GLM-5.3-Flash[1m]': 'GLM-5.3-Flash'}}];
            const responseOnly = resolveProfileConnection({
                profiles,
                selection,
                declaredEndpointMappings: mapping,
                observed: {responseModelId: 'resp-model'},
            });
            assert.equal(responseOnly.requestedModelId, 'GLM-5.3-Flash[1m]');
            assert.equal(responseOnly.configuredModelId, 'GLM-5.3-Flash');
            assert.equal(responseOnly.observedWireModelId, null);
            assert.equal(responseOnly.observedWireSource, 'UNKNOWN');
            assert.equal(responseOnly.responseModelId, 'resp-model');
            const wireObserved = resolveProfileConnection({
                profiles,
                selection,
                declaredEndpointMappings: mapping,
                observed: {responseModelId: 'resp-model', wireModelId: 'wire-model', source: 'wire_request'},
            });
            assert.equal(wireObserved.observedWireModelId, 'wire-model');
            assert.equal(wireObserved.responseModelId, 'resp-model');
            assert.equal(wireObserved.configuredModelId, 'GLM-5.3-Flash');
            return {requested: responseOnly.requestedModelId, configured: responseOnly.configuredModelId, responseOnlyObservedWire: responseOnly.observedWireModelId, responseOnlySource: responseOnly.observedWireSource, wireObserved: wireObserved.observedWireModelId, responseSeparate: wireObserved.responseModelId};
        },
    },
    {
        id: 'profile_resolver-03',
        expected: 'GLM suffix mapping applies only to the declared endpoint, not globally',
        method: 'resolveProfileConnection declared vs non-declared endpoint comparison',
        source: {id: 'profile_resolver-03'},
        run() {
            const mapping = [{endpoint: 'https://profile.example', models: {'GLM-5.3-Flash[1m]': 'GLM-5.3-Flash'}}];
            const declared = resolveProfileConnection({profiles, selection, declaredEndpointMappings: mapping});
            assert.equal(declared.configuredModelId, 'GLM-5.3-Flash');
            assert.deepEqual(declared.transformationReasons, ['declared_endpoint_model_mapping']);
            const other = resolveProfileConnection({
                profiles,
                selection: {...selection, providerProfileId: 'p2'},
                declaredEndpointMappings: mapping,
            });
            assert.equal(other.configuredModelId, 'GLM-5.3-Flash[1m]');
            assert.deepEqual(other.transformationReasons, []);
            const differentModel = resolveProfileConnection({
                profiles,
                selection: {...selection, modelId: 'GLM-5.3-Flash[2m]'},
                declaredEndpointMappings: mapping,
            });
            assert.equal(differentModel.configuredModelId, 'GLM-5.3-Flash[2m]');
            return {declared: declared.configuredModelId, otherEndpoint: other.configuredModelId, differentModel: differentModel.configuredModelId, exactMappingOnly: true};
        },
    },
    {
        id: 'profile_resolver-04',
        expected: 'missing source or unsupported combination never uses an alternative endpoint/model/auth',
        method: 'resolveProfileConnection negative combinations',
        source: {id: 'profile_resolver-04'},
        run() {
            const unknown = resolveProfileConnection({profiles, selection: {...selection, providerProfileId: 'missing'}});
            assert.equal(unknown.ok, false);
            assert.equal(unknown.code, 'PROFILE_UNKNOWN');
            assert.equal(unknown.fallback, false);
            assert.equal(unknown.diagnostics.alternativeEndpointUsed, false);
            const missingAuth = resolveProfileConnection({profiles, selection: {...selection, providerProfileId: 'noAuth'}});
            assert.equal(missingAuth.code, 'AUTH_SOURCE_MISSING');
            assert.equal(missingAuth.fallback, false);
            assert.equal(missingAuth.diagnostics.alternativeAuthUsed, false);
            const engine = resolveProfileConnection({profiles, selection, availableEngines: ['other/engine']});
            assert.equal(engine.code, 'ENGINE_UNSUPPORTED');
            assert.equal(engine.fallback, false);
            const mismatch = resolveProfileConnection({
                profiles: {pMismatch: {engineId: 'other/engine', env: {ANTHROPIC_BASE_URL: 'https://x', ANTHROPIC_AUTH_TOKEN: 't'}}},
                selection: {...selection, providerProfileId: 'pMismatch'},
            });
            assert.equal(mismatch.code, 'UNSUPPORTED_COMBINATION');
            assert.equal(mismatch.fallback, false);
            return {unknown: unknown.code, authMissing: missingAuth.code, engine: engine.code, mismatch: mismatch.code, allFallbackFalse: true};
        },
    },
    {
        id: 'profile_resolver-05',
        expected: 'safe diagnostic projection contains no credentials or raw secret URLs',
        method: 'resolveProfileConnection with synthetic secret env and JSON leak check',
        source: {id: 'profile_resolver-05'},
        run() {
            const projection = resolveProfileConnection({
                hostEnv: {HTTPS_PROXY: 'http://proxy-user:proxy-pass@proxy.example:8080'},
                profiles: {
                    secret: {
                        env: {
                            ANTHROPIC_BASE_URL: 'https://secret.example/path?api_key=URLSECRET',
                            ANTHROPIC_AUTH_TOKEN: 'SECRET-TOKEN-VALUE',
                            ANTHROPIC_API_KEY: 'SECRET-KEY-VALUE',
                            HTTPS_PROXY: 'http://user:PROXY-SECRET@proxy.secret:3128',
                        },
                    },
                },
                selection: {engineId: 'test/engine', providerProfileId: 'secret', modelId: 'model-x'},
            });
            assert.equal(projection.ok, true);
            const serialized = JSON.stringify(projection) + JSON.stringify(projection.diagnostics);
            for (const secret of ['SECRET-TOKEN-VALUE', 'SECRET-KEY-VALUE', 'URLSECRET', 'https://secret.example', 'PROXY-SECRET', 'proxy.secret', 'proxy-pass']) {
                assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
            }
            assert.ok(projection.authFieldNames.includes('ANTHROPIC_AUTH_TOKEN'));
            assert.ok(projection.endpointRef.startsWith('endpoint:'));
            assert.ok(projection.networkContextRef.startsWith('network:'));
            assert.equal(projection.safeProjectionOnly, true);
            return {leaksFound: 0, authFieldsNamedOnly: projection.authFieldNames, endpointRef: projection.endpointRef, networkRef: projection.networkContextRef};
        },
    },
];
for (const spec of caseSpecs) spec.source = {...sourceOf([MODULE, SELF]), id: spec.id};
if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`profile-resolver --verify failed: ${error.message}`);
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
