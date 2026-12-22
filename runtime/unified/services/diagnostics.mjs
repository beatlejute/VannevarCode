// Metadata-only diagnostics export with bounded previews and an explicit,
// separately confirmed content scope.

import {createHash} from 'node:crypto';

export const DIAGNOSTICS_MAX_RECORDS = 200;
export const DIAGNOSTICS_CAP_BYTES = 1024 * 1024;

const SAFE_EVENT_FIELDS = ['seq', 'eventId', 'type', 'ts', 'runtimeId', 'code', 'label', 'state', 'observedStatus', 'durableStatus'];
const FORBIDDEN_KEYS = new Set(['env', 'environment', 'credentials', 'credential', 'password', 'token', 'secret', 'prompt', 'prompts', 'transcript', 'transcriptText', 'toolArgs', 'toolOutput', 'toolInput', 'messages', 'content']);

function sanitizeMetadata(value, depth = 0) {
    if (value === null || value === undefined) return value ?? null;
    if (typeof value !== 'object') return value;
    if (depth > 3) return '[truncated]';
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeMetadata(item, depth + 1));
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        out[key] = sanitizeMetadata(entry, depth + 1);
    }
    return out;
}

function eventMetadata(event) {
    const out = {};
    for (const field of SAFE_EVENT_FIELDS) {
        if (Object.hasOwn(event, field) && event[field] !== undefined) out[field] = event[field];
    }
    return out;
}

function ageOf(runtime, now) {
    if (runtime?.lastObservedAt === null || runtime?.lastObservedAt === undefined || runtime.lastObservedAt === '') return 'UNKNOWN';
    const observed = typeof runtime.lastObservedAt === 'number' ? runtime.lastObservedAt : Date.parse(runtime.lastObservedAt);
    if (!Number.isFinite(observed)) return 'UNKNOWN';
    const age = now - observed;
    if (!Number.isFinite(age) || age < 0) return 'UNKNOWN';
    return age;
}

function fitToCap(bundle, items, bytesOf) {
    let current = {...bundle, events: items, includedCount: items.length};
    while (items.length > 0 && bytesOf(current) > DIAGNOSTICS_CAP_BYTES) {
        items.pop();
        current = {...bundle, events: items, includedCount: items.length, truncated: true};
    }
    while (bytesOf(current) > DIAGNOSTICS_CAP_BYTES && current.events.length === 0) {
        // Shrink bounded scalar metadata lists until the encoded preview fits.
        for (const key of ['runtimeAges', 'helperLeases', 'runtimeReservations', 'boundedCounts']) {
            const value = current[key];
            if (Array.isArray(value) && value.length > 0) {
                current[key] = value.slice(0, Math.max(0, value.length - 1));
            } else if (key === 'boundedCounts' && value && typeof value === 'object') {
                const firstKey = Object.keys(value)[0];
                if (firstKey) current[key] = {...value, [firstKey]: '[bounded]'};
            }
        }
        if (current.events.length === 0 && current.helperLeases.length === 0 && current.runtimeReservations.length === 0 && current.runtimeAges.length === 0) break;
    }
    return current;
}

