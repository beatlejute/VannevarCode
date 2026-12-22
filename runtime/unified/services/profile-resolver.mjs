// Pure profile/model/network resolver: no legacy host import, no env mutation.
// Precedence host environment -> effective window environment -> selected
// profile env. Secrets and raw URLs never appear in the safe projection.

import {createHash} from 'node:crypto';

export const PROFILE_RESOLVER_SCHEMA_VERSION = 1;
const KNOWN_AUTH_FIELDS = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'GEMINI_API_KEY'];
const NETWORK_FIELDS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'NODE_TLS_REJECT_UNAUTHORIZED'];

function shaRef(prefix, value) {
    if (typeof value !== 'string' || value.length === 0) return null;
    return `${prefix}:${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
}

function mergeEnvLayers(hostEnv, windowEnv, profileEnv) {
    return {...(hostEnv ?? {}), ...(windowEnv ?? {}), ...(profileEnv ?? {})};
}

function pickModel(env) {
    if (!env) return null;
    return env.ANTHROPIC_DEFAULT_OPUS_MODEL || env.ANTHROPIC_MODEL || null;
}

export function resolveProfileConnection({
    hostEnv = {},
    windowEnv = {},
    profiles = {},
    selection,
    modelPreferences = null,
    declaredEndpointMappings = [],
    observed = null,
    availableEngines = null,
    diagnosticsAllowed = true,
} = {}) {
    const requestedModelId = selection?.modelId ?? null;
    const providerProfileId = selection?.providerProfileId ?? null;
    const engineId = selection?.engineId ?? null;
    if (!providerProfileId || !profiles[providerProfileId]) {
        return Object.freeze({
            schemaVersion: PROFILE_RESOLVER_SCHEMA_VERSION,
            ok: false,
            status: 'unavailable',
            code: 'PROFILE_UNKNOWN',
            fallback: false,
            diagnostics: {providerProfileId, engineId, requestedModelId, alternativeEndpointUsed: false},
        });
    }
    if (Array.isArray(availableEngines) && !availableEngines.includes(engineId)) {
        return Object.freeze({
            schemaVersion: PROFILE_RESOLVER_SCHEMA_VERSION,
            ok: false,
            status: 'unavailable',
            code: 'ENGINE_UNSUPPORTED',
            fallback: false,
            diagnostics: {providerProfileId, engineId, requestedModelId, alternativeEndpointUsed: false},
        });
    }
    const profile = profiles[providerProfileId];
    if (profile.unsupported === true || profile.engineId !== undefined && engineId !== profile.engineId) {
        return Object.freeze({
            schemaVersion: PROFILE_RESOLVER_SCHEMA_VERSION,
            ok: false,
            status: 'unavailable',
            code: 'UNSUPPORTED_COMBINATION',
            fallback: false,
            diagnostics: {providerProfileId, engineId, requestedModelId, alternativeEndpointUsed: false},
        });
    }
    const effective = mergeEnvLayers(hostEnv, windowEnv, profile.env);
    const endpointUrl = effective.ANTHROPIC_BASE_URL ?? null;
    const authFieldNames = KNOWN_AUTH_FIELDS.filter((name) => typeof effective[name] === 'string' && effective[name].length > 0);
    if (authFieldNames.length === 0 && profile.requireAuth !== false) {
        return Object.freeze({
            schemaVersion: PROFILE_RESOLVER_SCHEMA_VERSION,
            ok: false,
            status: 'unavailable',
            code: 'AUTH_SOURCE_MISSING',
            fallback: false,
            diagnostics: {providerProfileId, engineId, requestedModelId, alternativeAuthUsed: false},
        });
    }
    const networkFieldsPresent = NETWORK_FIELDS.filter((name) => effective[name] !== undefined && effective[name] !== null && effective[name] !== '');
    const endpointRef = shaRef('endpoint', endpointUrl);
    const authRef = authFieldNames.length ? `auth:${authFieldNames.join('+')}` : 'auth:none';
    const networkContextRef = networkFieldsPresent.length
        ? shaRef('network', JSON.stringify(networkFieldsPresent.map((name) => [name, effective[name]])))
        : 'network:unspecified';
    const envModel = pickModel(profile.env) ?? pickModel(windowEnv) ?? pickModel(hostEnv) ?? null;
    const preferenceModel = modelPreferences && typeof modelPreferences === 'object'
        ? (modelPreferences.sessionModel ?? modelPreferences.defaultModel ?? null)
        : null;
    const requested = requestedModelId ?? preferenceModel ?? envModel ?? '';
    const mapping = declaredEndpointMappings.find((entry) => entry.endpoint === endpointUrl && entry.models && Object.hasOwn(entry.models, requested));
    const transformationReasons = [];
    let configured = requested;
    if (mapping) {
        configured = mapping.models[requested];
        transformationReasons.push('declared_endpoint_model_mapping');
    }
    // Response/observed model ids never become wire evidence by themselves.
    const observedWireModelId = observed && observed.wireModelId && observed.source === 'wire_request'
        ? observed.wireModelId
        : null;
    const responseModelId = observed && typeof observed.responseModelId === 'string' ? observed.responseModelId : null;
    const projection = {
        schemaVersion: PROFILE_RESOLVER_SCHEMA_VERSION,
        ok: true,
        selection: {engineId, providerProfileId, modelId: requested},
        requestedModelId: requested,
        configuredModelId: configured,
        observedWireModelId,
        responseModelId,
        observedWireSource: observedWireModelId ? 'wire_request' : 'UNKNOWN',
        transformationReasons,
        endpointRef,
        authRef,
        authFieldNames,
        networkContextRef,
        networkFieldsPresent,
        effectiveModelSource: requestedModelId
            ? 'selection'
            : preferenceModel
              ? 'preference'
              : pickModel(profile.env)
                ? 'profile_env'
                : pickModel(windowEnv)
                  ? 'window_env'
                  : pickModel(hostEnv)
                    ? 'host_env'
                    : 'none',
        safeProjectionOnly: true,
        envMutated: false,
    };
    if (diagnosticsAllowed) {
        // projection intentionally contains only hashed refs, field names and model ids.
        projection.diagnostics = {
            providerProfileId,
            engineId,
            endpointRef,
            authRef,
            networkContextRef,
            hasEndpoint: Boolean(endpointUrl),
            authFieldCount: authFieldNames.length,
        };
    }
    return Object.freeze(projection);
}

export function describeResolverProjection(projection) {
    return JSON.stringify(projection, null, 2);
}
