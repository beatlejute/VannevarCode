// Space preflight v1: compositional per-volume peak estimator, reserve formula
// S = max(ceil(0.10 * R), 64 MiB), UNKNOWN capacity handling and integrity gates.

export const PREFLIGHT_SCHEMA_VERSION = 1;
export const RESERVE_PERCENT = 0.10;
export const RESERVE_FLOOR_BYTES = 64 * 1024 * 1024;
export const ESTIMATOR_VERSION = 'v1';
export const OPERATION_KINDS = Object.freeze(['export', 'import', 'recovery', 'schema_upgrade', 'terminal_retirement']);
export const TARGET_KINDS = Object.freeze(['archive', 'managed']);

export class PreflightError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'PreflightError';
        this.code = code;
        this.detail = detail;
    }
}

export function reserveBytesFor(peakBytes) {
    return Math.max(Math.ceil(RESERVE_PERCENT * peakBytes), RESERVE_FLOOR_BYTES);
}

function validatePhases(phases) {
    if (!Array.isArray(phases)) throw new PreflightError('INVALID_ARGUMENT', 'phases must be an array');
    phases.forEach((phase, index) => {
        if (!phase || typeof phase.name !== 'string' || !Array.isArray(phase.items)) {
            throw new PreflightError('INVALID_ARGUMENT', `phase[${index}] requires name and items[]`);
        }
        phase.items.forEach((item, itemIndex) => {
            if (!item || typeof item.volume !== 'string' || !item.volume) {
                throw new PreflightError('INVALID_ARGUMENT', `phase[${index}].items[${itemIndex}] requires volume`);
            }
            if (item.bytes !== undefined && item.bytes !== null) {
                if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) {
                    throw new PreflightError('INVALID_ARGUMENT', `phase[${index}].items[${itemIndex}].bytes must be a non-negative integer or null`);
                }
            }
        });
    });
}

function computePeaks({phases, existingRetainedBytesByVolume = {}}) {
    const peakByVolume = {};
    const phaseBreakdown = [];
    const unknownVolumes = new Set();
    const existingRetained = {};
    for (const [volume, bytes] of Object.entries(existingRetainedBytesByVolume)) {
        if (bytes !== undefined && bytes !== null) existingRetained[volume] = bytes;
    }
    for (const item of phases.flatMap((phase) => phase.items)) {
        if (item.additional === false) {
            if (typeof item.volume === 'string' && Number.isSafeInteger(item.bytes)) {
                existingRetained[item.volume] = (existingRetained[item.volume] ?? 0) + item.bytes;
            }
        }
    }
    for (const phase of phases) {
        const perVolume = {};
        const seenKeys = new Map();
        for (const item of phase.items) {
            if (item.additional === false) continue;
            if (item.bytes === null || item.bytes === undefined) {
                unknownVolumes.add(item.volume);
                perVolume[item.volume] = null;
                continue;
            }
            const key = item.key ?? null;
            const mapKey = `${item.volume}|${key ?? `__nokey_${Math.random()}`}`;
            if (key !== null) {
                if (seenKeys.has(mapKey)) continue;
                seenKeys.set(mapKey, true);
            }
            if (perVolume[item.volume] === null) continue;
            perVolume[item.volume] = (perVolume[item.volume] ?? 0) + item.bytes;
        }
        phaseBreakdown.push({name: phase.name, perVolume});
        for (const [volume, bytes] of Object.entries(perVolume)) {
            if (bytes === null) {
                peakByVolume[volume] = null;
            } else if (peakByVolume[volume] !== null) {
                peakByVolume[volume] = Math.max(peakByVolume[volume] ?? 0, bytes);
            }
        }
    }
    return {peakByVolume, phaseBreakdown, unknownVolumes: [...unknownVolumes], existingRetained};
}

