import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
    CompletionStorage,
    PENDING_LIFECYCLE_OBLIGATION_BYTES,
    PROVIDER_SPOOL_BYTES,
    PROVIDER_SPOOL_RECORDS,
    RECOVERY_HEADROOM_BYTES,
} from '../../runtime/unified/services/receipt-storage.mjs';
import {openProviderControl} from '../../runtime/unified/services/provider-control.mjs';
import {getWinLocksProvider} from '../../runtime/unified/services/win-locks.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'win_receipt_storage_AUTO';
const STORAGE = 'runtime/unified/services/receipt-storage.mjs';
const PC = 'runtime/unified/services/provider-control.mjs';
const LOCK = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/win-receipt-storage.test.mjs';
const SOURCE_PATHS = [STORAGE, PC, LOCK, SELF];
const source = () => sourceOf([STORAGE, PC, LOCK, SELF]);
const isolation = createIsolatedRoot('win-receipt-storage-auto');
const cases = [];
const LOCK_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/unified/services/win-locks.mjs')).href;
let seq = 0;

function freshBase(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}

function openControl(base) {
    const result = openProviderControl({
        globalStorageDir: base,
        hostAuthority: 'host-storage',
        installBinding: 'install-storage',
        canonicalGuard: {status: 'fresh'},
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.control;
}

function lockProvider() {
    const loaded = getWinLocksProvider();
    assert.equal(loaded.ok, true);
    return loaded.provider;
}

function makeStorage(control, overrides = {}) {
    return new CompletionStorage({control, lockProvider: lockProvider(), ...overrides});
}

function receipt(guardianInstanceId, runtimeId, payload = 'ok') {
    return {
        schemaVersion: 1,
        receiptId: `receipt-${runtimeId}`,
        guardianInstanceId,
        runtimeId,
        proofClass: 'retained_original_job_handle',
        predicateId: 'ActiveProcessesZero',
        predicateVersion: 1,
        observedOutcome: 'clean',
        activeProcesses: 0,
        payload,
    };
}

function spawnLockHolder(control, delayMs) {
    const code = `
import {getWinLocksProvider} from ${JSON.stringify(LOCK_URL)};
const lock = getWinLocksProvider().provider.openControlLock(process.env.VC_LOCK_PATH, {create: false, expectedIdentity: JSON.parse(process.env.VC_LOCK_IDENTITY)});
console.log(JSON.stringify({ready: true}));
setTimeout(() => { lock.release(); process.exit(0); }, Number(process.env.VC_HOLD_MS));
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        env: {...process.env, VC_LOCK_PATH: control.lockPath, VC_LOCK_IDENTITY: JSON.stringify(control.controlLockIdentity), VC_HOLD_MS: String(delayMs)},
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('holder timeout')), 5000);
        child.stdout.on('data', (chunk) => {
            if (chunk.toString().includes('{')) {
                clearTimeout(timer);
                resolve();
            }
        });
        child.on('exit', (code) => {
            if (code !== 0) reject(new Error(`holder exit ${code}`));
        });
    });
    return {
        child,
        ready,
        waitExit: () =>
            new Promise((resolve) => {
                if (child.exitCode !== null) return resolve();
                child.once('exit', resolve);
            }),
    };
}

windowsTest('win_receipt_storage_AUTO-01 quota constants and non-double pending obligation accounting', async () => {
    await recordCase(cases, {
        id: 'win_receipt_storage_AUTO-01',
        expected: '64 MiB/4096, 1 MiB headroom, 100 KiB obligation limit; rewriting claim does not double charge',
        method: 'limit inspection, claim rewrite/settle usage and obligation overflow',
        source: source(),
        run() {
            const control = openControl(freshBase('q'));
            const storage = makeStorage(control);
            assert.deepEqual(
                [storage.limits.quotaBytes, storage.limits.quotaRecords, storage.limits.recoveryHeadroomBytes, storage.limits.pendingLifecycleObligationLimitBytes],
                [64 * 1024 * 1024, 4096, 1024 * 1024, 100 * 1024],
            );
            const small = makeStorage(control, {quotaBytes: 900, quotaRecords: 50, recoveryHeadroomBytes: 200, pendingLifecycleObligationLimitBytes: 300});
            const claim = {schemaVersion: 1, runtimeId: 'c1', stage: 'reserved'};
            assert.equal(small.writeClaim(claim).ok, true);
            const used1 = small.usage().usedBytes;
            assert.equal(small.writeClaim(claim).ok, true);
            assert.equal(small.usage().usedBytes, used1);
            assert.equal(small.settleClaim('c1', {predicateId: 'ActiveProcessesZero'}).ok, true);
            assert.equal(small.usage().pendingClaimBytes, 0);
            const tooBig = small.writeClaim({schemaVersion: 1, runtimeId: 'c2', stage: 'active', padding: 'x'.repeat(320)});
            assert.equal(tooBig.error.code, 'PENDING_OBLIGATION_LIMIT');
            return {constants: [PROVIDER_SPOOL_BYTES, PROVIDER_SPOOL_RECORDS, RECOVERY_HEADROOM_BYTES, PENDING_LIFECYCLE_OBLIGATION_BYTES], rewriteNotChargedTwice: true, obligationOverflow: tooBig.error.code};
        },
    });
});

windowsTest('win_receipt_storage_AUTO-02 immutable publish is exact-byte/no-overwrite/no temp leftovers independent of JSON', async () => {
    await recordCase(cases, {
        id: 'win_receipt_storage_AUTO-02',
        expected: 'same raw bytes idempotent, different raw bytes conflict, target exact bytes preserved and temp cleaned',
        method: 'raw invalid-JSON bytes publish/same/conflict and directory inspection',
        source: source(),
        run() {
            const control = openControl(freshBase('imm'));
            const storage = makeStorage(control);
            const bytes = Buffer.from('not-json\n', 'utf8');
            const first = storage.publishReceipt({guardianInstanceId: 'g1', runtimeId: 'r1', bytes});
            assert.equal(first.value.created, true);
            const same = storage.publishReceipt({guardianInstanceId: 'g1', runtimeId: 'r1', bytes});
            assert.equal(same.value.existing, true);
            const conflict = storage.publishReceipt({guardianInstanceId: 'g1', runtimeId: 'r1', bytes: Buffer.from('other\n')});
            assert.equal(conflict.ok, false);
            assert.equal(conflict.error.code, 'RECEIPT_CONFLICT');
            const target = path.join(control.rootDir, 'receipts', 'g1', 'r1.json');
            assert.ok(readFileSync(target).equals(bytes));
            assert.deepEqual(readdirSync(path.join(control.rootDir, 'receipts', 'g1')), ['r1.json']);
            return {sameIdempotent: true, conflict: conflict.error.code, exactBytes: true, tempFiles: 0, parsedJson: false};
        },
    });
});

windowsTest('win_receipt_storage_AUTO-03 slow lock holder produces bounded busy/pending and no late admission', async () => {
    await recordCase(cases, {
        id: 'win_receipt_storage_AUTO-03',
        expected: 'contender waits for lock settlement then succeeds; timed-out late acquisition creates no record',
        method: 'child process hold/release control lock with storage timeout paths',
        source: source(),
        async run() {
            const control = openControl(freshBase('lock'));
            const storage = makeStorage(control, {controlLockWaitMs: 100});
            const holder1 = spawnLockHolder(control, 240);
            await holder1.ready;
            const started = Date.now();
            const ok = storage.publishReceipt({guardianInstanceId: 'g-lock', runtimeId: 'ok-1', receipt: receipt('g-lock', 'ok-1')}, {timeoutMs: 1200});
            const waitedMs = Date.now() - started;
            assert.equal(ok.ok, true);
            assert.ok(waitedMs >= 150);
            await holder1.waitExit();
            const holder2 = spawnLockHolder(control, 380);
            await holder2.ready;
            const busy = storage.publishReceipt({guardianInstanceId: 'g-lock', runtimeId: 'late-1', receipt: receipt('g-lock', 'late-1')}, {timeoutMs: 70});
            assert.equal(busy.ok, false);
            assert.equal(busy.error.code, 'PROVIDER_CONTROL_BUSY');
            assert.equal(busy.error.pending, true);
            await holder2.waitExit();
            assert.equal(existsSync(path.join(control.rootDir, 'receipts', 'g-lock', 'late-1.json')), false);
            return {waitedMs, busyCode: busy.error.code, pending: true, lateFileCreated: false};
        },
    });
});

windowsTest('win_receipt_storage_AUTO-04 ACK works without helper; unacked receipt and UNKNOWN claim survive GC', async () => {
    await recordCase(cases, {
        id: 'win_receipt_storage_AUTO-04',
        expected: 'ACK publish requires no helper; GC retains unacked receipts and unknown claims, removes acked receipts',
        method: 'publish receipt/ack/claim, GC retained/removed assertions',
        source: source(),
        run() {
            const control = openControl(freshBase('gc'));
            const storage = makeStorage(control);
            storage.publishReceipt({guardianInstanceId: 'g-dead', runtimeId: 'r-ack', receipt: {...receipt('g-dead', 'r-ack'), receiptId: 'receipt-r-ack'}});
            storage.writeClaim({schemaVersion: 1, runtimeId: 'claim-unknown', stage: 'unknown'});
            const unacked = storage.gc();
            assert.equal(unacked.value.retainedUnacked.length, 1);
            assert.ok(unacked.value.retainedUnknownClaims.includes('claim-unknown'));
            const ackResult = storage.publishAck('receipt-r-ack', {schemaVersion: 1, receiptId: 'receipt-r-ack', acceptedByEhInstanceId: 'eh'});
            assert.equal(ackResult.value.helperRequired, false);
            assert.deepEqual(storage.readAck('receipt-r-ack'), {schemaVersion: 1, receiptId: 'receipt-r-ack', acceptedByEhInstanceId: 'eh'});
            const acked = storage.gc();
            assert.equal(acked.value.removedReceipts.includes('receipt-r-ack'), true);
            assert.equal(acked.value.removedAcks.includes('receipt-r-ack'), true);
            return {ackWithoutHelper: true, unackedRetained: true, unknownClaimRetained: true, ackedRemoved: true};
        },
    });
});

windowsTest('win_receipt_storage_AUTO-05 advisory hint is non-authoritative; lock recheck decides admission', async () => {
    await recordCase(cases, {
        id: 'win_receipt_storage_AUTO-05',
        expected: 'hint reports known_full without authority; admission rechecks under lock and other quota instance can still accept',
        method: 'advisory hint state versus actual publish recheck outcomes',
        source: source(),
        run() {
            const control = openControl(freshBase('adv'));
            const rec1 = receipt('g-q', 'q-1', 'x'.repeat(200));
            const quota = Buffer.byteLength(`${JSON.stringify(rec1)}\n`, 'utf8') + 150;
            const storage = makeStorage(control, {quotaBytes: quota, quotaRecords: 50, recoveryHeadroomBytes: 150});
            assert.equal(storage.advisoryQuotaHint().state, 'ok');
            assert.equal(storage.advisoryQuotaHint().authoritative, false);
            const first = storage.publishReceipt({guardianInstanceId: 'g-q', runtimeId: 'q-1', receipt: rec1});
            assert.equal(first.ok, true);
            assert.equal(first.value.authoritativeRecheck, true);
            const hint = storage.advisoryQuotaHint();
            assert.equal(hint.state, 'known_full');
            assert.equal(hint.authoritative, false);
            const rejected = storage.publishReceipt({guardianInstanceId: 'g-q', runtimeId: 'q-2', receipt: receipt('g-q', 'q-2')});
            assert.equal(rejected.ok, false);
            assert.equal(rejected.error.code, 'QUOTA_BYTES_FULL');
            const roomy = makeStorage(control, {quotaBytes: 4096, quotaRecords: 50, recoveryHeadroomBytes: 150});
            assert.equal(roomy.publishReceipt({guardianInstanceId: 'g-q', runtimeId: 'q-3', receipt: receipt('g-q', 'q-3')}).ok, true);
            return {hintState: hint.state, hintAuthoritative: false, recheckRejected: rejected.error.code, roomyAccepted: true};
        },
    });
});

windowsTest('win_receipt_storage_AUTO-06 admitted settlement closes obligations but receipt still needs ACK', async () => {
    await recordCase(cases, {
        id: 'win_receipt_storage_AUTO-06',
        expected: 'settled claim releases pending obligation; receipt remains until explicit ACK then GC removes it',
        method: 'claim settlement usage delta and GC before/after ACK',
        source: source(),
        run() {
            const control = openControl(freshBase('set'));
            const storage = makeStorage(control);
            storage.writeClaim({schemaVersion: 1, runtimeId: 'r-set', stage: 'active'});
            assert.ok(storage.usage().pendingClaimBytes > 0);
            storage.publishReceipt({guardianInstanceId: 'g-s', runtimeId: 'r-set', receipt: {...receipt('g-s', 'r-set'), receiptId: 'receipt-r-set'}});
            assert.equal(storage.settleClaim('r-set', {proofClass: 'retained_original_job_handle', predicateId: 'ActiveProcessesZero', settlementRef: 'ref'}).ok, true);
            assert.equal(storage.usage().pendingClaimBytes, 0);
            const beforeAck = storage.gc();
            assert.equal(beforeAck.value.retainedUnacked.length, 1);
            storage.publishAck('receipt-r-set', {schemaVersion: 1, receiptId: 'receipt-r-set', acceptedByEhInstanceId: 'eh'});
            const afterAck = storage.gc();
            assert.equal(afterAck.value.removedReceipts.includes('receipt-r-set'), true);
            return {obligationClosed: true, receiptNeededAck: true, removedAfterAck: true};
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
    if (process.platform !== 'win32') return;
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
