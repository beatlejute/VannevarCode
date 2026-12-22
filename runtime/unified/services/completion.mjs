// Whole-runtime completion predicates and proof admission. Process exit alone
// never proves the managed runtime tree is dead; only admitted whole-runtime
// proofs bound to the original launch/owner/host may yield dead_confirmed.

import {
    MAX_TERMINAL_ENVELOPE_BYTES,
    utf8Bytes,
} from '../contracts/index.mjs';

export const COMPLETION_SCHEMA_VERSION = 1;
export const PROOF_CLASSES = Object.freeze({
    RETAINED_JOB_HANDLE: 'retained_original_job_handle',
    SURVIVING_EH_HANDLE: 'surviving_eh_handle',
    FULL_BOOT_CHANGED: 'full_boot_changed',
    OLD_SECURITY_SESSION_ENDED: 'old_security_session_ended',
});
export const RECEIVED_VIA = Object.freeze(['local_observation', 'authenticated_ipc', 'persisted_carrier']);
export const POWER_SCENARIOS = Object.freeze({
    FULL_RESTART: 'full_restart',
    FAST_STARTUP: 'fast_startup',
    HIBERNATE: 'hibernate',
    SLEEP: 'sleep',
    ISOLATED_EH_CRASH: 'isolated_eh_crash',
    BOTH_HOLDERS_LOST: 'both_holders_lost',
    PARALLEL_LOGON: 'parallel_logon',
});

const POWER_UNKNOWN_REASONS = Object.freeze({
    [POWER_SCENARIOS.FAST_STARTUP]: 'FAST_STARTUP_BOOT_UNCHANGED',
    [POWER_SCENARIOS.HIBERNATE]: 'HIBERNATE_PROCESSES_MAY_CONTINUE',
    [POWER_SCENARIOS.SLEEP]: 'SLEEP_PROCESSES_MAY_CONTINUE',
    [POWER_SCENARIOS.BOTH_HOLDERS_LOST]: 'BOTH_HOLDERS_LOST',
    [POWER_SCENARIOS.PARALLEL_LOGON]: 'PARALLEL_LOGON_NOT_OLD_SESSION_END',
});

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function identityEqual(a, b) {
    return (
        isObject(a) &&
        isObject(b) &&
        a.pid === b.pid &&
        String(a.creationTime || '').toLowerCase() === String(b.creationTime || '').toLowerCase()
    );
}

export function classifyProcessObservation(expected, observation, {fullQueryCompleted = false} = {}) {
    if (!isObject(expected) || !Number.isSafeInteger(expected.pid) || expected.pid <= 0 || typeof expected.creationTime !== 'string') {
        return Object.freeze({status: 'unavailable', reason: 'EXPECTED_IDENTITY_INVALID'});
    }
    if (!isObject(observation)) return Object.freeze({status: 'unavailable', reason: 'OBSERVATION_MISSING'});
    if (observation.unavailable) {
        return Object.freeze({status: 'unavailable', reason: observation.reason || 'QUERY_UNAVAILABLE'});
    }
    if (observation.status === 'present' && isObject(observation.identity)) {
        return Object.freeze({
            status: identityEqual(expected, observation.identity) ? 'present_same' : 'identity_mismatch',
            observableIdentity: observation.identity,
        });
    }
    if (observation.status === 'exited') {
        if (isObject(observation.identity) && !identityEqual(expected, observation.identity)) {
            return Object.freeze({status: 'identity_mismatch', observableIdentity: observation.identity});
        }
        return Object.freeze({status: 'exited'});
    }
    if (observation.status === 'absent') {
        if (!fullQueryCompleted) return Object.freeze({status: 'unavailable', reason: 'FULL_QUERY_NOT_CONFIRMED'});
        return Object.freeze({status: 'absent_confirmed'});
    }
    return Object.freeze({status: 'unavailable', reason: 'OBSERVATION_UNRECOGNIZED'});
}

function unknown(reasonCode, detail = {}) {
    return Object.freeze({
        decision: 'cleanup_unknown',
        deadConfirmed: false,
        reasonCode,
        exitCode: null,
        ...detail,
    });
}

function confirmed(proofClass, predicateId, detail = {}) {
    return Object.freeze({
        decision: 'dead_confirmed',
        deadConfirmed: true,
        proofClass,
        predicateId,
        predicateVersion: 1,
        exitCode: null,
        ...detail,
    });
}

