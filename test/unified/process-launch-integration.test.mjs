import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {HELPER_CAPACITY, LaunchCoordinator, waitForControlLockAndLaunch} from '../../runtime/unified/core/launch.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'process_launch_integration_AUTO';
const MODULE = 'runtime/unified/core/launch.mjs';
const SELF = 'test/unified/process-launch-integration.test.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const source = () => sourceOf([MODULE, SELF]);
const isolation = createIsolatedRoot('process-launch-integration-auto');
const cases = [];

test('process_launch_integration_AUTO-01 two sessions cannot both take last EH root slot', async () => {
    await recordCase(cases, {
        id: 'process_launch_integration_AUTO-01',
        expected: 'EH-wide root cap 3 rejects a second contender for the last slot',
        method: 'LaunchCoordinator reserve with two sessions at cap',
        source: source(),
        run() {
            const c = new LaunchCoordinator();
            for (let i = 0; i < 3; i++) assert.equal(c.reserve({runtimeId: `r${i}`, kind: 'root'}).ok, true);
            assert.equal(c.reserve({runtimeId: 'a', kind: 'root', sessionId: 'A'}).ok, false);
            assert.equal(c.reserve({runtimeId: 'b', kind: 'root', sessionId: 'B'}).ok, false);
            c.releaseReservation('r0');
            const results = [c.reserve({runtimeId: 'a', kind: 'root', sessionId: 'A'}), c.reserve({runtimeId: 'b', kind: 'root', sessionId: 'B'})];
            assert.equal(results.filter((r) => r.ok).length, 1);
            return {sharedTable: true, admittedAfterRelease: 1, bothAtCapRejected: true};
        },
    });
});

test('process_launch_integration_AUTO-02 known-full stays queued without reserve/abort, refresh coalesced', async () => {
    await recordCase(cases, {
        id: 'process_launch_integration_AUTO-02',
        expected: 'advisory known_full returns queued, no reservation/abort, repeated refresh coalesced',
        method: 'attemptLaunch with known_full hint and refresh calls',
        source: source(),
        run() {
            const c = new LaunchCoordinator();
            const result = c.attemptLaunch({runtimeId: 'q', kind: 'root', advisoryHint: {state: 'known_full'}});
            assert.equal(result.status, 'queued_waiting_capacity');
            assert.equal(result.queued, true);
            assert.equal(result.abort, false);
            assert.equal(result.reservationCreated, false);
            assert.equal(c.listReservations().length, 0);
            assert.equal(result.refresh.coalesced, false);
            assert.equal(c.refresh().coalesced, true);
            return {status: result.status, queued: true, abort: false, reservation: false, coalesced: true};
        },
    });
});

test('process_launch_integration_AUTO-03 stale ok hint compensates without fallback/input loss', async () => {
    await recordCase(cases, {
        id: 'process_launch_integration_AUTO-03',
        expected: 'stale hint is compensated by authoritative full reserve; no fallback or input loss',
        method: 'attemptLaunch with ok hint while cap full',
        source: source(),
        run() {
            const c = new LaunchCoordinator();
            for (let i = 0; i < 3; i++) c.reserve({runtimeId: `r${i}`, kind: 'root'});
            const result = c.attemptLaunch({runtimeId: 'x', kind: 'root', advisoryHint: {state: 'ok'}});
            assert.equal(result.reason, 'STALE_HINT_COMPENSATION');
            assert.equal(result.staleHintCompensated, true);
            assert.equal(result.fallbackEngineUsed, false);
            assert.equal(result.inputPreserved, true);
            return {reason: result.reason, compensated: true, fallback: false, inputPreserved: true};
        },
    });
});

test('process_launch_integration_AUTO-04 crashes preserve ownership across all launch boundaries', async () => {
    await recordCase(cases, {
        id: 'process_launch_integration_AUTO-04',
        expected: 'each boundary fault yields typed crash and consistent reservation/claim ownership',
        method: 'attemptLaunch fault hooks at five boundaries',
        source: source(),
        run() {
            const out = [];
            for (const phase of ['beforeReserve', 'afterReserve', 'afterClaim', 'afterCreate', 'afterAdmission']) {
                const c = new LaunchCoordinator();
                const hooks = {};
                hooks[phase] = () => {
                    throw Object.assign(new Error('fault'), {phase});
                };
                const result = c.attemptLaunch({runtimeId: `rt-${phase}`, kind: 'root', hooks});
                assert.equal(result.code, `CRASH_AT_${phase.toUpperCase()}`);
                assert.equal(result.ownershipPreserved, true);
                assert.equal(c.listReservations().length, phase === 'beforeReserve' ? 0 : 1);
                out.push({phase, reservationHeld: result.reservationHeld, settlementRequired: result.settlementRequired});
            }
            return {boundaries: out};
        },
    });
});

