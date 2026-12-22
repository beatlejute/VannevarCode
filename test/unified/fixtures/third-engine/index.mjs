// Test-only third engine fixture used to exercise the adapter contract. It is
// registered exclusively by test builds and is never part of the production
// engine inventory.

import {createEventLog} from '../../../../runtime/unified/core/canonical.mjs';

export const ENGINE_ID = 'test/third';
export const PROFILE_ID = 'third-fixture-profile';
export const MODEL_ID = 'third-fixture-model';
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([1]);

export class FixtureProtocolError extends Error {
    constructor(code, message) {
        super(`${code}: ${message}`);
        this.name = 'FixtureProtocolError';
        this.code = code;
    }
}

const mapStreamEvent = (event) => {
    if (event.kind === 'text') return {type: 'text_delta', payload: {text: event.text ?? '', native: {...event}}};
    if (event.kind === 'done') return {type: 'run_finished', payload: {outcome: event.outcome ?? 'succeeded', native: {...event}}};
    if (event.kind === 'error') return {type: 'error', payload: {code: event.code ?? 'FIXTURE_ERROR', message: event.message ?? '', native: {...event}}};
    return {type: 'vendor_event', payload: {native: {...event}}};
};

export function createThirdEngineAdapter({logicalSessionId = 'third-fixture-session'} = {}) {
    const events = createEventLog({logicalSessionId});
    let currentState = 'idle';
    let runtime = null;
    const subscribers = new Set();
    const manifest = Object.freeze({
        engineId: ENGINE_ID,
        adapterApiVersion: Object.freeze({major: 1, minor: 0}),
        implementationVersion: '0.1.0-fixture',
        platforms: Object.freeze(['win32', 'linux', 'darwin']),
        runtimeRequirements: Object.freeze({node: '>=20'}),
        testOnly: true,
        registration: 'test-build-only',
        protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    });

    const adapter = {
        manifest,
        selection(overrides = {}) {
            return {engineId: ENGINE_ID, providerProfileId: PROFILE_ID, modelId: MODEL_ID, ...overrides};
        },
        async probe() {
            return {ready: true, fixture: true};
        },
        resolveCapabilities({requested = ['stream', 'history-envelope']} = {}) {
            const supported = ['stream', 'history-envelope'];
            const list = Array.isArray(requested) ? requested : [];
            const unsupported = list.filter((capability) => !supported.includes(capability));
            if (unsupported.length > 0) {
                return {ok: false, code: 'CAPABILITY_UNSUPPORTED', requested: [...list], granted: list.filter((capability) => supported.includes(capability)), unsupported, expandedCapabilities: [], scopeExpanded: false};
            }
            return {ok: true, granted: [...list], supported: [...supported], expandedCapabilities: [], scopeExpanded: false};
        },
        prepareLaunch({selection, protocolVersion = 1} = {}) {
            if (!SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)) {
                return {ok: false, code: 'UNSUPPORTED_PROTOCOL_VERSION', typed: true, protocolVersion, supported: [...SUPPORTED_PROTOCOL_VERSIONS], launchAdmitted: false, scopeExpanded: false, engineId: selection?.engineId ?? ENGINE_ID};
            }
            return {ok: true, launchAdmitted: true, protocolVersion, selection: {...selection}, engineId: ENGINE_ID};
        },
        start({selection, protocolVersion = 1} = {}) {
            if (!SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)) throw new FixtureProtocolError('UNSUPPORTED_PROTOCOL_VERSION', `protocol ${protocolVersion} is unsupported`);
            runtime = {engineId: ENGINE_ID, selection: {...selection}, protocolVersion, state: 'running'};
            currentState = 'running';
            return runtime;
        },
        prompt({input} = {}) {
            if (!runtime) throw new FixtureProtocolError('RUNTIME_NOT_STARTED', 'start before prompt');
            const event = events.emit('third-segment', ENGINE_ID, 'text_delta', {text: String(input ?? ''), native: {fixture: true}});
            for (const listener of subscribers) listener(event);
            return {events: [event]};
        },
        cancel() {
            if (runtime) runtime.state = 'cancelled';
            currentState = 'cancelled';
            return {cancelled: true};
        },
        close() {
            if (runtime) runtime.state = 'closed';
            currentState = 'closed';
            return {closed: true};
        },
        subscribe(listener) {
            subscribers.add(listener);
            return () => subscribers.delete(listener);
        },
        snapshotRuntime() {
            return runtime ? {...runtime} : {engineId: ENGINE_ID, state: currentState};
        },
        history() {
            return [...events.events];
        },
        createEnvelope({selection, streamEvents = []} = {}) {
            const selected = {...selection};
            const envelopeEvents = [];
            for (const raw of streamEvents) {
                const mapped = mapStreamEvent(raw);
                envelopeEvents.push(events.emit('third-segment', selected.engineId ?? ENGINE_ID, mapped.type, mapped.payload));
            }
            return {
                schemaVersion: 1,
                selection: selected,
                engineId: selected.engineId ?? ENGINE_ID,
                events: envelopeEvents,
            };
        },
    };
    return adapter;
}

export function isExcludedFromProduction(entryOrAdapter) {
    const manifest = entryOrAdapter?.manifest ?? entryOrAdapter;
    return manifest?.testOnly === true && manifest?.registration === 'test-build-only';
}
