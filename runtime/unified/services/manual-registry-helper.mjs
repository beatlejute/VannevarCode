// Manual Registry check helper: resolves root/child selections with the
// test-build third fixture when present and returns fixed availability cases.
import {EngineRegistry} from '../core/registry.mjs';

const result = {root:[], child:[], fixtureAvailable:false};
try {
    const fixtureModule = await import(new URL('../../../test/unified/fixtures/third-engine/index.mjs', import.meta.url).href);
    const fixture = fixtureModule.createThirdEngineAdapter();
    const registry = new EngineRegistry();
    registry.registerAdapter(fixture);
    result.fixtureAvailable = true;
    const probe = await registry.probe(fixtureModule.ENGINE_ID, {runtimeIdentity: 'manual', timeoutMs: 1000});
    const fixtureSelection = fixture.selection();
    const unknownSelection = {engineId: 'unknown/engine', providerProfileId: 'p', modelId: 'm'};
    const badProfile = {engineId: fixtureModule.ENGINE_ID, providerProfileId: 'missing-profile', modelId: fixtureModule.MODEL_ID};
    const badModel = {engineId: fixtureModule.ENGINE_ID, providerProfileId: fixtureModule.PROFILE_ID, modelId: 'missing-model'};
    const cases = [
        {name: 'fixture-ready', selection: fixtureSelection},
        {name: 'unknown-engine', selection: unknownSelection},
        {name: 'unknown-profile', selection: badProfile},
        {name: 'unknown-model', selection: badModel},
    ];
    for (const item of cases) {
        const root = registry.resolveSelection({selection: item.selection, role: 'root', providerProfiles: {[fixtureModule.ENGINE_ID]: [fixtureModule.PROFILE_ID]}, models: {[fixtureModule.ENGINE_ID]: [fixtureModule.MODEL_ID]}});
        const child = registry.resolveSelection({selection: item.selection, role: 'child', providerProfiles: {[fixtureModule.ENGINE_ID]: [fixtureModule.PROFILE_ID]}, models: {[fixtureModule.ENGINE_ID]: [fixtureModule.MODEL_ID]}});
        result.root.push({name: item.name, ok: root.ok, status: root.status, code: root.code || null, engineId: root.engineId || null, selection: root.selection || null, readiness: root.readiness || null});
        result.child.push({name: item.name, ok: child.ok, status: child.status, code: child.code || null, engineId: child.engineId || null, selection: child.selection || null, readiness: child.readiness || null});
    }
    result.probe = {status: probe.status, code: probe.code || null};
} catch (error) {
    result.error = String(error?.message || error);
    result.unavailable = {ok: false, status: 'unavailable', code: 'ENGINE_UNAVAILABLE'};
}
console.log(JSON.stringify(result));