test('process_launch_integration_AUTO-05 WAL/attestation required for tool-capable runs; runtime vs helper caps separate', async () => {
    await recordCase(cases, {
        id: 'process_launch_integration_AUTO-05',
        expected: 'tool-capable run without WAL/attestation refused; caps 3+6+1/total10 distinct from helper cap8',
        method: 'attemptLaunch gate checks and cap saturation',
        source: source(),
        run() {
            const c = new LaunchCoordinator();
            const noWal = c.attemptLaunch({runtimeId: 'w', kind: 'root', toolCapable: true, walFlushed: false, attestation: {complete: true}, hooks: {afterClaim() {}}});
            const noAtt = c.attemptLaunch({runtimeId: 'a', kind: 'root', toolCapable: true, walFlushed: true, attestation: {complete: false}, hooks: {afterClaim() {}}});
            const ok = c.attemptLaunch({runtimeId: 'ok', kind: 'root', toolCapable: true, walFlushed: true, attestation: {complete: true}});
            assert.equal(noWal.code, 'WAL_OR_ATTESTATION_REQUIRED');
            assert.equal(noAtt.code, 'WAL_OR_ATTESTATION_REQUIRED');
            assert.equal(ok.ok, true);
            assert.deepEqual(c.caps, {root: 3, child: 6, parked: 1, total: 10});
            assert.equal(HELPER_CAPACITY, 8);
            const c2 = new LaunchCoordinator();
            for (let i = 0; i < 3; i++) assert.equal(c2.reserve({runtimeId: `r${i}`, kind: 'root'}).ok, true);
            assert.equal(c2.reserve({runtimeId: 'r3', kind: 'root'}).ok, false);
            for (let i = 0; i < 6; i++) assert.equal(c2.reserve({runtimeId: `c${i}`, kind: 'child'}).ok, true);
            assert.equal(c2.reserve({runtimeId: 'c6', kind: 'child'}).ok, false);
            assert.equal(c2.reserve({runtimeId: 'p0', kind: 'parked'}).ok, true);
            assert.equal(c2.reserve({runtimeId: 'p1', kind: 'parked'}).ok, false);
            return {noWal: noWal.code, noAttestation: noAtt.code, caps: c.caps, helperCap: HELPER_CAPACITY};
        },
    });
});

test('process_launch_integration_AUTO-06 control lock deadline keeps holder and blocks late launch', async () => {
    await recordCase(cases, {
        id: 'process_launch_integration_AUTO-06',
        expected: 'busy holder gets bounded pending timeout without release; aborted acquisition never launches',
        method: 'waitForControlLockAndLaunch with fake busy lock provider and abort flag',
        source: source(),
        run() {
            let releaseCalls = 0;
            const busyProvider = {
                openControlLock() {
                    throw Object.assign(new Error('busy'), {code: 'RESOURCE_BUSY'});
                },
            };
            const busy = waitForControlLockAndLaunch({lockProvider: busyProvider, lockPath: 'x', acquireWaitMs: 30, launch: () => 'should-not'});
            assert.equal(busy.code, 'PROVIDER_CONTROL_BUSY');
            assert.equal(busy.pending, true);
            assert.equal(busy.launched, false);
            assert.equal(busy.holderRetained, true);
            assert.equal(busy.releasedForeignHolder, false);
            const acquiredProvider = {
                openControlLock() {
                    return {
                        release() {
                            releaseCalls += 1;
                        },
                    };
                },
            };
            let launched = false;
            let late = null;
            const cancelled = waitForControlLockAndLaunch({
                lockProvider: acquiredProvider,
                lockPath: 'x',
                acquireWaitMs: 50,
                signalAborted: true,
                launch: () => {
                    launched = true;
                },
                onLateAdmission: (info) => {
                    late = info;
                },
            });
            assert.equal(cancelled.ok, false);
            assert.equal(cancelled.code, 'CANCELLED_BEFORE_ADMISSION');
            assert.equal(launched, false);
            assert.equal(releaseCalls, 1);
            return {busy: busy.code, pending: true, holderRetained: true, cancelled: cancelled.code, launched: false, ownLockReleased: releaseCalls === 1, late};
        },
    });
});

after(() => {
    let cleanup = true;
    try {
        cleanup = isolation.cleanup();
    } catch {
        cleanup = false;
    }
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 6 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
