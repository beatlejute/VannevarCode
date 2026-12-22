// Minimal Engine Registry: validates adapter manifests, enforces the adapter
// API compatibility rule and exposes one typed selection/readiness projection
// for root and child consumers. Core code never branches on engine names.

import {
    validateEngineSelection,
    ValidationError,
} from '../contracts/index.mjs';

export const PLATFORM_ADAPTER_API_VERSION = Object.freeze({major: 1, minor: 0});
export const PROBE_TIMEOUT_MS = 5000;
export const NEGATIVE_CACHE_TTL_MS = 30_000;
export const REQUIRED_ADAPTER_METHODS = Object.freeze([
    'probe',
    'resolveCapabilities',
    'prepareLaunch',
    'start',
    'prompt',
    'cancel',
    'close',
    'subscribe',
    'snapshotRuntime',
]);

export class RegistryError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'RegistryError';
        this.code = code;
        this.detail = detail;
    }
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function normalizeVersion(version, path) {
    if (!isObject(version)) throw new RegistryError('INVALID_MANIFEST', `${path} must be an object`);
    if (!Number.isSafeInteger(version.major) || version.major < 0) {
        throw new RegistryError('INVALID_MANIFEST', `${path}.major must be a non-negative integer`);
    }
    if (!Number.isSafeInteger(version.minor) || version.minor < 0) {
        throw new RegistryError('INVALID_MANIFEST', `${path}.minor must be a non-negative integer`);
    }
    return {major: version.major, minor: version.minor};
}

function validateManifest(manifest) {
    if (!isObject(manifest)) throw new RegistryError('INVALID_MANIFEST', 'adapter manifest must be an object');
    if (!nonEmptyString(manifest.engineId)) {
        throw new RegistryError('INVALID_MANIFEST', 'adapter manifest requires engineId');
    }
    const adapterApiVersion = normalizeVersion(manifest.adapterApiVersion, 'adapterApiVersion');
    if (!nonEmptyString(manifest.implementationVersion)) {
        throw new RegistryError('INVALID_MANIFEST', 'adapter manifest requires implementationVersion');
    }
    if (!Array.isArray(manifest.platforms) || !manifest.platforms.every(nonEmptyString)) {
        throw new RegistryError('INVALID_MANIFEST', 'adapter manifest requires platforms[]');
    }
    if (!isObject(manifest.runtimeRequirements)) {
        throw new RegistryError('INVALID_MANIFEST', 'adapter manifest requires runtimeRequirements');
    }
    return {
        engineId: manifest.engineId,
        adapterApiVersion,
        implementationVersion: manifest.implementationVersion,
        platforms: [...manifest.platforms],
        runtimeRequirements: {...manifest.runtimeRequirements},
    };
}

export function checkAdapterApiCompatibility(adapterApiVersion, platformApiVersion = PLATFORM_ADAPTER_API_VERSION) {
    if (!isObject(adapterApiVersion) || !isObject(platformApiVersion)) {
        return Object.freeze({
            ok: false,
            status: 'unsupported',
            code: 'ADAPTER_API_VERSION_UNKNOWN',
            detail: 'adapter or platform API version is missing',
        });
    }
    const required = adapterApiVersion;
    const available = platformApiVersion;
    if (![required.major, required.minor, available.major, available.minor].every((n) => Number.isSafeInteger(n) && n >= 0)) {
        return Object.freeze({
            ok: false,
            status: 'unsupported',
            code: 'ADAPTER_API_VERSION_UNKNOWN',
            detail: 'adapter or platform API version is malformed',
        });
    }
    if (available.major !== required.major) {
        return Object.freeze({
            ok: false,
            status: 'unsupported',
            code: 'ADAPTER_API_MAJOR_MISMATCH',
            detail: `adapter requires API ${required.major}.${required.minor}, platform offers ${available.major}.${available.minor}`,
        });
    }
    if (available.minor < required.minor) {
        return Object.freeze({
            ok: false,
            status: 'unsupported',
            code: 'ADAPTER_API_MINOR_UNSUPPORTED',
            detail: `adapter requires minor ${required.minor}, platform offers ${available.minor}`,
        });
    }
    return Object.freeze({ok: true, status: 'compatible', code: null, detail: null});
}