export function preflightSpace({
    operationKind,
    target,
    phases = [],
    stagingCreatedByVolume = {},
    freeSpaceByVolume = {},
    readOnlyVolumes = [],
    existingRetainedBytesByVolume = {},
    integrityGate = null,
} = {}) {
    if (!OPERATION_KINDS.includes(operationKind)) {
        throw new PreflightError('INVALID_ARGUMENT', `unknown operationKind ${operationKind}`);
    }
    if (!target || !TARGET_KINDS.includes(target.kind)) {
        throw new PreflightError('INVALID_ARGUMENT', 'target.kind must be archive or managed');
    }
    if (typeof target.path !== 'string' || !target.path) {
        throw new PreflightError('INVALID_ARGUMENT', 'target.path is required');
    }
    validatePhases(phases);
    const readOnly = new Set(readOnlyVolumes);
    const {peakByVolume, phaseBreakdown, unknownVolumes, existingRetained} = computePeaks({
        phases,
        existingRetainedBytesByVolume,
    });
    const volumes = [...new Set([...Object.keys(peakByVolume), ...readOnly])];
    const perVolume = {};
    const insufficientVolumes = [];
    const unknownVolumesList = [];
    const writeVolumes = volumes.filter((volume) => !readOnly.has(volume));
    for (const volume of volumes) {
        const peak = Object.hasOwn(peakByVolume, volume) ? peakByVolume[volume] : 0;
        const created = Number.isSafeInteger(stagingCreatedByVolume[volume]) ? stagingCreatedByVolume[volume] : 0;
        const remaining = peak === null ? null : Math.max(0, peak - created);
        const reserve = remaining === null ? null : reserveBytesFor(remaining);
        const plannedRequired = remaining === null || reserve === null ? null : remaining + reserve;
        const free = freeSpaceByVolume[volume];
        const freeKnown = Number.isSafeInteger(free) && free >= 0;
        let volumeStatus = 'UNKNOWN';
        if (readOnly.has(volume)) volumeStatus = 'READ_ONLY_SOURCE';
        else if (plannedRequired !== null && freeKnown) {
            if (free < plannedRequired) {
                volumeStatus = 'INSUFFICIENT_SPACE';
                insufficientVolumes.push({volume, free, required: plannedRequired, deficit: plannedRequired - free});
            } else volumeStatus = 'OK';
        } else if (plannedRequired === null || !freeKnown) {
            volumeStatus = 'UNKNOWN';
            if (plannedRequired === null || !freeKnown) unknownVolumesList.push({volume, reason: plannedRequired === null ? 'ESTIMATE_UNKNOWN' : 'FREE_SPACE_UNKNOWN'});
        }
        perVolume[volume] = {
            peakAdditionalBytes: peak,
            stagingCreatedBytes: created,
            remainingPeakBytes: remaining,
            reserveBytes: reserve,
            plannedRequiredBytes: plannedRequired,
            freeBytes: freeKnown ? free : null,
            status: volumeStatus,
        };
    }
    let capacityStatus = 'OK';
    if (insufficientVolumes.length > 0) capacityStatus = 'INSUFFICIENT_SPACE';
    else if (writeVolumes.length === 0 || writeVolumes.some((v) => perVolume[v].status !== 'OK')) capacityStatus = 'UNKNOWN';
    const integrityBlocked = Boolean(integrityGate && (integrityGate.ok === false || integrityGate.status === 'FAIL' || integrityGate.status === 'UNKNOWN'));
    const startAllowed = !integrityBlocked && capacityStatus !== 'INSUFFICIENT_SPACE';
    return Object.freeze({
        schemaVersion: PREFLIGHT_SCHEMA_VERSION,
        estimatorVersion: ESTIMATOR_VERSION,
        formula: {
            reservePercent: RESERVE_PERCENT,
            reserveFloorBytes: RESERVE_FLOOR_BYTES,
            expression: 'S=max(ceil(0.10*R),64MiB); plannedRequired=R+S',
        },
        operationKind,
        target: Object.freeze({
            kind: target.kind,
            path: target.path,
            isManagedWritableRoot: target.kind === 'managed',
            canContinueSession: target.kind === 'managed',
        }),
        capacityStatus,
        startAllowed,
        requiresExplicitStart: capacityStatus === 'UNKNOWN',
        integrityGate: integrityGate ? {ok: integrityGate.ok !== false, status: integrityGate.status ?? (integrityGate.ok === false ? 'FAIL' : 'PASS'), reason: integrityGate.reason ?? null} : {ok: true, status: 'PASS', reason: null},
        perVolume: Object.freeze(perVolume),
        phaseBreakdown,
        insufficientVolumes,
        unknownVolumes: unknownVolumesList,
        existingRetainedBytesByVolume: existingRetained,
        advisoryOnly: true,
        reservesDiskSpace: false,
    });
}