function validateBinding(proof, runtime) {
    const expected = runtime?.binding;
    const actual = proof?.binding;
    if (!isObject(expected) || !isObject(actual)) return false;
    for (const key of [
        'runtimeId',
        'launchRef',
        'ownerId',
        'hostAuthority',
        'namespace',
        'launchReservationId',
    ]) {
        if (expected[key] !== undefined && actual[key] !== expected[key]) return false;
    }
    if (!isObject(actual.launchRef) && expected.launchRef !== undefined) return false;
    return true;
}

function proofCoverageCheck(proof) {
    const coverage = proof?.coverage;
    if (!isObject(coverage)) return {ok: false, reasonCode: 'COVERAGE_MISMATCH', detail: 'coverage missing'};
    if (coverage.scope !== 'managed_job_tree' && coverage.scope !== 'full_host_boot') {
        return {ok: false, reasonCode: 'COVERAGE_MISMATCH', detail: 'unknown coverage scope'};
    }
    const uncovered = Array.isArray(coverage.uncoveredOwnedScope) ? coverage.uncoveredOwnedScope : [];
    if (uncovered.length > 0) {
        const independent = proof?.independentProof;
        if (
            !isObject(independent) ||
            independent.scope !== coverage.scope ||
            independent.coversUncoveredOwnedScope !== true ||
            independent.predicate === 'process_exited_only'
        ) {
            return {ok: false, reasonCode: 'COVERAGE_MISMATCH', detail: {uncoveredOwnedScope: uncovered}};
        }
    }
    return {ok: true};
}

export function evaluateWholeRuntime({ runtime, proof, scenario } = {}) {
    if (!isObject(runtime) || !isObject(proof)) {
        return unknown('PROOF_MISSING');
    }
    const bindingOk = validateBinding(proof, runtime);
    if (!bindingOk) {
        return unknown('BINDING_MISMATCH', {proofClass: proof.proofClass ?? null});
    }
    if (!RECEIVED_VIA.includes(proof.receivedVia)) {
        return unknown('RECEIVED_VIA_INVALID');
    }
    const proofClass = proof.proofClass;
    if (scenario && scenario !== POWER_SCENARIOS.ISOLATED_EH_CRASH && scenario !== POWER_SCENARIOS.FULL_RESTART) {
        if (Object.hasOwn(POWER_UNKNOWN_REASONS, scenario)) {
            return unknown(POWER_UNKNOWN_REASONS[scenario], {scenario, proofClass});
        }
    }
    // Any admitted retained/surviving handle proof uses the same whole-runtime predicate.
    if (proofClass === PROOF_CLASSES.RETAINED_JOB_HANDLE || proofClass === PROOF_CLASSES.SURVIVING_EH_HANDLE) {
        if (proof.processOnly === true || proof.predicateId === 'ProcessExited' || proof.rootExitedOnly === true) {
            return unknown('PROCESS_ONLY_INSUFFICIENT', {proofClass});
        }
        if (proof.predicateId !== 'ActiveProcessesZero' || proof.predicateVersion !== 1) {
            return unknown('PREDICATE_NOT_ADMITTED', {proofClass});
        }
        if (proof.fenceAssignments !== true) {
            return unknown('ASSIGNMENTS_NOT_FENCED', {proofClass});
        }
        const coverage = proofCoverageCheck(proof);
        if (!coverage.ok) return unknown(coverage.reasonCode, {proofClass, detail: coverage.detail});
        if (proof.activeProcesses !== 0) {
            return unknown('PROCESSES_STILL_ACTIVE', {
                proofClass,
                activeProcesses: Number.isInteger(proof.activeProcesses) ? proof.activeProcesses : null,
            });
        }
        if (proof.declaredUncoveredOwnedScope > 0) {
            return unknown('COVERAGE_MISMATCH', {proofClass});
        }
        // Declared covered nested children are positive accounting, not mismatch
        // merely because the count is non-zero.
        return confirmed(proofClass, 'ActiveProcessesZero', {
            receivedVia: proof.receivedVia,
            coveredNestedChildren: Number.isInteger(proof.coverage.coveredNestedChildren) ? proof.coverage.coveredNestedChildren : 0,
            sourceIdentity: proof.sourceIdentity ?? null,
        });
    }
    if (proofClass === PROOF_CLASSES.FULL_BOOT_CHANGED) {
        if (proof.trusted !== true) return unknown('UNTRUSTED_BOOT_EVIDENCE');
        const boot = proof.boot;
        if (!isObject(boot) || !boot.oldBootId || !boot.currentBootId) return unknown('BOOT_IDENTITY_UNKNOWN');
        if (boot.hostAuthority !== runtime.binding.hostAuthority || boot.namespace !== runtime.binding.namespace) {
            return unknown('BINDING_MISMATCH');
        }
        if (String(boot.oldBootId) === String(boot.currentBootId)) {
            return unknown('BOOT_UNCHANGED');
        }
        const coverage = proofCoverageCheck(proof);
        if (!coverage.ok) return unknown(coverage.reasonCode);
        return confirmed(proofClass, 'TrustedBootChanged', {
            receivedVia: proof.receivedVia,
            boot,
        });
    }
    if (proofClass === PROOF_CLASSES.OLD_SECURITY_SESSION_ENDED) {
        if (proof.backendCapabilityConfirmed !== true) {
            return unknown('OLD_SECURITY_SESSION_BACKEND_UNSUPPORTED');
        }
        if (proof.coversAllReleasedRuntimeTrees !== true) {
            return unknown('COVERAGE_MISMATCH');
        }
        const coverage = proofCoverageCheck(proof);
        if (!coverage.ok) return unknown(coverage.reasonCode);
        return confirmed(proofClass, 'OldSecuritySessionEnded', {receivedVia: proof.receivedVia});
    }
    return unknown('PROOF_CLASS_NOT_ADMITTED', {proofClass: proofClass ?? null});
}

