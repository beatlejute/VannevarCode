import {existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {openSessionStore} from '../../../runtime/unified/core/store.mjs';
import {
    RecoveryCoordinator,
    TransactionError,
    recoverSessionState,
    retryWindowsFileOperation,
    salvageVerifiedPrefixToBranch,
} from '../../../runtime/unified/core/transactions.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'store_transactions';
const IDS = [
    'store_transactions-01',
    'store_transactions-02',
    'store_transactions-03',
    'store_transactions-04',
    'store_transactions-05',
];
const TX = 'runtime/unified/core/transactions.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const JOURNAL = 'runtime/unified/core/journal.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/acceptance/store-transactions.mjs';
const SOURCE_PATHS = [TX, STORE, JOURNAL, CONTRACTS, SELF];
const sourceFor = (id) => ({...sourceOf([TX, STORE, JOURNAL, CONTRACTS]), id});
const isolation = createIsolatedRoot('store-transactions');
let seq = 0;

function freshRoot() {
    const root = path.join(isolation.root, `root-${++seq}`);
    mkdirSync(root, {recursive: true});
    return root;
}

function message(text) {
    return {
        type: 'message',
        purpose: 'user',
        visibility: 'conversation',
        contentPolicy: 'original',
        payload: {text},
        correlationId: `corr-${text}-${Math.random().toString(16).slice(2)}`,
    };
}

function sessionDir(root, scope, session) {
    return path.join(root, 'scopes', scope, 'sessions', session);
}

const caseSpecs = [
    {
        id: 'store_transactions-01',
        expected: 'crash/ENOSPC/EACCES/EIO/flush failures at durability boundaries are typed, stop retry and do not publish in-memory success',
        method: 'store writer fault hooks at write/sync boundaries, new-session creation failure and truncated-tail crash reopen',
        async run() {
            const observed = {};
            // New session creation failure at the first write boundary.
            const createRoot = freshRoot();
            const createFail = await openSessionStore({
                root: createRoot,
                workspaceScopeId: 'scope-create',
                logicalSessionId: 'session-create',
                writable: true,
                writerHooks: {
                    beforeWrite() {
                        const error = new Error('enospc on creation frame');
                        error.code = 'ENOSPC';
                        throw error;
                    },
                },
            });
            assert.equal(createFail.ok, false);
            assert.equal(createFail.error.code, 'WRITE_FAILED');
            const createDir = sessionDir(createRoot, 'scope-create', 'session-create');
            assert.equal(existsSync(path.join(createDir, 'meta.json')), false);
            assert.equal(existsSync(path.join(createDir, '0000000000.vcj')), false);
            observed.creationFailure = {code: createFail.error.code, metaExists: false, chunkExists: false};

            for (const [phase, code] of [
                ['beforeWrite', 'ENOSPC'],
                ['beforeWrite', 'EACCES'],
                ['beforeWrite', 'EIO'],
                ['beforeSync', 'EIO'],
            ]) {
                const root = freshRoot();
                const base = {root, workspaceScopeId: 'scope-fail', logicalSessionId: `session-${phase}-${code}`};
                const initial = await openSessionStore({...base, writable: true});
                assert.equal(initial.ok, true);
                await initial.store.append([message('initial')]);
                await initial.store.close();
                let injected = false;
                let hookCalls = 0;
                const opened = await openSessionStore({
                    ...base,
                    writable: true,
                    writerHooks: {
                        [phase]() {
                            hookCalls += 1;
                            // First hook call is the owner_acquired event during reopen.
                            if (hookCalls === 1 || injected) return;
                            injected = true;
                            const error = new Error(`injected ${code} at ${phase}`);
                            error.code = code;
                            throw error;
                        },
                    },
                });
                assert.equal(opened.ok, true, JSON.stringify(opened.error));
                const store = opened.store;
                const beforeCount = store.nextSeq - 1;
                let failure = null;
                try {
                    await store.append([message('failed')]);
                } catch (error) {
                    failure = error;
                }
                assert.ok(failure, 'append must fail');
                assert.equal(failure.code, 'WRITE_FAILED');
                assert.equal(store.nextSeq - 1, beforeCount, 'failed append must not update in-memory sequence');
                let stopped = null;
                try {
                    await store.append([message('must-not-retry')]);
                } catch (error) {
                    stopped = error;
                }
                assert.equal(stopped?.code, 'WRITER_FAILED', 'failed writer queue must stop, no whole-frame retry');
                await store.close();
                const reopened = await openSessionStore({...base, writable: false});
                assert.equal(reopened.ok, true);
                const texts = reopened.store.allEvents().filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
                observed[`${phase}_${code}`] = {
                    failure: failure.code,
                    queueStopped: stopped.code,
                    reopenedTexts: texts,
                    reopenMode: reopened.mode,
                    reopenDiagnosis: reopened.store.diagnosis?.code ?? null,
                };
            }

            // Truncated tail (crash/partial append) opens read-only without truncation.
            const crashRoot = freshRoot();
            const crashBase = {root: crashRoot, workspaceScopeId: 'scope-crash', logicalSessionId: 'session-crash'};
            const created = await openSessionStore({...crashBase, writable: true});
            await created.store.append([message('a'), message('b')]);
            await created.store.close();
            const chunkPath = path.join(sessionDir(crashRoot, 'scope-crash', 'session-crash'), '0000000000.vcj');
            const fullBytes = readFileSync(chunkPath);
            const torn = fullBytes.subarray(0, fullBytes.length - 12);
            writeFileSync(chunkPath, torn);
            const beforeTorn = readFileSync(chunkPath);
            const crashOpen = await openSessionStore({...crashBase, writable: true});
            assert.equal(crashOpen.ok, true);
            assert.equal(crashOpen.mode, 'read-only');
            assert.equal(crashOpen.diagnosis.code, 'TORN_TAIL');
            assert.ok(readFileSync(chunkPath).equals(beforeTorn), 'crash reopen must not truncate bytes');
            observed.crashTail = {mode: crashOpen.mode, diagnosis: crashOpen.diagnosis.code, bytesUnchanged: true};
            return observed;
        },
    },
    {
        id: 'store_transactions-02',
        expected: 'unknown prompt/tool effects are never auto-retried; exact not-dispatched witness must have its own durable event ref',
        method: 'real Store events across owner reopen, recoverSessionState classification and witness ref resolution',
        async run() {
            const root = freshRoot();
            const base = {root, workspaceScopeId: 'scope-recover', logicalSessionId: 'session-recover'};
            const opened = await openSessionStore({...base, writable: true});
            assert.equal(opened.ok, true);
            const store = opened.store;
            await store.append([
                {type: 'delivery_attempt_planned', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'attempt-unknown'}, correlationId: 'c1'},
                {type: 'tool_intent', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {operationId: 'op-unknown', requestId: 'req-1'}, correlationId: 'c2'},
                {type: 'tool_intent', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {operationId: 'op-settled', requestId: 'req-2'}, correlationId: 'c3'},
                {type: 'tool_outcome', purpose: 'user', visibility: 'activity', contentPolicy: 'reference', payload: {operationId: 'op-settled', state: 'succeeded'}, correlationId: 'c4'},
                {type: 'delivery_attempt_planned', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'attempt-not-dispatched'}, correlationId: 'c5'},
                {type: 'dispatch_witness', purpose: 'system', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'attempt-not-dispatched', witnessSource: 'durable_positive', noSendConfirmed: true, witnessDigest: 'sha256:abc'}, correlationId: 'c6'},
                {type: 'delivery_attempt_planned', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'attempt-ephemeral'}, correlationId: 'c7'},
                {type: 'dispatch_witness', purpose: 'system', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'attempt-ephemeral', witnessSource: 'ephemeral', noSendConfirmed: true}, correlationId: 'c8'},
            ]);
            await store.close();
            const reopened = await openSessionStore({...base, writable: true});
            assert.equal(reopened.ok, true);
            assert.equal(reopened.store.ownerEpoch, 2);
            const recovered = recoverSessionState(reopened.store);
            assert.equal(recovered.autoRetry, false);
            assert.deepEqual(recovered.actions, []);
            assert.deepEqual(recovered.unknownOperations.map((o) => o.operationId), ['op-unknown']);
            assert.equal(recovered.unknownOperations[0].state, 'unknown');
            assert.equal(recovered.unknownOperations[0].autoRetry, false);
            const attempts = Object.fromEntries(recovered.attempts.map((a) => [a.attemptId, a]));
            assert.equal(attempts['attempt-unknown'].state, 'unknown');
            assert.equal(attempts['attempt-unknown'].autoRetry, false);
            assert.equal(attempts['attempt-ephemeral'].state, 'unknown');
            assert.equal(attempts['attempt-not-dispatched'].state, 'not_dispatched');
            assert.equal(attempts['attempt-not-dispatched'].autoRetry, false);
            const witnessRef = attempts['attempt-not-dispatched'].notDispatchedWitnessRef;
            assert.equal(witnessRef.journalId, reopened.store.journalId);
            assert.equal(witnessRef.journalGenerationId, reopened.store.journalGenerationId);
            const witnessEvent = reopened.store.allEvents().find((e) => e.ref.seq === witnessRef.seq);
            assert.equal(witnessEvent.event.type, 'dispatch_witness');
            assert.equal(witnessEvent.event.payload.attemptId, 'attempt-not-dispatched');
            await reopened.store.close();
            return {
                unknownOperations: recovered.unknownOperations.map((o) => o.operationId),
                unknownAttempts: recovered.attempts.filter((a) => a.state === 'unknown').map((a) => a.attemptId),
                notDispatchedWitnessRef: witnessRef,
                witnessEventType: witnessEvent.event.type,
                autoRetry: false,
                actions: [],
            };
        },
    },
    {
        id: 'store_transactions-03',
        expected: 'missing metadata/head never become writable original; salvage copies only verified prefix into a separate new branch',
        method: 'truncated source salvage, missing metadata/head original protection and byte snapshots',
        async run() {
            const root = freshRoot();
            const scope = 'scope-salvage';
            const sourceId = 'source-session';
            const base = {root, workspaceScopeId: scope, logicalSessionId: sourceId};
            const created = await openSessionStore({...base, writable: true});
            await created.store.append([message('m1')]);
            await created.store.append([message('m2')]);
            await created.store.append([message('m3')]);
            await created.store.close();
            const dir = sessionDir(root, scope, sourceId);
            const chunkPath = path.join(dir, '0000000000.vcj');
            const metaPath = path.join(dir, 'meta.json');
            const fullChunk = readFileSync(chunkPath);
            writeFileSync(chunkPath, fullChunk.subarray(0, fullChunk.length - 9));
            const tornChunk = readFileSync(chunkPath);
            const sourceWritable = await openSessionStore({...base, writable: true});
            assert.equal(sourceWritable.ok, true);
            assert.equal(sourceWritable.mode, 'read-only');
            assert.equal(sourceWritable.diagnosis.code, 'TORN_TAIL');
            const sourceMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
            const salvaged = await salvageVerifiedPrefixToBranch({
                root,
                workspaceScopeId: scope,
                sourceSessionId: sourceId,
                targetSessionId: 'salvage-branch-1',
            });
            assert.equal(salvaged.ok, true);
            assert.notEqual(salvaged.targetJournalId, sourceMeta.journalId);
            assert.notEqual(salvaged.targetJournalGenerationId, sourceMeta.journalGenerationId);
            const target = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'salvage-branch-1', writable: false});
            assert.equal(target.ok, true);
            const targetEvents = target.store.allEvents();
            const targetMessages = targetEvents.filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
            assert.deepEqual(targetMessages, ['m1', 'm2']);
            const provenance = targetEvents.find((e) => e.event.type === 'salvage_provenance');
            assert.equal(provenance.event.payload.sourceLogicalSessionId, sourceId);
            assert.equal(provenance.event.payload.newBranch, true);
            assert.equal(provenance.event.payload.copiedEventCount, 2);
            assert.ok(readFileSync(chunkPath).equals(tornChunk), 'original source bytes must remain unchanged');

            // Missing metadata: writable open refuses and original bytes remain.
            const metaDir = sessionDir(root, scope, 'source-no-meta');
            const metaCreated = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'source-no-meta', writable: true});
            await metaCreated.store.append([message('keep')]);
            await metaCreated.store.close();
            unlinkSync(path.join(metaDir, 'meta.json'));
            const noMetaChunk = path.join(metaDir, '0000000000.vcj');
            const beforeNoMeta = readFileSync(noMetaChunk);
            const noMetaOpen = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'source-no-meta', writable: true});
            assert.equal(noMetaOpen.ok, false);
            assert.equal(noMetaOpen.error.code, 'METADATA_MISSING');
            assert.ok(readFileSync(noMetaChunk).equals(beforeNoMeta));
            let noMetaSalvage = null;
            try {
                await salvageVerifiedPrefixToBranch({root, workspaceScopeId: scope, sourceSessionId: 'source-no-meta', targetSessionId: 'salvage-no-meta'});
            } catch (error) {
                noMetaSalvage = error;
            }
            assert.ok(noMetaSalvage instanceof TransactionError);
            assert.equal(noMetaSalvage.code, 'SALVAGE_SOURCE_INCOMPLETE');

            // Missing head chunk: read-only diagnosis and no writable conversion.
            const headDir = sessionDir(root, scope, 'source-no-head');
            const headCreated = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'source-no-head', writable: true});
            await headCreated.store.append([message('head')]);
            await headCreated.store.close();
            unlinkSync(path.join(headDir, '0000000000.vcj'));
            const headOpen = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'source-no-head', writable: true});
            assert.equal(headOpen.ok, true);
            assert.equal(headOpen.mode, 'read-only');
            assert.equal(headOpen.diagnosis.code, 'MISSING_CHUNK');
            let headSalvage = null;
            try {
                await salvageVerifiedPrefixToBranch({root, workspaceScopeId: scope, sourceSessionId: 'source-no-head', targetSessionId: 'salvage-no-head'});
            } catch (error) {
                headSalvage = error;
            }
            assert.equal(headSalvage?.code, 'SALVAGE_SOURCE_INCOMPLETE');
            return {
                sourceDiagnosis: sourceWritable.diagnosis.code,
                targetMessages,
                targetNewIdentity: true,
                copiedEventCount: salvaged.copiedEventCount,
                originalBytesUnchanged: true,
                missingMetadataOpen: noMetaOpen.error.code,
                missingMetadataSalvage: noMetaSalvage.code,
                missingHeadDiagnosis: headOpen.diagnosis.code,
                missingHeadSalvage: headSalvage.code,
            };
        },
    },
    {
        id: 'store_transactions-04',
        expected: 'Store.writable and owner epoch are rechecked after await; stale/closed mutations are fenced',
        method: 'RecoveryCoordinator mutateAfterAwait with owner handoff during await and stale epoch commits',
        async run() {
            const root = freshRoot();
            const base = {root, workspaceScopeId: 'scope-fence', logicalSessionId: 'session-fence'};
            const first = await openSessionStore({...base, writable: true});
            assert.equal(first.ok, true);
            const storeA = first.store;
            const coordinatorA = new RecoveryCoordinator(storeA);
            await coordinatorA.appendBatch([message('a-ok')], {expectedEpoch: 1});
            await coordinatorA.mutateAfterAwait({
                expectedEpoch: 1,
                awaitFn: async () => new Promise((resolve) => setTimeout(resolve, 10)),
                buildEvents: () => [message('a-after-await')],
            });
            let storeB = null;
            let fenced = null;
            try {
                await coordinatorA.mutateAfterAwait({
                    expectedEpoch: 1,
                    awaitFn: async () => {
                        await storeA.close();
                        const reopened = await openSessionStore({...base, writable: true});
                        assert.equal(reopened.ok, true);
                        storeB = reopened.store;
                    },
                    buildEvents: () => [message('must-not-write')],
                });
            } catch (error) {
                fenced = error;
            }
            assert.ok(fenced instanceof TransactionError);
            assert.equal(fenced.code, 'STORE_FENCED');
            assert.equal(fenced.detail.closed, true);
            assert.equal(storeB.ownerEpoch, 2);
            const coordinatorB = new RecoveryCoordinator(storeB);
            let stale = null;
            try {
                await coordinatorB.appendBatch([message('stale-epoch')], {expectedEpoch: 1});
            } catch (error) {
                stale = error;
            }
            assert.ok(stale instanceof TransactionError);
            assert.equal(stale.code, 'STORE_FENCED');
            assert.equal(stale.detail.epochMatches, false);
            const liveRefs = await coordinatorB.appendBatch([message('b-live')], {expectedEpoch: 2});
            assert.equal(liveRefs.length, 1);
            const texts = storeB.allEvents().filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
            assert.deepEqual(texts, ['a-ok', 'a-after-await', 'b-live']);
            coordinatorB.fence('OWNER_HANDOFF');
            let afterFence = null;
            try {
                await coordinatorB.appendBatch([message('fenced')], {expectedEpoch: 2});
            } catch (error) {
                afterFence = error;
            }
            assert.equal(afterFence?.code, 'STORE_FENCED');
            await storeB.close();
            return {
                liveMutationCommitted: true,
                fencedAfterOwnerChange: fenced.code,
                closedRechecked: true,
                staleEpochRejected: stale.code,
                epochMismatchObserved: true,
                fencedAfterExplicitFence: afterFence.code,
                texts,
            };
        },
    },
    {
        id: 'store_transactions-05',
        expected: 'Windows busy/AV interference uses bounded retries with typed status and bounded delays',
        method: 'retryWindowsFileOperation with transient EBUSY/AV partial success, exhaustion and non-retryable failure',
        async run() {
            let transientCalls = 0;
            const transient = retryWindowsFileOperation(
                () => {
                    transientCalls += 1;
                    if (transientCalls <= 2) {
                        const error = new Error('sharing violation');
                        error.code = 'EBUSY';
                        throw error;
                    }
                    return 'done';
                },
                {maxAttempts: 5, baseDelayMs: 5, maxDelayMs: 20},
            );
            assert.equal(transient.ok, true);
            assert.equal(transient.value, 'done');
            assert.equal(transient.attempts, 3);
            assert.equal(transient.delays.length, 2);
            assert.ok(transient.delays.every((d) => d <= 20));
            let exhaustedCalls = 0;
            const exhausted = retryWindowsFileOperation(
                () => {
                    exhaustedCalls += 1;
                    const error = new Error('AV scanner holds file');
                    error.code = 'ERROR_SHARING_VIOLATION';
                    throw error;
                },
                {maxAttempts: 3, baseDelayMs: 2, maxDelayMs: 8},
            );
            assert.equal(exhausted.ok, false);
            assert.equal(exhausted.error.code, 'RESOURCE_BUSY');
            assert.equal(exhausted.error.retryable, true);
            assert.equal(exhausted.error.attempts, 3);
            assert.equal(exhaustedCalls, 3);
            let nonRetryableCalls = 0;
            const nonRetryable = retryWindowsFileOperation(
                () => {
                    nonRetryableCalls += 1;
                    const error = new Error('missing');
                    error.code = 'ENOENT';
                    throw error;
                },
                {maxAttempts: 4},
            );
            assert.equal(nonRetryable.ok, false);
            assert.equal(nonRetryable.error.code, 'ENOENT');
            assert.equal(nonRetryable.error.retryable, false);
            assert.equal(nonRetryableCalls, 1);
            return {
                transientAttempts: transient.attempts,
                transientDelays: transient.delays,
                exhausted: exhausted.error.code,
                exhaustedAttempts: exhausted.error.attempts,
                nonRetryable: nonRetryable.error.code,
                nonRetryableAttempts: nonRetryableCalls,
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
        console.error(`store-transactions --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    for (const spec of caseSpecs) spec.source = sourceFor(spec.id);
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