export function buildMetadataPreview({source = {}, now = Date.now(), hooks = {}} = {}) {
    const events = Array.isArray(source.events) ? source.events : [];
    const selected = events.slice(-DIAGNOSTICS_MAX_RECORDS).map(eventMetadata);
    const items = [];
    let truncated = events.length > DIAGNOSTICS_MAX_RECORDS;
    for (const item of selected) {
        items.push(item);
        if (Buffer.byteLength(JSON.stringify({events: items}), 'utf8') > DIAGNOSTICS_CAP_BYTES) {
            items.pop();
            truncated = true;
            break;
        }
    }
    const authority = source.authorityProjection ?? {};
    const runtimes = Array.isArray(authority.runtimes) ? authority.runtimes : [];
    const cleanupUnknown = runtimes.filter((runtime) => runtime.state === 'cleanup_unknown');
    const runtimeAges = cleanupUnknown.map((runtime) => ({
        runtimeId: runtime.runtimeId,
        state: runtime.state,
        age: ageOf(runtime, now),
        ageUnit: ageOf(runtime, now) === 'UNKNOWN' ? 'UNKNOWN' : 'ms',
        observedAt: runtime.lastObservedAt ?? 'UNKNOWN',
        coverage: runtime.coverage ?? 'UNKNOWN',
        coverageKnown: runtime.coverage !== undefined && runtime.coverage !== null,
        observedStatus: runtime.observedStatus ?? 'observed_cleanup_unknown',
        durableStatus: runtime.durableStatus ?? 'UNKNOWN',
    }));
    const helperLeases = sanitizeMetadata(source.helperLeases ?? []).map((lease) => ({kind: 'helper_lease', ...lease}));
    const runtimeReservations = sanitizeMetadata(source.runtimeReservations ?? []).map((reservation) => ({kind: 'runtime_reservation', ...reservation}));
    const boundedCounts = {
        cleanupUnknown: cleanupUnknown.length,
        providerUnknown: Number((source.providerMetadata ?? {}).unknownCount ?? 0),
        guardianCount: Number((source.guardianMetadata ?? {}).count ?? 0),
        helperLeaseCount: helperLeases.length,
        runtimeReservationCount: runtimeReservations.length,
        observed: Number((source.observedCounts ?? {}).cleanupUnknown ?? cleanupUnknown.length),
        durable: Number((source.durableCounts ?? {}).cleanupUnknown ?? 254),
    };
    const base = {
        schema: 'vannevar-diagnostics-bundle/v1',
        scope: 'metadata_only',
        generatedAt: new Date(now).toISOString(),
        recordLimit: DIAGNOSTICS_MAX_RECORDS,
        byteCap: DIAGNOSTICS_CAP_BYTES,
        events: items,
        includedCount: items.length,
        totalEvents: events.length,
        truncated,
        cleanupUnknownCount: cleanupUnknown.length,
        cleanupUnknownSource: 'authority_projection',
        runtimeAges,
        coverage: {scope: authority.coverageScope ?? 'UNKNOWN', runtimes: runtimeAges.map((r) => ({runtimeId: r.runtimeId, coverage: r.coverage}))},
        boundedCounts,
        observedDurable: {observed: boundedCounts.observed, durable: boundedCounts.durable, distinct: true},
        helperLeases,
        runtimeReservations,
        providerMetadata: sanitizeMetadata(source.providerMetadata ?? {}),
        guardianMetadata: sanitizeMetadata(source.guardianMetadata ?? {}),
        probesRun: 0,
        cliLaunched: 0,
        networkRequests: 0,
        hooksInvoked: 0,
        fileWritten: false,
        contentIncluded: false,
        excludedCategories: ['env', 'credentials', 'prompts', 'transcript', 'toolArgs', 'toolOutput'],
    };
    base.bytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
    const fitted = fitToCap(base, items, (b) => Buffer.byteLength(JSON.stringify(b), 'utf8'));
    fitted.bytes = Buffer.byteLength(JSON.stringify(fitted), 'utf8');
    return fitted;
}

export function buildContentPreview({source = {}, now = Date.now(), explicitAction = false} = {}) {
    if (!explicitAction) {
        return {schema: 'vannevar-diagnostics-bundle/v1', scope: 'content_explicit', ok: false, code: 'EXPLICIT_ACTION_REQUIRED', previewGenerated: false, fileWritten: false, contentIncluded: false};
    }
    const prompts = Array.isArray(source.prompts) ? source.prompts.slice(0, DIAGNOSTICS_MAX_RECORDS) : [];
    const transcript = Array.isArray(source.transcript) ? source.transcript.slice(0, DIAGNOSTICS_MAX_RECORDS) : [];
    const preview = {
        schema: 'vannevar-diagnostics-bundle/v1',
        scope: 'content_explicit',
        ok: true,
        explicitAction: true,
        previewOnly: true,
        separatePreview: true,
        generatedAt: new Date(now).toISOString(),
        prompts,
        transcript,
        toolArgs: [],
        toolOutputs: [],
        envExcluded: true,
        credentialsExcluded: true,
        fileWritten: false,
        networkRequests: 0,
    };
    preview.bytes = Buffer.byteLength(JSON.stringify(preview), 'utf8');
    return preview;
}

export function exportDiagnosticsPackage({source = {}, now = Date.now(), confirmed = false, contentScope = null, destinationPath = null, writeFile = null} = {}) {
    if (contentScope === 'content_explicit') {
        const preview = buildContentPreview({source, now, explicitAction: confirmed});
        if (!confirmed) return {...preview, fileWritten: false, visibleSavePath: null};
        const data = JSON.stringify(preview);
        if (typeof writeFile === 'function' && destinationPath) writeFile(destinationPath, data);
        return {...preview, previewOnly: false, fileWritten: typeof writeFile === 'function' && Boolean(destinationPath), visibleSavePath: destinationPath, bytes: Buffer.byteLength(data, 'utf8')};
    }
    const preview = buildMetadataPreview({source, now});
    if (!confirmed) return {...preview, previewOnly: true, fileWritten: false, visibleSavePath: null};
    const data = JSON.stringify(preview);
    if (typeof writeFile === 'function' && destinationPath) writeFile(destinationPath, data);
    return {...preview, previewOnly: false, fileWritten: typeof writeFile === 'function' && Boolean(destinationPath), visibleSavePath: destinationPath, bytes: Buffer.byteLength(data, 'utf8'), sha256: createHash('sha256').update(data).digest('hex')};
}

export function diagnosticsViewState({preview = null, hidden = false, reloaded = false} = {}) {
    return {
        previewVisible: Boolean(preview),
        metadataOnly: preview ? preview.scope === 'metadata_only' : true,
        grantsAuthority: false,
        provesCleanup: false,
        survivesHideReloadAsEvidenceOnly: Boolean(preview && (hidden || reloaded)),
        hidden,
        reloaded,
    };
}