export function evaluatePowerScenario({ runtime, scenario, proof } = {}) {
    if (scenario === POWER_SCENARIOS.FULL_RESTART) {
        return evaluateWholeRuntime({runtime, scenario, proof});
    }
    if (scenario === POWER_SCENARIOS.ISOLATED_EH_CRASH) {
        return evaluateWholeRuntime({runtime, scenario, proof});
    }
    const reason = POWER_UNKNOWN_REASONS[scenario] ?? 'POWER_SCENARIO_UNKNOWN';
    return unknown(reason, {
        scenario,
        proofClass: proof?.proofClass ?? null,
        requirement: scenario === POWER_SCENARIOS.FAST_STARTUP ? 'verified_receipt_or_explicit_cleanup_unknown' : 'actual_process_identity_observation',
    });
}

export function handleProofBoundExceeded({durableCompletion, envelope} = {}) {
    const bytes = envelope ? utf8Bytes(envelope) : 0;
    const declared = envelope?.declaredBounds?.maxEncodedBytes;
    const overBound = !envelope || !Number.isSafeInteger(declared) || bytes > declared || bytes > MAX_TERMINAL_ENVELOPE_BYTES;
    if (overBound) {
        if (durableCompletion && durableCompletion.deadConfirmed === true) {
            return Object.freeze({
                durableCompletionPreserved: true,
                decision: durableCompletion.decision,
                retirementState: 'review_required',
                reasonCode: 'PROOF_BOUND_EXCEEDED',
                observedBytes: bytes,
                declaredMaxBytes: Number.isInteger(declared) ? declared : null,
            });
        }
        return unknown('PROOF_BOUND_EXCEEDED', {
            durableCompletionPreserved: false,
            retirementState: 'review_required',
            observedBytes: bytes,
            declaredMaxBytes: Number.isInteger(declared) ? declared : null,
        });
    }
    return Object.freeze({
        durableCompletionPreserved: Boolean(durableCompletion?.deadConfirmed),
        decision: durableCompletion?.decision ?? 'cleanup_unknown',
        retirementState: null,
        reasonCode: null,
        observedBytes: bytes,
    });
}

export function completionRecord({runtime, proof, result}) {
    return Object.freeze({
        schemaVersion: COMPLETION_SCHEMA_VERSION,
        runtimeId: runtime?.binding?.runtimeId ?? null,
        launchRef: runtime?.binding?.launchRef ?? null,
        decision: result.decision,
        deadConfirmed: result.deadConfirmed,
        proofClass: result.proofClass ?? proof?.proofClass ?? null,
        predicateId: result.predicateId ?? proof?.predicateId ?? null,
        predicateVersion: result.predicateVersion ?? null,
        receivedVia: proof?.receivedVia ?? null,
        reasonCode: result.reasonCode ?? null,
        exitCode: null,
    });
}
