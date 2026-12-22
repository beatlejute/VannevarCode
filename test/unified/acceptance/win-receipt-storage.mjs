import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {
    CompletionStorage,
    PENDING_LIFECYCLE_OBLIGATION_BYTES,
    PROVIDER_SPOOL_BYTES,
    PROVIDER_SPOOL_RECORDS,
    RECOVERY_HEADROOM_BYTES,
} from '../../../runtime/unified/services/receipt-storage.mjs';
import {openProviderControl} from '../../../runtime/unified/services/provider-control.mjs';
import {getWinLocksProvider} from '../../../runtime/unified/services/win-locks.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'win_receipt_storage';
const IDS = [
    'win_receipt_storage-01',
    'win_receipt_storage-02',
    'win_receipt_storage-03',
    'win_receipt_storage-04',
    'win_receipt_storage-05',
    'win_receipt_storage-06',
];
const STORAGE = 'runtime/unified/services/receipt-storage.mjs';
const PC = 'runtime/unified/services/provider-control.mjs';
const LOCK = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/acceptance/win-receipt-storage.mjs';
const SOURCE_PATHS = [STORAGE, PC, LOCK, SELF];
const sourceFor = (id) => ({...sourceOf([STORAGE, PC, LOCK]), id});
const isolation = createIsolatedRoot('win-receipt-storage');
const LOCK_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/services/win-locks.mjs')).href;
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
    assert.equal(loaded.ok, true, JSON.stringify(loaded.error));
    return loaded.provider;
}

function makeStorage(control, overrides = {}) {
    return new CompletionStorage({control, lockProvider: lockProvider(), ...overrides});
}

function receipt(guardianInstanceId, runtimeId, payload) {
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
        payload: payload ?? 'ok',
    };
}

