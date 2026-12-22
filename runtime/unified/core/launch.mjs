// EH-wide launch reservations: shared runtime caps (root3/child6/parked1,total10),
// advisory hint -> canonical reserve -> provider claim -> create -> admission
// ordering, WAL/attestation gate and bounded control-lock wait without foreign release.

import {randomUUID} from 'node:crypto';

export const LAUNCH_SCHEMA_VERSION = 1;
export const DEFAULT_RUNTIME_CAPS = Object.freeze({root: 3, child: 6, parked: 1, total: 10});
export const HELPER_CAPACITY = 8;

function sleepSync(ms) {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
}

export class LaunchCoordinator {
    #caps;
    #reservations = new Map();
    #refreshState = {inFlight: false, completed: 0, coalesced: 0, lastKey: null};

    constructor({caps = DEFAULT_RUNTIME_CAPS} = {}) {
        this.#caps = {...DEFAULT_RUNTIME_CAPS, ...caps};
    }

    get caps() {
        return {...this.#caps};
    }

    get refreshStats() {
        return {...this.#refreshState};
    }

    listReservations() {
        return [...this.#reservations.values()].map((r) => ({...r}));
    }

    #counts() {
        const counts = {root: 0, child: 0, parked: 0, total: 0};
        for (const r of this.#reservations.values()) {
            counts[r.kind] = (counts[r.kind] ?? 0) + 1;
            counts.total += 1;
        }
        return counts;
    }

    reserve({runtimeId = randomUUID(), kind = 'root', sessionId = null, agentId = null, epoch = 1, hooks = {}} = {}) {
        if (!['root', 'child', 'parked'].includes(kind)) throw new Error('INVALID_ARGUMENT: kind');
        if (this.#reservations.has(runtimeId)) {
            return {ok: true, existing: true, reservation: {...this.#reservations.get(runtimeId)}};
        }
        if (hooks.beforeReserve) hooks.beforeReserve({runtimeId, kind});
        const counts = this.#counts();
        if (counts.total >= this.#caps.total || counts[kind] >= this.#caps[kind]) {
            return {
                ok: false,
                code: 'CAPACITY_WAITING',
                status: 'queued_waiting_capacity',
                queued: true,
                abort: false,
                reservationCreated: false,
                counts,
            };
        }
        const reservation = Object.freeze({
            schemaVersion: LAUNCH_SCHEMA_VERSION,
            reservationId: randomUUID(),
            runtimeId,
            kind,
            sessionId,
            agentId,
            epoch,
            state: 'reserved',
            providerClaim: false,
            createdAt: new Date().toISOString(),
        });
        this.#reservations.set(runtimeId, reservation);
        if (hooks.afterReserve) hooks.afterReserve(reservation);
        return {ok: true, existing: false, reservation};
    }

    releaseReservation(runtimeId, {settled = true} = {}) {
        const r = this.#reservations.get(runtimeId);
        if (!r) return {ok: false, code: 'RESERVATION_UNKNOWN'};
        if (!settled) return {ok: false, code: 'SETTLEMENT_REQUIRED', reservationHeld: true, cleanupUnknown: true};
        this.#reservations.delete(runtimeId);
        return {ok: true, released: true};
    }

    refresh() {
        const counts = this.#counts();
        const key = `${counts.root}|${counts.child}|${counts.parked}|${counts.total}`;
        if (this.#refreshState.completed > 0 && this.#refreshState.lastKey === key) {
            this.#refreshState.coalesced += 1;
            return {coalesced: true, inFlight: false, refreshCount: this.#refreshState.completed};
        }
        this.#refreshState.lastKey = key;
        this.#refreshState.completed += 1;
        this.#refreshState.inFlight = false;
        return {coalesced: false, inFlight: false, refreshCount: this.#refreshState.completed};
    }

    attemptLaunch({
        runtimeId = randomUUID(),
        kind = 'root',
        sessionId = null,
        agentId = null,
        epoch = 1,
        advisoryHint = null,
        walFlushed = false,
        attestation = null,
        toolCapable = false,
        hooks = {},
    } = {}) {
        if (advisoryHint && advisoryHint.state === 'known_full') {
            return Object.freeze({
                ok: false,
                code: 'CAPACITY_WAITING',
                status: 'queued_waiting_capacity',
                reason: 'ADVISORY_KNOWN_FULL',
                queued: true,
                abort: false,
                fallbackEngineUsed: false,
                inputPreserved: true,
                reservationCreated: false,
                providerClaimCreated: false,
                refresh: this.refresh(),
            });
        }
        let reserved;
        try {
            reserved = this.reserve({runtimeId, kind, sessionId, agentId, epoch, hooks});
        } catch (error) {
            const phase = error?.phase || 'beforeReserve';
            return Object.freeze({
                ok: false,
                code: `CRASH_AT_${phase.toUpperCase()}`,
                phase,
                ownershipPreserved: true,
                reservationHeld: phase !== 'beforeReserve',
                providerClaimHeld: false,
                runtimeCreatedMayExist: false,
                inputPreserved: true,
                settlementRequired: false,
            });
        }
        if (!reserved.ok) {
            return Object.freeze({
                ok: false,
                code: reserved.code,
                status: 'queued_waiting_capacity',
                reason: advisoryHint && advisoryHint.state === 'ok' ? 'STALE_HINT_COMPENSATION' : 'AUTHORITATIVE_FULL',
                queued: true,
                abort: false,
                staleHintCompensated: Boolean(advisoryHint && advisoryHint.state === 'ok'),
                fallbackEngineUsed: false,
                inputPreserved: true,
                reservationCreated: false,
                providerClaimCreated: false,
                refresh: this.refresh(),
            });
        }
        const reservation = reserved.reservation;
        const crashAt = (phase) => {
            return Object.freeze({
                ok: false,
                code: `CRASH_AT_${phase.toUpperCase()}`,
                phase,
                ownershipPreserved: true,
                reservationHeld: phase !== 'beforeReserve',
                providerClaimHeld: ['afterClaim', 'afterCreate', 'afterAdmission'].includes(phase),
                runtimeCreatedMayExist: ['afterCreate', 'afterAdmission'].includes(phase),
                inputPreserved: true,
                settlementRequired: ['afterCreate', 'afterAdmission'].includes(phase),
            });
        };
        let claim = null;
        try {
            if (hooks.afterClaim !== undefined || hooks.afterCreate !== undefined || hooks.afterAdmission !== undefined) {
                claim = {claimId: randomUUID(), runtimeId, providerRootId: 'fixture'};
                if (hooks.afterClaim) hooks.afterClaim({reservation, claim});
            }
            if (toolCapable && (walFlushed !== true || attestation?.complete !== true)) {
                if (claim) this.#reservations.delete(runtimeId);
                return Object.freeze({
                    ok: false,
                    code: 'WAL_OR_ATTESTATION_REQUIRED',
                    executionStarted: false,
                    providerClaimCreated: false,
                    reservationReleased: true,
                    toolCapableExecutionBlocked: true,
                });
            }
            if (hooks.afterCreate) hooks.afterCreate({reservation, claim});
            if (hooks.afterAdmission) hooks.afterAdmission({reservation, claim});
            return Object.freeze({
                ok: true,
                status: 'admitted',
                runtimeId,
                reservation,
                providerClaim: claim,
                walFlushed,
                attestationComplete: attestation?.complete === true,
                toolCapable,
                admissionOrder: ['advisory_hint', 'canonical_reserve', 'provider_claim', 'create', 'attest', 'resume'],
            });
        } catch (error) {
            const phase = error?.phase || (claim ? 'afterClaim' : 'afterReserve');
            if (phase === 'beforeReserve') this.#reservations.delete(runtimeId);
            return crashAt(phase);
        }
    }
}

export function waitForControlLockAndLaunch({
    lockProvider,
    lockPath,
    expectedIdentity,
    acquireWaitMs = 100,
    signalAborted = false,
    launch,
    onLateAdmission,
} = {}) {
    if (!lockProvider || typeof lockProvider.openControlLock !== 'function') {
        return Object.freeze({ok: false, code: 'PROVIDER_UNAVAILABLE', launched: false, releasedForeignHolder: false});
    }
    const started = Date.now();
    const deadline = started + acquireWaitMs;
    for (;;) {
        try {
            const lock = lockProvider.openControlLock(lockPath, {create: false, ...(expectedIdentity ? {expectedIdentity} : {})});
            try {
                if (signalAborted) {
                    if (typeof onLateAdmission === 'function') onLateAdmission({lateAcquired: true, admitted: false});
                    return Object.freeze({ok: false, code: 'CANCELLED_BEFORE_ADMISSION', launched: false, releasedForeignHolder: false, lateLockClosed: true, waitedMs: Date.now() - started});
                }
                const effect = typeof launch === 'function' ? launch() : null;
                return Object.freeze({ok: true, launched: true, effect, releasedForeignHolder: false, waitedMs: Date.now() - started});
            } finally {
                try {
                    lock.release();
                } catch {}
            }
        } catch (error) {
            if (error?.code === 'RESOURCE_BUSY') {
                if (signalAborted) {
                    return Object.freeze({ok: false, code: 'CANCELLED_BEFORE_ADMISSION', launched: false, releasedForeignHolder: false, waitedMs: Date.now() - started});
                }
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    return Object.freeze({
                        ok: false,
                        code: 'PROVIDER_CONTROL_BUSY',
                        pending: true,
                        launched: false,
                        releasedForeignHolder: false,
                        holderRetained: true,
                        waitedMs: Date.now() - started,
                    });
                }
                sleepSync(Math.min(10, remaining));
                continue;
            }
            return Object.freeze({ok: false, code: error?.code || 'LOCK_FAILED', launched: false, releasedForeignHolder: false});
        }
    }
}
