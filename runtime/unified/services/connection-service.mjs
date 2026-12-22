// Separate Connection service: resolves per-variant HTTP/auth/network routes
// without merging engine identity or reading credential stores. TLS
// verification is never disabled for smoke; failure stages are classified.

import {createHash} from 'node:crypto';

export const CONNECTION_SCHEMA_VERSION = 1;

function hash(value) {
    return createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

export class ConnectionError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'ConnectionError';
        this.code = code;
        this.detail = detail;
    }
}

export function classifyConnectionFailure({stage, cliStartedObserved = null, error} = {}) {
    if (stage === 'runtime_config') {
        return Object.freeze({
            stage: 'runtime_config',
            providerError: false,
            cliStarted: cliStartedObserved === true ? true : cliStartedObserved === false ? false : null,
            retroactiveCliStartedFalse: false,
            reason: error?.code || 'RUNTIME_CONFIG_FAILURE',
            retryProvider: false,
        });
    }
    if (stage === 'provider') {
        return Object.freeze({
            stage: 'provider',
            providerError: true,
            cliStarted: cliStartedObserved === true ? true : cliStartedObserved === false ? false : null,
            retroactiveCliStartedFalse: false,
            reason: error?.code || 'PROVIDER_FAILURE',
            retryProvider: true,
        });
    }
    return Object.freeze({
        stage: stage || 'unknown',
        providerError: false,
        cliStarted: cliStartedObserved === true ? true : cliStartedObserved === false ? false : null,
        retroactiveCliStartedFalse: false,
        reason: error?.code || 'CONNECTION_FAILURE',
        retryProvider: false,
    });
}

export class ConnectionService {
    #routes = new Map();

    resolve({
        engineId,
        providerProfileId,
        modelId,
        profile,
        hostEnv = {},
        windowEnv = {},
        localAdapter = false,
        upstreamChain = null,
        declaredEndpointMappings = [],
    } = {}) {
        if (!engineId || !providerProfileId || !profile || !profile.env) {
            return Object.freeze({
                ok: false,
                status: 'unavailable',
                code: 'PROFILE_SOURCE_MISSING',
                fallback: false,
                authStoreFallback: false,
                diagnostics: {engineId, providerProfileId, alternativeEndpointUsed: false},
            });
        }
        const env = {...(hostEnv ?? {}), ...(windowEnv ?? {}), ...(profile.env ?? {})};
        if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || profile.tlsDisabled === true) {
            throw new ConnectionError('TLS_VERIFICATION_DISABLED', 'TLS verification must not be disabled for smoke or otherwise', {
                profileId: providerProfileId,
            });
        }
        const endpoint = env.ANTHROPIC_BASE_URL ?? null;
        const authFields = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'GEMINI_API_KEY']
            .filter((name) => typeof env[name] === 'string' && env[name].length > 0);
        if (authFields.length === 0) {
            return Object.freeze({
                ok: false,
                status: 'unavailable',
                code: 'AUTH_SOURCE_MISSING',
                fallback: false,
                authStoreFallback: false,
                diagnostics: {engineId, providerProfileId, alternativeAuthUsed: false},
            });
        }
        const networkFields = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY'].filter((name) => env[name]);
        const routeKey = `${engineId}|${providerProfileId}|${modelId ?? ''}|${endpoint ?? ''}|${authFields.join('+')}|${networkFields.map((n) => `${n}=${env[n]}`).join(',')}`;
        const routeId = `route:${hash(routeKey)}`;
        const chain = Array.isArray(upstreamChain) ? [...upstreamChain] : localAdapter ? ['local_adapter', endpoint ?? 'UNKNOWN_UPSTREAM'] : endpoint ? [endpoint] : ['UNKNOWN_UPSTREAM'];
        const route = Object.freeze({
            schemaVersion: CONNECTION_SCHEMA_VERSION,
            ok: true,
            routeId,
            engineId,
            providerProfileId,
            modelId: modelId ?? null,
            endpointRef: endpoint ? `endpoint:${hash(endpoint)}` : null,
            authRef: `auth:${authFields.join('+')}`,
            networkContextRef: networkFields.length > 0
                ? `network:${hash(networkFields.map((n) => `${n}=${env[n]}`).join('|'))}`
                : 'network:unspecified',
            proxyConfigured: networkFields.length > 0,
            directRouteAssumed: false,
            upstreamChain: chain,
            upstreamChainExplicit: true,
            tlsVerification: true,
            tlsMode: 'verify',
            tlsDisabledForSmoke: false,
            authStoreRead: false,
            globalBindingUsed: false,
            localAdapter: localAdapter === true,
        });
        this.#routes.set(routeId, route);
        return route;
    }

    resolveVariant(request) {
        return this.resolve(request);
    }

    getRoute(routeId) {
        return this.#routes.get(routeId) ?? null;
    }

    clear() {
        this.#routes.clear();
    }
}