function spawnLockHolder(control, delayMs) {
    const code = `
import {getWinLocksProvider} from ${JSON.stringify(LOCK_URL)};
const loaded = getWinLocksProvider();
if (!loaded.ok) throw new Error(JSON.stringify(loaded.error));
const lock = loaded.provider.openControlLock(process.env.VC_LOCK_PATH, {create: false, expectedIdentity: JSON.parse(process.env.VC_LOCK_IDENTITY)});
console.log(JSON.stringify({ready: true}));
setTimeout(() => { lock.release(); process.exit(0); }, Number(process.env.VC_HOLD_MS));
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        env: {
            ...process.env,
            VC_LOCK_PATH: control.lockPath,
            VC_LOCK_IDENTITY: JSON.stringify(control.controlLockIdentity),
            VC_HOLD_MS: String(delayMs),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (c) => {
        stderr += c.toString();
    });
    const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`lock holder timeout: ${stderr.slice(0, 200)}`)), 5000);
        child.stdout.on('data', (chunk) => {
            if (chunk.toString().includes('{')) {
                clearTimeout(timer);
                resolve();
            }
        });
        child.on('exit', (code) => {
            if (!stderr && code !== 0) reject(new Error(`lock holder exited ${code}`));
        });
    });
    return {
        child,
        ready,
        waitExit() {
            return new Promise((resolve) => {
                if (child.exitCode !== null) return resolve();
                child.once('exit', resolve);
            });
        },
    };
}

const caseSpecs = [
    {
        id: 'win_receipt_storage-01',
        expected: 'default quota is 64 MiB/4096 with 1 MiB recovery headroom and 100 KiB pending obligations counted once',
        method: 'storage limit inspection, small-quota fill, pending claim rewrite/settle accounting',
        run() {
            const control = openControl(freshBase('quota'));
            const storage = makeStorage(control);
            assert.deepEqual(
                [storage.limits.quotaBytes, storage.limits.quotaRecords, storage.limits.recoveryHeadroomBytes, storage.limits.pendingLifecycleObligationLimitBytes],
                [PROVIDER_SPOOL_BYTES, PROVIDER_SPOOL_RECORDS, RECOVERY_HEADROOM_BYTES, PENDING_LIFECYCLE_OBLIGATION_BYTES],
            );
            assert.equal(PROVIDER_SPOOL_BYTES, 64 * 1024 * 1024);
            assert.equal(PROVIDER_SPOOL_RECORDS, 4096);
            assert.equal(RECOVERY_HEADROOM_BYTES, 1024 * 1024);
            assert.equal(PENDING_LIFECYCLE_OBLIGATION_BYTES, 100 * 1024);
            const small = makeStorage(control, {
                quotaBytes: 900,
                quotaRecords: 50,
                recoveryHeadroomBytes: 200,
                pendingLifecycleObligationLimitBytes: 300,
            });
            const claim = {schemaVersion: 1, runtimeId: 'claim-1', stage: 'reserved', owner: 'owner-1'};
            const first = small.writeClaim(claim);
            assert.equal(first.ok, true);
            const afterFirst = small.usage();
            assert.ok(afterFirst.pendingClaimBytes > 0);
            assert.equal(afterFirst.usedBytes, afterFirst.pendingClaimBytes);
            const second = small.writeClaim(claim);
            assert.equal(second.ok, true);
            const afterRewrite = small.usage();
            assert.equal(afterRewrite.usedBytes, afterFirst.usedBytes, 'same claim must not be double charged');
            const settled = small.settleClaim('claim-1', {proofClass: 'retained_original_job_handle', predicateId: 'ActiveProcessesZero'});
            assert.equal(settled.ok, true);
            const afterSettle = small.usage();
            assert.equal(afterSettle.pendingClaimBytes, 0);
            assert.equal(afterSettle.usedBytes, 0);
            const bigClaim = small.writeClaim({schemaVersion: 1, runtimeId: 'claim-big', stage: 'active', padding: 'x'.repeat(320)});
            assert.equal(bigClaim.ok, false);
            assert.equal(bigClaim.error.code, 'PENDING_OBLIGATION_LIMIT');
            return {
                defaults: storage.limits,
                pendingBytes: afterFirst.pendingClaimBytes,
                rewriteUsedBytesUnchanged: true,
                afterSettlePending: afterSettle.pendingClaimBytes,
                overObligation: bigClaim.error.code,
            };
        },
    },
    {
        id: 'win_receipt_storage-02',
        expected: 'immutable temp flush/no-overwrite/exact-bytes conflict is separate from JSON parse; no temp leftovers',
        method: 'raw-byte publish twice/conflict on invalid-JSON bytes and directory inspection',
        run() {
            const control = openControl(freshBase('immutable'));
            const storage = makeStorage(control);
            const bytes = Buffer.from('not-json-exact-bytes\n', 'utf8');
            const first = storage.publishReceipt({guardianInstanceId: 'guardian-1', runtimeId: 'raw-1', bytes});
            assert.equal(first.ok, true);
            assert.equal(first.value.created, true);
            const target = path.join(control.rootDir, 'receipts', 'guardian-1', 'raw-1.json');
            assert.ok(readFileSync(target).equals(bytes));
            const same = storage.publishReceipt({guardianInstanceId: 'guardian-1', runtimeId: 'raw-1', bytes});
            assert.equal(same.ok, true);
            assert.equal(same.value.existing, true);
            assert.equal(same.value.created, false);
            const conflict = storage.publishReceipt({
                guardianInstanceId: 'guardian-1',
                runtimeId: 'raw-1',
                bytes: Buffer.from('different-exact-bytes\n', 'utf8'),
            });
            assert.equal(conflict.ok, false);
            assert.equal(conflict.error.code, 'RECEIPT_CONFLICT');
            const dirEntries = readdirSync(path.join(control.rootDir, 'receipts', 'guardian-1'));
            assert.deepEqual(dirEntries, ['raw-1.json'], 'no temp files left after publish/conflict');
            assert.ok(readFileSync(target).equals(bytes));
            const objectPublish = storage.publishReceipt({
                guardianInstanceId: 'guardian-2',
                runtimeId: 'obj-1',
                receipt: receipt('guardian-2', 'obj-1'),
            });
            assert.equal(objectPublish.ok, true);
            return {
                firstCreated: first.value.created,
                sameIdempotent: same.value.existing,
                conflictCode: conflict.error.code,
                tempFilesLeft: 0,
                exactBytesPreserved: true,
                jsonParseNotRequiredForConflict: true,
            };
        },
    },
    {
        id: 'win_receipt_storage-03',
        expected: 'slow holder keeps lock until settlement; contender gets bounded busy/pending and late acquisition creates no record',
        method: 'real child process holding control lock, publish wait success and timeout with target absence check',
        async run() {
            const control = openControl(freshBase('slow'));
            const storage = makeStorage(control, {controlLockWaitMs: 150});
            const holder1 = spawnLockHolder(control, 260);
            await holder1.ready;
            const started = Date.now();
            const waited = storage.publishReceipt(
                {guardianInstanceId: 'guardian-slow', runtimeId: 'slow-ok', receipt: receipt('guardian-slow', 'slow-ok')},
                {timeoutMs: 1200},
            );
            const waitedMs = Date.now() - started;
            assert.equal(waited.ok, true, JSON.stringify(waited.error));
            assert.ok(waitedMs >= 180, `publish must wait for lock settlement, waited ${waitedMs}`);
            assert.ok(waited.value.authoritativeRecheck === true);
            await holder1.waitExit();
            const holder2 = spawnLockHolder(control, 420);
            await holder2.ready;
            const busy = storage.publishReceipt(
                {guardianInstanceId: 'guardian-slow', runtimeId: 'slow-timeout', receipt: receipt('guardian-slow', 'slow-timeout')},
                {timeoutMs: 80},
            );
            assert.equal(busy.ok, false);
            assert.equal(busy.error.code, 'PROVIDER_CONTROL_BUSY');
            assert.equal(busy.error.pending, true);
            await holder2.waitExit();
            const lateTarget = path.join(control.rootDir, 'receipts', 'guardian-slow', 'slow-timeout.json');
            assert.equal(existsSync(lateTarget), false, 'late acquisition after bounded wait must not admit record');
            return {
                waitedPublishMs: waitedMs,
                waitedPublisher: waited.value.authoritativeRecheck,
                busyCode: busy.error.code,
                busyPending: busy.error.pending,
                lateRecordCreated: false,
            };
        },
    },
    {
        id: 'win_receipt_storage-04',
        expected: 'ACK is available after helper exit; unacked receipts and UNKNOWN claims are never GC',
        method: 'receipt publish/ack without helper, GC retained/removed observations and unknown claim retention',
        run() {
            const control = openControl(freshBase('ack-gc'));
            const storage = makeStorage(control);
            const published = storage.publishReceipt({
                guardianInstanceId: 'guardian-dead',
                runtimeId: 'rt-ack',
                receipt: receipt('guardian-dead', 'rt-ack'),
            });
            assert.equal(published.ok, true);
            const receiptId = 'receipt-rt-ack';
            const ack = {schemaVersion: 1, receiptId, acceptedByEhInstanceId: 'eh-1'};
            const ackResult = storage.publishAck(receiptId, ack);
            assert.equal(ackResult.ok, true);
            assert.equal(ackResult.value.helperRequired, false);
            assert.deepEqual(storage.readAck(receiptId), ack);
            storage.writeClaim({schemaVersion: 1, runtimeId: 'claim-unknown', stage: 'unknown'});
            const firstGc = storage.gc();
            assert.equal(firstGc.ok, true);
            assert.equal(firstGc.value.retainedUnknownClaims.includes('claim-unknown'), true);
            assert.equal(firstGc.value.removedReceipts.includes(receiptId), true);
            assert.equal(firstGc.value.removedAcks.includes(receiptId), true);
            // A second unacked receipt must survive GC.
            storage.publishReceipt({guardianInstanceId: 'guardian-dead', runtimeId: 'rt-unacked', receipt: {...receipt('guardian-dead', 'rt-unacked'), receiptId: 'receipt-rt-unacked'}});
            const secondGc = storage.gc();
            assert.equal(secondGc.ok, true);
            assert.equal(secondGc.value.retainedUnacked.some((name) => name.includes('rt-unacked')), true);
            assert.equal(existsSync(path.join(control.rootDir, 'receipts', 'guardian-dead', 'rt-unacked.json')), true);
            return {
                ackAfterHelperExit: true,
                unknownClaimRetained: true,
                ackedReceiptRemoved: true,
                unackedReceiptsRetained: secondGc.value.retainedUnacked.length,
            };
        },
    },
    {
        id: 'win_receipt_storage-05',
        expected: 'known-full advisory hint is not authority; admission uses authoritative lock recheck',
        method: 'advisory hint state and real publish recheck success/quota rejection comparisons',
        run() {
            const control = openControl(freshBase('advisory'));
            const rec1 = receipt('guardian-q', 'q-1', 'x'.repeat(300));
            const firstBytes = Buffer.byteLength(`${JSON.stringify(rec1)}\n`, 'utf8');
            const quota = firstBytes + 150;
            const storage = makeStorage(control, {quotaBytes: quota, quotaRecords: 50, recoveryHeadroomBytes: 150});
            const emptyHint = storage.advisoryQuotaHint();
            assert.equal(emptyHint.authoritative, false);
            assert.equal(emptyHint.state, 'ok');
            const first = storage.publishReceipt({
                guardianInstanceId: 'guardian-q',
                runtimeId: 'q-1',
                receipt: rec1,
            });
            assert.equal(first.ok, true);
            const fullHint = storage.advisoryQuotaHint();
            assert.equal(fullHint.authoritative, false);
            assert.equal(fullHint.state, 'known_full');
            const rejected = storage.publishReceipt({
                guardianInstanceId: 'guardian-q',
                runtimeId: 'q-2',
                receipt: receipt('guardian-q', 'q-2', 'y'.repeat(100)),
            });
            assert.equal(rejected.ok, false);
            assert.equal(rejected.error.code, 'QUOTA_BYTES_FULL');
            assert.equal(rejected.error.pending, false);
            // An instance with room succeeds even though another instance's hint was known-full.
            const roomy = makeStorage(control, {quotaBytes: 4096, quotaRecords: 50, recoveryHeadroomBytes: 150});
            const accepted = roomy.publishReceipt({
                guardianInstanceId: 'guardian-q',
                runtimeId: 'q-3',
                receipt: receipt('guardian-q', 'q-3'),
            });
            assert.equal(accepted.ok, true);
            assert.equal(accepted.value.authoritativeRecheck, true);
            return {
                emptyHint: emptyHint.state,
                fullHint: fullHint.state,
                hintAuthoritative: fullHint.authoritative,
                firstAuthoritativeRecheck: first.value.authoritativeRecheck,
                recheckRejected: rejected.error.code,
                roomyAccepted: accepted.ok,
            };
        },
    },
    {
        id: 'win_receipt_storage-06',
        expected: 'admitted proof settlement closes lifecycle obligations while receipt still requires normal ACK',
        method: 'pending claim settlement accounting, GC receipt retention until ACK',
        run() {
            const control = openControl(freshBase('settle'));
            const storage = makeStorage(control);
            storage.writeClaim({schemaVersion: 1, runtimeId: 'rt-settle', stage: 'active', ownerEhInstanceId: 'owner-1'});
            const before = storage.usage();
            assert.ok(before.pendingClaimBytes > 0);
            storage.publishReceipt({
                guardianInstanceId: 'guardian-s',
                runtimeId: 'rt-settle',
                receipt: {...receipt('guardian-s', 'rt-settle'), receiptId: 'receipt-rt-settle'},
            });
            const settled = storage.settleClaim('rt-settle', {
                proofClass: 'retained_original_job_handle',
                predicateId: 'ActiveProcessesZero',
                predicateVersion: 1,
                settlementRef: 'durable-completion-ref',
            });
            assert.equal(settled.ok, true);
            const afterSettle = storage.usage();
            assert.equal(afterSettle.pendingClaimBytes, 0);
            const gcUnacked = storage.gc();
            assert.equal(gcUnacked.ok, true);
            assert.equal(gcUnacked.value.retainedUnacked.some((name) => name.includes('rt-settle')), true);
            assert.equal(storage.readClaim('rt-settle'), null, 'settled claim removed by GC');
            const ack = {schemaVersion: 1, receiptId: 'receipt-rt-settle', acceptedByEhInstanceId: 'eh-2'};
            storage.publishAck('receipt-rt-settle', ack);
            const gcAcked = storage.gc();
            assert.equal(gcAcked.ok, true);
            assert.equal(gcAcked.value.removedReceipts.includes('receipt-rt-settle'), true);
            assert.deepEqual(gcAcked.value.retainedUnacked, []);
            return {
                pendingBefore: before.pendingClaimBytes,
                pendingAfterSettle: afterSettle.pendingClaimBytes,
                receiptNeededAck: true,
                removedAfterAck: true,
            };
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`win-receipt-storage --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    // Every case spec must carry its source ref.
    for (const spec of caseSpecs) spec.source = {...sourceOf([STORAGE, PC, LOCK, SELF]), id: spec.id};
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
