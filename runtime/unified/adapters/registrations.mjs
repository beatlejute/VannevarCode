// Adapter build registration inventory. Production builds enumerate only the
// shipped engine ids; test builds may additionally register entries whose
// manifest declares testOnly and registration === 'test-build-only'.

export const PRODUCTION_ENGINE_IDS = Object.freeze(['anthropic/claude', 'earendil/pi']);

export function registerProductionAdapters(registry, adapters = []) {
    const registered = [];
    for (const adapter of adapters) {
        const engineId = adapter?.manifest?.engineId ?? adapter?.manifest?.()?.engineId;
        if (!PRODUCTION_ENGINE_IDS.includes(engineId)) continue;
        if (adapter?.manifest?.testOnly === true || adapter?.manifest?.registration === 'test-build-only') continue;
        registry.registerAdapter(adapter);
        registered.push(engineId);
    }
    return registered;
}

export function registerTestBuildAdapters(registry, adapters = []) {
    const registered = [];
    for (const adapter of adapters) {
        const manifest = adapter?.manifest?.engineId ? adapter.manifest : adapter?.manifest?.();
        if (!PRODUCTION_ENGINE_IDS.includes(manifest?.engineId) && !(manifest?.testOnly === true && manifest?.registration === 'test-build-only')) continue;
        registry.registerAdapter(adapter);
        registered.push(manifest.engineId);
    }
    return registered;
}