function validateAdapterShape(adapter) {
    if (!isObject(adapter)) throw new RegistryError('INVALID_ADAPTER', 'adapter must be an object');
    if (!isObject(adapter.manifest)) throw new RegistryError('INVALID_MANIFEST', 'adapter requires manifest');
    for (const method of REQUIRED_ADAPTER_METHODS) {
        if (typeof adapter[method] !== 'function') {
            throw new RegistryError('INVALID_ADAPTER', `adapter is missing method ${method}`, {method});
        }
    }
    return validateManifest(adapter.manifest);
}

function typedProjection(engineId, role, fields) {
    return Object.freeze({engineId, role, ...fields});
}

function unsupportedFromCompatibility(engineId, role, compatibility) {
    return Object.freeze({
        ok: false,
        engineId,
        role,
        status: compatibility.status,
        code: compatibility.code,
        detail: compatibility.detail,
        readiness: Object.freeze({state: 'unsupported', code: compatibility.code}),
    });
}

export class EngineRegistry {
    #entries = new Map();
    #platformApiVersion;
    #probeTimeoutMs;
    #negativeCacheTtlMs;
    #now;

    constructor({
        platformApiVersion = PLATFORM_ADAPTER_API_VERSION,
        probeTimeoutMs = PROBE_TIMEOUT_MS,
        negativeCacheTtlMs = NEGATIVE_CACHE_TTL_MS,
        now = Date.now,
    } = {}) {
        this.#platformApiVersion = normalizeVersion(platformApiVersion, 'platformApiVersion');
        if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs <= 0) {
            throw new RegistryError('INVALID_ARGUMENT', 'probeTimeoutMs must be a positive integer');
        }
        if (!Number.isSafeInteger(negativeCacheTtlMs) || negativeCacheTtlMs < 0) {
            throw new RegistryError('INVALID_ARGUMENT', 'negativeCacheTtlMs must be a non-negative integer');
        }
        this.#probeTimeoutMs = probeTimeoutMs;
        this.#negativeCacheTtlMs = negativeCacheTtlMs;
        this.#now = now;
    }

    registerAdapter(adapter) {
        const manifest = validateAdapterShape(adapter);
        if (this.#entries.has(manifest.engineId)) {
            throw new RegistryError('DUPLICATE_ENGINE', `engine already registered`, {engineId: manifest.engineId});
        }
        const compatibility = checkAdapterApiCompatibility(manifest.adapterApiVersion, this.#platformApiVersion);
        const entry = {
            adapter,
            manifest,
            compatibility,
            readiness: compatibility.ok
                ? Object.freeze({state: 'unverified', code: null, checkedAt: null})
                : Object.freeze({state: 'unsupported', code: compatibility.code, checkedAt: null}),
            probeCache: null,
        };
        this.#entries.set(manifest.engineId, entry);
        return Object.freeze({
            ok: true,
            engineId: manifest.engineId,
            compatibility,
            readiness: entry.readiness,
        });
    }

    unregisterAdapter(engineId) {
        return this.#entries.delete(engineId);
    }

    hasEngine(engineId) {
        return this.#entries.has(engineId);
    }

    engineIds() {
        return [...this.#entries.keys()];
    }

    #requireEntry(engineId) {
        const entry = this.#entries.get(engineId);
        if (!entry) throw new RegistryError('ENGINE_UNKNOWN', `engine ${engineId} is not registered`, {engineId});
        return entry;
    }

    getReadiness(engineId, {role = 'root'} = {}) {
        if (role !== 'root' && role !== 'child') {
            return Object.freeze({ok: false, engineId, role, status: 'unavailable', code: 'INVALID_ROLE'});
        }
        const entry = this.#entries.get(engineId);
        if (!entry) {
            return typedProjection(engineId, role, {
                ok: false,
                status: 'unavailable',
                code: 'ENGINE_UNKNOWN',
                readiness: Object.freeze({state: 'unavailable', code: 'ENGINE_UNKNOWN'}),
            });
        }
        if (!entry.compatibility.ok) return unsupportedFromCompatibility(engineId, role, entry.compatibility);
        return typedProjection(engineId, role, {
            ok: true,
            status: entry.readiness.state,
            code: entry.readiness.code,
            readiness: entry.readiness,
            implementationVersion: entry.manifest.implementationVersion,
        });
    }

    async probe(engineId, {signal, runtimeIdentity = 'default', timeoutMs = this.#probeTimeoutMs} = {}) {
        const entry = this.#entries.get(engineId);
        if (!entry) {
            return typedProjection(engineId, 'system', {
                ok: false,
                status: 'unavailable',
                code: 'ENGINE_UNKNOWN',
                readiness: Object.freeze({state: 'unavailable', code: 'ENGINE_UNKNOWN'}),
            });
        }
        if (!entry.compatibility.ok) {
            return unsupportedFromCompatibility(engineId, 'system', entry.compatibility);
        }
        const cacheKey = `${runtimeIdentity}|${entry.manifest.implementationVersion}`;
        const cached = entry.probeCache;
        if (cached && cached.key === cacheKey) {
            const expired = cached.ready === false && this.#now() - cached.at >= this.#negativeCacheTtlMs;
            if (!expired) {
                return typedProjection(engineId, 'system', {
                    ok: true,
                    status: cached.readiness.state,
                    code: cached.readiness.code,
                    readiness: cached.readiness,
                    cached: true,
                    implementationVersion: entry.manifest.implementationVersion,
                });
            }
        }
        if (signal?.aborted) {
            return this.#setReadiness(entry, cacheKey, {
                state: 'unavailable',
                code: 'PROBE_ABORTED',
                checkedAt: new Date(this.#now()).toISOString(),
            });
        }
        let timer;
        let timedOut = false;
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        signal?.addEventListener('abort', onAbort, {once: true});
        const probePromise = Promise.resolve().then(() =>
            entry.adapter.probe({signal: controller.signal, timeoutMs}),
        );
        const timeoutPromise = new Promise((resolve) => {
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort();
                resolve({ready: false, code: 'PROBE_TIMEOUT'});
            }, timeoutMs);
        });
        try {
            const result = await Promise.race([probePromise, timeoutPromise]);
            signal?.removeEventListener('abort', onAbort);
            clearTimeout(timer);
            if (timedOut) {
                return this.#setReadiness(entry, cacheKey, {
                    state: 'unavailable',
                    code: 'PROBE_TIMEOUT',
                    checkedAt: new Date(this.#now()).toISOString(),
                });
            }
            if (isObject(result) && result.ready === true) {
                const readiness = Object.freeze({
                    state: 'ready',
                    code: null,
                    checkedAt: new Date(this.#now()).toISOString(),
                });
                entry.readiness = readiness;
                entry.probeCache = {key: cacheKey, ready: true, at: this.#now(), readiness};
                return typedProjection(engineId, 'system', {
                    ok: true,
                    status: 'ready',
                    code: null,
                    readiness,
                    cached: false,
                    implementationVersion: entry.manifest.implementationVersion,
                });
            }
            const code = isObject(result) && nonEmptyString(result.code) ? result.code : 'PROBE_NOT_READY';
            return this.#setReadiness(entry, cacheKey, {
                state: 'unavailable',
                code,
                checkedAt: new Date(this.#now()).toISOString(),
            });
        } catch (error) {
            signal?.removeEventListener('abort', onAbort);
            clearTimeout(timer);
            const code = error?.code && typeof error.code === 'string' ? error.code : 'PROBE_FAILED';
            return this.#setReadiness(entry, cacheKey, {
                state: 'unavailable',
                code,
                checkedAt: new Date(this.#now()).toISOString(),
            });
        }
    }

    #setReadiness(entry, cacheKey, readiness) {
        const frozen = Object.freeze(readiness);
        entry.readiness = frozen;
        entry.probeCache = {key: cacheKey, ready: false, at: this.#now(), readiness: frozen};
        return typedProjection(entry.manifest.engineId, 'system', {
            ok: true,
            status: frozen.state,
            code: frozen.code,
            readiness: frozen,
            cached: false,
            implementationVersion: entry.manifest.implementationVersion,
        });
    }

    invalidate(engineId) {
        const entry = this.#requireEntry(engineId);
        entry.probeCache = null;
        entry.readiness = entry.compatibility.ok
            ? Object.freeze({state: 'unverified', code: null, checkedAt: null})
            : Object.freeze({state: 'unsupported', code: entry.compatibility.code, checkedAt: null});
    }

    resolveSelection({
        selection,
        role = 'root',
        providerProfiles,
        models,
    } = {}) {
        if (role !== 'root' && role !== 'child') {
            return Object.freeze({ok: false, role, status: 'unavailable', code: 'INVALID_ROLE'});
        }
        try {
            validateEngineSelection(selection, {role});
        } catch (error) {
            return typedProjection(
                typeof selection?.engineId === 'string' ? selection.engineId : null,
                role,
                {
                    ok: false,
                    status: 'unavailable',
                    code: error instanceof ValidationError ? error.code : 'INVALID_SELECTION',
                    detail: error.message,
                    selection: null,
                    launchAdmitted: false,
                },
            );
        }
        const entry = this.#entries.get(selection.engineId);
        if (!entry) {
            // Unknown engine is a typed refusal; never substitute another engine.
            return typedProjection(selection.engineId, role, {
                ok: false,
                status: 'unavailable',
                code: 'ENGINE_UNKNOWN',
                detail: `engine ${selection.engineId} is not registered`,
                selection: Object.freeze({...selection}),
                launchAdmitted: false,
            });
        }
        if (!entry.compatibility.ok) {
            return Object.freeze({
                ...unsupportedFromCompatibility(selection.engineId, role, entry.compatibility),
                selection: Object.freeze({...selection}),
                launchAdmitted: false,
            });
        }
        if (providerProfiles !== undefined) {
            const known = providerProfiles instanceof Set
                ? providerProfiles
                : Array.isArray(providerProfiles)
                  ? new Set(providerProfiles)
                  : isObject(providerProfiles) && Array.isArray(providerProfiles[selection.engineId])
                    ? new Set(providerProfiles[selection.engineId])
                    : new Set();
            if (!known.has(selection.providerProfileId)) {
                return typedProjection(selection.engineId, role, {
                    ok: false,
                    status: 'unavailable',
                    code: 'PROFILE_UNKNOWN',
                    detail: `profile ${selection.providerProfileId} is not available for ${selection.engineId}`,
                    selection: Object.freeze({...selection}),
                    launchAdmitted: false,
                });
            }
        }
        if (models !== undefined) {
            const list = Array.isArray(models)
                ? models
                : isObject(models)
                  ? models[selection.engineId]
                  : undefined;
            if (!Array.isArray(list) || !list.includes(selection.modelId)) {
                return typedProjection(selection.engineId, role, {
                    ok: false,
                    status: 'unavailable',
                    code: 'MODEL_UNKNOWN',
                    detail: `model ${selection.modelId} is not available for ${selection.engineId}`,
                    selection: Object.freeze({...selection}),
                    launchAdmitted: false,
                });
            }
        }
        return typedProjection(selection.engineId, role, {
            ok: true,
            status: entry.readiness.state,
            code: entry.readiness.code,
            selection: Object.freeze({...selection}),
            readiness: entry.readiness,
            implementationVersion: entry.manifest.implementationVersion,
            launchAdmitted: entry.readiness.state === 'ready',
        });
    }

    listSelections({role = 'root', providerProfiles, models} = {}) {
        if (role !== 'root' && role !== 'child') {
            return Object.freeze({ok: false, role, status: 'unavailable', code: 'INVALID_ROLE', selections: []});
        }
        const entries = [...this.#entries.values()].map((entry) => {
            const base = {
                ok: entry.compatibility.ok,
                engineId: entry.manifest.engineId,
                role,
                status: entry.compatibility.ok ? entry.readiness.state : entry.compatibility.status,
                code: entry.compatibility.ok ? entry.readiness.code : entry.compatibility.code,
                readiness: entry.readiness,
                implementationVersion: entry.manifest.implementationVersion,
                launchAdmitted: entry.compatibility.ok && entry.readiness.state === 'ready',
            };
            if (!entry.compatibility.ok) return Object.freeze(base);
            return Object.freeze(base);
        });
        return Object.freeze({ok: true, role, selections: entries});
    }
}
