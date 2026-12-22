import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdirSync, mkdtempSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {HELPER_CAPACITY, LaunchCoordinator, waitForControlLockAndLaunch} from '../../../runtime/unified/core/launch.mjs';
import {getWinLocksProvider} from '../../../runtime/unified/services/win-locks.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'process_launch_integration';
const IDS = ['process_launch_integration-01', 'process_launch_integration-02', 'process_launch_integration-03', 'process_launch_integration-04', 'process_launch_integration-05', 'process_launch_integration-06'];
const MODULE = 'runtime/unified/core/launch.mjs';
const LOCK = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/acceptance/process-launch-integration.mjs';
const SOURCE_PATHS = [MODULE, LOCK, SELF];
const isolation = createIsolatedRoot('process-launch-integration');
const sourceFor = (id) => ({...sourceOf([MODULE, LOCK]), id});
const LOCK_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/services/win-locks.mjs')).href;
let seq = 0;
function spawnLockHolder(lockPath, holdMs) {
    const code = `
import {getWinLocksProvider} from ${JSON.stringify(LOCK_URL)};
const lock = getWinLocksProvider().provider.openControlLock(process.env.VC_LOCK_PATH, {create: true});
console.log(JSON.stringify({ready: true, identity: lock.identity}));
setTimeout(() => { lock.release(); process.exit(0); }, Number(process.env.VC_HOLD_MS));
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        env: {...process.env, VC_LOCK_PATH: lockPath, VC_HOLD_MS: String(holdMs)},
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    let out = '';
    let stderr = '';
    child.stderr.on('data', (c) => {
        stderr += c.toString();
    });
    const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`holder timeout ${stderr.slice(0, 200)}`)), 5000);
        child.stdout.on('data', (chunk) => {
            out += chunk.toString();
            const line = out.split(/\r?\n/).find((l) => l.startsWith('{'));
            if (line) {
                clearTimeout(timer);
                resolve(JSON.parse(line));
            }
        });
        child.on('exit', (code) => {
            if (!out.includes('{')) reject(new Error(`holder exit ${code}`));
        });
    });
    return {child, ready, waitExit: () => new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', resolve);
    })};
}

const caseSpecs = [
    {
        id: 'process_launch_integration-01',
        expected: 'two sessions contending for the last EH root slot are serialized by one EH-wide reservation table',
        method: 'LaunchCoordinator reserve attempts from two sessions at root cap',
        source: sourceFor('process_launch_integration-01'),
        run() {
            const coordinator = new LaunchCoordinator();
            for (let i = 0; i < 3; i++) assert.equal(coordinator.reserve({runtimeId: `root-${i}`, kind: 'root', sessionId: `s-${i}`}).ok, true);
            const first = coordinator.reserve({runtimeId: 'last-claim-a', kind: 'root', sessionId: 'session-A'});
            const second = coordinator.reserve({runtimeId: 'last-claim-b', kind: 'root', sessionId: 'session-B'});
            assert.equal(first.ok, false);
            assert.equal(second.ok, false);
            assert.equal(first.counts.total, 3);
            assert.equal(second.code, 'CAPACITY_WAITING');
            const released = coordinator.releaseReservation('root-0');
            assert.equal(released.released, true);
            const one = coordinator.reserve({runtimeId: 'last-claim-a', kind: 'root', sessionId: 'session-A'});
            const other = coordinator.reserve({runtimeId: 'last-claim-b', kind: 'root', sessionId: 'session-B'});
            assert.equal(one.ok, true);
            assert.equal(other.ok, false);
            assert.equal([one, other].filter((r) => r.ok).length, 1);
            return {rootsHeld: 3, bothRejectedAtCap: true, afterReleaseExactlyOneAdmitted: true, sharedEhWide: true};
        },
    },
    {
        id: 'process_launch_integration-02',
        expected: 'known-full input/job stays queued without reserve/abort or busy-loop; refresh is coalesced',
        method: 'attemptLaunch with advisory known_full hint and refresh coalescing calls',
        source: sourceFor('process_launch_integration-02'),
        run() {
            const coordinator = new LaunchCoordinator();
            const result = coordinator.attemptLaunch({runtimeId: 'queued-input', kind: 'root', advisoryHint: {state: 'known_full', authoritative: false}});
            assert.equal(result.ok, false);
            assert.equal(result.status, 'queued_waiting_capacity');
            assert.equal(result.queued, true);
            assert.equal(result.abort, false);
            assert.equal(result.reservationCreated, false);
            assert.equal(coordinator.listReservations().length, 0);
            assert.equal(result.refresh.coalesced, false);
            const coalesced = coordinator.refresh();
            assert.equal(coalesced.coalesced, true);
            assert.equal(coalesced.inFlight, false);
            return {status: result.status, queued: true, reservationCreated: false, abort: false, refreshCoalescedOnSecond: true};
        },
    },
    {
        id: 'process_launch_integration-03',
        expected: 'stale-pass hint compensates via authoritative reserve without fallback or input loss',
        method: 'attemptLaunch with ok advisory hint while root cap is full',
        source: sourceFor('process_launch_integration-03'),
        run() {
            const coordinator = new LaunchCoordinator();
            for (let i = 0; i < 3; i++) coordinator.reserve({runtimeId: `held-${i}`, kind: 'root'});
            const result = coordinator.attemptLaunch({runtimeId: 'stale-input', kind: 'root', advisoryHint: {state: 'ok', authoritative: false}});
            assert.equal(result.ok, false);
            assert.equal(result.reason, 'STALE_HINT_COMPENSATION');
            assert.equal(result.staleHintCompensated, true);
            assert.equal(result.fallbackEngineUsed, false);
            assert.equal(result.inputPreserved, true);
            assert.equal(result.reservationCreated, false);
            return {reason: result.reason, staleCompensated: true, fallback: false, inputPreserved: true};
        },
    },
    {
        id: 'process_launch_integration-04',
        expected: 'crash at each reserve/claim/create/admission boundary preserves ownership state without guessing',
        method: 'attemptLaunch fault hooks at before/after reserve/claim/create/admission',
        source: sourceFor('process_launch_integration-04'),
        run() {
            const results = [];
            for (const phase of ['beforeReserve', 'afterReserve', 'afterClaim', 'afterCreate', 'afterAdmission']) {
                const coordinator = new LaunchCoordinator();
                const hookName = phase;
                let result;
                const hooks = {};
                hooks[hookName] = () => {
                    throw Object.assign(new Error(`crash ${phase}`), {phase});
                };
                result = coordinator.attemptLaunch({runtimeId: `rt-${phase}`, kind: 'root', hooks});
                assert.equal(result.ok, false);
                assert.equal(result.code, `CRASH_AT_${phase.toUpperCase()}`);
                assert.equal(result.ownershipPreserved, true);
                assert.equal(result.inputPreserved, true);
                const reservations = coordinator.listReservations();
                assert.equal(reservations.length, phase === 'beforeReserve' ? 0 : 1);
                results.push({phase, ownershipPreserved: true, reservationHeld: result.reservationHeld, providerClaimHeld: result.providerClaimHeld, settlementRequired: result.settlementRequired});
            }
            return {phases: results};
        },
    },
    {
        id: 'process_launch_integration-05',
        expected: 'no tool-capable execution before durable WAL/attestation; runtime caps 3+6+1/total10 are separate from helper cap8',
        method: 'attemptLaunch missing WAL/attestation refusals and cap saturation checks',
        source: sourceFor('process_launch_integration-05'),
        run() {
            const coordinator = new LaunchCoordinator();
            const noWal = coordinator.attemptLaunch({runtimeId: 'no-wal', kind: 'root', toolCapable: true, walFlushed: false, attestation: {complete: true}, hooks: {afterClaim() {}}});
            assert.equal(noWal.ok, false);
            assert.equal(noWal.code, 'WAL_OR_ATTESTATION_REQUIRED');
            assert.equal(noWal.executionStarted, false);
            const noAttest = coordinator.attemptLaunch({runtimeId: 'no-att', kind: 'root', toolCapable: true, walFlushed: true, attestation: {complete: false}, hooks: {afterClaim() {}}});
            assert.equal(noAttest.code, 'WAL_OR_ATTESTATION_REQUIRED');
            const accepted = coordinator.attemptLaunch({runtimeId: 'ok-tool', kind: 'root', toolCapable: true, walFlushed: true, attestation: {complete: true}});
            assert.equal(accepted.ok, true);
            assert.equal(accepted.toolCapable, true);
            const caps = coordinator.caps;
            assert.deepEqual(caps, {root: 3, child: 6, parked: 1, total: 10});
            assert.equal(HELPER_CAPACITY, 8);
            assert.notEqual(caps.root, HELPER_CAPACITY);
            const c2 = new LaunchCoordinator();
            for (let i = 0; i < 3; i++) assert.equal(c2.reserve({runtimeId: `r${i}`, kind: 'root'}).ok, true);
            assert.equal(c2.reserve({runtimeId: 'r4', kind: 'root'}).ok, false);
            for (let i = 0; i < 6; i++) assert.equal(c2.reserve({runtimeId: `c${i}`, kind: 'child'}).ok, true);
            assert.equal(c2.reserve({runtimeId: 'c7', kind: 'child'}).ok, false);
            assert.equal(c2.reserve({runtimeId: 'p1', kind: 'parked'}).ok, true);
            assert.equal(c2.reserve({runtimeId: 'p2', kind: 'parked'}).ok, false);
            assert.equal(c2.reserve({runtimeId: 'extra', kind: 'child'}).ok, false);
            return {noWal: noWal.code, noAttestation: noAttest.code, acceptedToolRun: true, runtimeCaps: caps, helperCap: HELPER_CAPACITY, parkedSecondRejected: true, totalAtTen: true};
        },
    },
    {
        id: 'process_launch_integration-06',
        expected: 'control lock deadline does not release pending I/O holder and late acquisition after cancel does not launch',
        method: 'real child holding control lock, bounded wait timeout and cancelled late acquisition probe',
        source: sourceFor('process_launch_integration-06'),
        async run() {
            const dir = path.join(isolation.root, `lock-${++seq}`);
            mkdirSync(dir, {recursive: true});
            const lockPath = path.join(dir, 'control.lock');
            const holder = spawnLockHolder(lockPath, 420);
            const ready = await holder.ready;
            const lp = getWinLocksProvider().provider;
            const busy = waitForControlLockAndLaunch({
                lockProvider: lp,
                lockPath,
                expectedIdentity: ready.identity,
                acquireWaitMs: 80,
                launch: () => {
                    throw new Error('must not launch');
                },
            });
            assert.equal(busy.ok, false);
            assert.equal(busy.code, 'PROVIDER_CONTROL_BUSY');
            assert.equal(busy.pending, true);
            assert.equal(busy.launched, false);
            assert.equal(busy.holderRetained, true);
            assert.equal(busy.releasedForeignHolder, false);
            await holder.waitExit();
            // Late acquisition after cancellation closes own lock without admitting launch.
            const holder2 = spawnLockHolder(lockPath, 120);
            const ready2 = await holder2.ready;
            let lateNoted = null;
            const late = waitForControlLockAndLaunch({
                lockProvider: lp,
                lockPath,
                expectedIdentity: ready2.identity,
                acquireWaitMs: 1000,
                signalAborted: true,
                launch: () => {
                    throw new Error('must not launch late');
                },
                onLateAdmission: (info) => {
                    lateNoted = info;
                },
            });
            assert.equal(late.ok, false);
            assert.equal(late.code, 'CANCELLED_BEFORE_ADMISSION');
            assert.equal(late.launched, false);
            await holder2.waitExit();
            const freeLock = lp.openControlLock(lockPath, {create: false, expectedIdentity: ready2.identity});
            freeLock.release();
            return {busyCode: busy.code, pending: busy.pending, holderRetained: true, foreignReleased: false, lateCancelled: late.code, lateLaunched: false, lateAcquiredNoted: lateNoted};
        },
    },
];
for (const spec of caseSpecs) spec.source = {...sourceOf([MODULE, LOCK]), id: spec.id};
if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`process-launch-integration --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    for (const spec of caseSpecs) spec.method = 'launch coordinator / real lock probe';
    await runAcceptance({
        task: TASK,
        caseSpecs,
        identity: identitySources(SOURCE_PATHS),
        isolationFactory() {
            return {
                root: isolation.root,
                before: {platform: process.platform, arch: process.arch},
                cleanup() {
                    return isolation.cleanup();
                },
                after() {
                    return {};
                },
            };
        },
    });
}
