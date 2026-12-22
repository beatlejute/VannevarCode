import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {openSessionStore} from '../../runtime/unified/core/store.mjs';
import {
    RecoveryCoordinator,
    TransactionError,
    recoverSessionState,
    retryWindowsFileOperation,
    salvageVerifiedPrefixToBranch,
} from '../../runtime/unified/core/transactions.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'store_transactions_AUTO';
const TX = 'runtime/unified/core/transactions.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const JOURNAL = 'runtime/unified/core/journal.mjs';
const CONTRACTS = 'runtime/unified/contracts/index.mjs';
const SELF = 'test/unified/store-transactions.test.mjs';
const SOURCE_PATHS = [TX, STORE, JOURNAL, CONTRACTS, SELF];
const source = () => sourceOf([TX, STORE, JOURNAL, CONTRACTS, SELF]);
const isolation = createIsolatedRoot('store-transactions-auto');
const cases = [];
let seq = 0;

function freshRoot() {
    const root = path.join(isolation.root, `root-${++seq}`);
    mkdirSync(root, {recursive: true});
    return root;
}
function message(text) {
    return {type: 'message', purpose: 'user', visibility: 'conversation', contentPolicy: 'original', payload: {text}, correlationId: `corr-${text}-${Math.random().toString(16).slice(2)}`};
}
function dirFor(root, scope, session) {
    return path.join(root, 'scopes', scope, 'sessions', session);
}

windowsTest('store_transactions_AUTO-01 failure boundaries surface typed errors and stop the writer queue', async () => {
    await recordCase(cases, {
        id: 'store_transactions_AUTO-01',
        expected: 'ENOSPC/EACCES/EIO write or sync failure returns WRITE_FAILED, does not publish in-memory success, and crash tail stays read-only',
        method: 'store writer fault hooks and truncated tail reopen',
        source: source(),
        async run() {
            const observed = {};
            const createRoot = freshRoot();
            const createFail = await openSessionStore({
                root: createRoot,
                workspaceScopeId: 's',
                logicalSessionId: 'c',
                writable: true,
                writerHooks: {beforeWrite() {
                    const error = new Error('no space');
                    error.code = 'ENOSPC';
                    throw error;
                }},
            });
            assert.equal(createFail.ok, false);
            assert.equal(createFail.error.code, 'WRITE_FAILED');
            assert.equal(existsSync(dirFor(createRoot, 's', 'c') + '/meta.json'), false);
            for (const [phase, code] of [['beforeWrite', 'ENOSPC'], ['beforeWrite', 'EACCES'], ['beforeWrite', 'EIO'], ['beforeSync', 'EIO']]) {
                const root = freshRoot();
                const base = {root, workspaceScopeId: 'scope', logicalSessionId: `s-${phase}-${code}`};
                const initial = await openSessionStore({...base, writable: true});
                await initial.store.append([message('initial')]);
                await initial.store.close();
                let calls = 0;
                let injected = false;
                const opened = await openSessionStore({
                    ...base,
                    writable: true,
                    writerHooks: {[phase]() {
                        calls += 1;
                        if (calls === 1 || injected) return;
                        injected = true;
                        const error = new Error(code);
                        error.code = code;
                        throw error;
                    }},
                });
                assert.equal(opened.ok, true);
                const before = opened.store.nextSeq;
                let failed = null;
                try {
                    await opened.store.append([message('failed')]);
                } catch (error) {
                    failed = error;
                }
                assert.equal(failed?.code, 'WRITE_FAILED');
                assert.equal(opened.store.nextSeq, before);
                let stopped = null;
                try {
                    await opened.store.append([message('retry')]);
                } catch (error) {
                    stopped = error;
                }
                assert.equal(stopped?.code, 'WRITER_FAILED');
                await opened.store.close();
                const reopened = await openSessionStore({...base, writable: false});
                assert.equal(reopened.ok, true);
                observed[`${phase}-${code}`] = {failed: failed.code, stopped: stopped.code, texts: reopened.store.allEvents().filter((e) => e.event.type === 'message').map((e) => e.event.payload.text)};
            }
            const crashRoot = freshRoot();
            const base = {root: crashRoot, workspaceScopeId: 'scope', logicalSessionId: 'crash'};
            const created = await openSessionStore({...base, writable: true});
            await created.store.append([message('a')]);
            await created.store.close();
            const chunk = path.join(dirFor(crashRoot, 'scope', 'crash'), '0000000000.vcj');
            const full = readFileSync(chunk);
            writeFileSync(chunk, full.subarray(0, full.length - 5));
            const before = readFileSync(chunk);
            const crashOpen = await openSessionStore({...base, writable: true});
            assert.equal(crashOpen.ok, true);
            assert.equal(crashOpen.mode, 'read-only');
            assert.equal(crashOpen.diagnosis.code, 'TORN_TAIL');
            assert.ok(readFileSync(chunk).equals(before));
            return {creation: createFail.error.code, phases: observed, crashMode: crashOpen.mode, crashDiagnosis: crashOpen.diagnosis.code};
        },
    });
});

windowsTest('store_transactions_AUTO-02 unknown effects never autoretry and durable witness keeps an own event ref', async () => {
    await recordCase(cases, {
        id: 'store_transactions_AUTO-02',
        expected: 'unknown intent/attempt stays unknown without retry; durable witness classifies not_dispatched with its own EventRef',
        method: 'store events across reopen and recoverSessionState',
        source: source(),
        async run() {
            const root = freshRoot();
            const base = {root, workspaceScopeId: 'scope', logicalSessionId: 'recover'};
            const opened = await openSessionStore({...base, writable: true});
            await opened.store.append([
                {type: 'delivery_attempt_planned', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'a-unknown'}, correlationId: 'c1'},
                {type: 'tool_intent', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {operationId: 'op-unknown'}, correlationId: 'c2'},
                {type: 'tool_intent', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {operationId: 'op-ok'}, correlationId: 'c3'},
                {type: 'tool_outcome', purpose: 'user', visibility: 'activity', contentPolicy: 'reference', payload: {operationId: 'op-ok'}, correlationId: 'c4'},
                {type: 'delivery_attempt_planned', purpose: 'user', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'a-witness'}, correlationId: 'c5'},
                {type: 'dispatch_witness', purpose: 'system', visibility: 'internal', contentPolicy: 'reference', payload: {attemptId: 'a-witness', witnessSource: 'durable_positive', noSendConfirmed: true}, correlationId: 'c6'},
            ]);
            await opened.store.close();
            const reopened = await openSessionStore({...base, writable: true});
            assert.equal(reopened.ok, true);
            const recovered = recoverSessionState(reopened.store);
            assert.equal(recovered.autoRetry, false);
            assert.deepEqual(recovered.actions, []);
            assert.deepEqual(recovered.unknownOperations.map((o) => o.operationId), ['op-unknown']);
            assert.equal(recovered.unknownOperations[0].autoRetry, false);
            const byId = Object.fromEntries(recovered.attempts.map((a) => [a.attemptId, a]));
            assert.equal(byId['a-unknown'].state, 'unknown');
            assert.equal(byId['a-unknown'].autoRetry, false);
            assert.equal(byId['a-witness'].state, 'not_dispatched');
            const ref = byId['a-witness'].notDispatchedWitnessRef;
            assert.equal(ref.journalId, reopened.store.journalId);
            assert.equal(ref.journalGenerationId, reopened.store.journalGenerationId);
            const witnessEvent = reopened.store.allEvents().find((e) => e.ref.seq === ref.seq);
            assert.equal(witnessEvent.event.type, 'dispatch_witness');
            await reopened.store.close();
            return {unknownOperations: ['op-unknown'], unknownAttempts: ['a-unknown'], witnessState: byId['a-witness'].state, witnessRef: ref, autoRetry: false};
        },
    });
});

windowsTest('store_transactions_AUTO-03 missing metadata/head stay non-writable; salvage branches verified prefix', async () => {
    await recordCase(cases, {
        id: 'store_transactions_AUTO-03',
        expected: 'missing metadata/head never convert original to writable; truncated source salvage creates a new branch with copied prefix',
        method: 'real file truncation/removal and salvageVerifiedPrefixToBranch',
        source: source(),
        async run() {
            const root = freshRoot();
            const scope = 'scope';
            const sourceId = 'source';
            const base = {root, workspaceScopeId: scope, logicalSessionId: sourceId};
            const created = await openSessionStore({...base, writable: true});
            await created.store.append([message('one')]);
            await created.store.append([message('two')]);
            await created.store.append([message('three')]);
            await created.store.close();
            const dir = dirFor(root, scope, sourceId);
            const chunk = path.join(dir, '0000000000.vcj');
            const full = readFileSync(chunk);
            writeFileSync(chunk, full.subarray(0, full.length - 7));
            const tornBytes = readFileSync(chunk);
            const sourceWritable = await openSessionStore({...base, writable: true});
            assert.equal(sourceWritable.mode, 'read-only');
            assert.equal(sourceWritable.diagnosis.code, 'TORN_TAIL');
            const salvage = await salvageVerifiedPrefixToBranch({root, workspaceScopeId: scope, sourceSessionId: sourceId, targetSessionId: 'branch-1'});
            assert.equal(salvage.ok, true);
            const target = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: 'branch-1', writable: false});
            const texts = target.store.allEvents().filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
            assert.deepEqual(texts, ['one', 'two']);
            assert.ok(readFileSync(chunk).equals(tornBytes));
            // Missing metadata: writable open refuses without truncation.
            const metaSession = 'no-meta';
            const metaCreated = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: metaSession, writable: true});
            await metaCreated.store.append([message('keep')]);
            await metaCreated.store.close();
            const metaDir = dirFor(root, scope, metaSession);
            unlinkSync(path.join(metaDir, 'meta.json'));
            const beforeChunk = readFileSync(path.join(metaDir, '0000000000.vcj'));
            const refused = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: metaSession, writable: true});
            assert.equal(refused.ok, false);
            assert.equal(refused.error.code, 'METADATA_MISSING');
            assert.ok(readFileSync(path.join(metaDir, '0000000000.vcj')).equals(beforeChunk));
            let salvageError = null;
            try {
                await salvageVerifiedPrefixToBranch({root, workspaceScopeId: scope, sourceSessionId: metaSession, targetSessionId: 'branch-meta'});
            } catch (error) {
                salvageError = error;
            }
            assert.equal(salvageError?.code, 'SALVAGE_SOURCE_INCOMPLETE');
            // Missing head chunk stays read-only with diagnosis and no salvage prefix.
            const headSession = 'no-head';
            const headCreated = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: headSession, writable: true});
            await headCreated.store.append([message('head')]);
            await headCreated.store.close();
            unlinkSync(path.join(dirFor(root, scope, headSession), '0000000000.vcj'));
            const headOpen = await openSessionStore({root, workspaceScopeId: scope, logicalSessionId: headSession, writable: true});
            assert.equal(headOpen.mode, 'read-only');
            assert.equal(headOpen.diagnosis.code, 'MISSING_CHUNK');
            let headSalvageError = null;
            try {
                await salvageVerifiedPrefixToBranch({root, workspaceScopeId: scope, sourceSessionId: headSession, targetSessionId: 'branch-head'});
            } catch (error) {
                headSalvageError = error;
            }
            assert.equal(headSalvageError?.code, 'SALVAGE_SOURCE_INCOMPLETE');
            return {sourceDiagnosis: sourceWritable.diagnosis.code, targetTexts: texts, originalBytesUnchanged: true, missingMetadata: refused.error.code, salvageError: salvageError.code, missingHead: headOpen.diagnosis.code};
        },
    });
});

windowsTest('store_transactions_AUTO-04 writable and owner epoch are rechecked after await', async () => {
    await recordCase(cases, {
        id: 'store_transactions_AUTO-04',
        expected: 'after await closes/handoffs or stale epoch mutations are fenced; current epoch commits',
        method: 'RecoveryCoordinator mutateAfterAwait with handoff during await and stale expectedEpoch',
        source: source(),
        async run() {
            const root = freshRoot();
            const base = {root, workspaceScopeId: 'scope', logicalSessionId: 'fence'};
            const first = await openSessionStore({...base, writable: true});
            const storeA = first.store;
            const coordinatorA = new RecoveryCoordinator(storeA);
            await coordinatorA.appendBatch([message('a1')], {expectedEpoch: 1});
            let storeB = null;
            let fenced = null;
            try {
                await coordinatorA.mutateAfterAwait({
                    expectedEpoch: 1,
                    awaitFn: async () => {
                        await new Promise((r) => setTimeout(r, 5));
                        await storeA.close();
                        const reopened = await openSessionStore({...base, writable: true});
                        storeB = reopened.store;
                    },
                    buildEvents: () => [message('never')],
                });
            } catch (error) {
                fenced = error;
            }
            assert.ok(fenced instanceof TransactionError);
            assert.equal(fenced.code, 'STORE_FENCED');
            assert.equal(storeB.ownerEpoch, 2);
            const coordinatorB = new RecoveryCoordinator(storeB);
            let stale = null;
            try {
                await coordinatorB.appendBatch([message('stale')], {expectedEpoch: 1});
            } catch (error) {
                stale = error;
            }
            assert.equal(stale?.code, 'STORE_FENCED');
            await coordinatorB.appendBatch([message('b1')], {expectedEpoch: 2});
            const texts = storeB.allEvents().filter((e) => e.event.type === 'message').map((e) => e.event.payload.text);
            assert.deepEqual(texts, ['a1', 'b1']);
            await storeB.close();
            return {fencedAfterHandoff: fenced.code, newEpoch: 2, staleRejected: stale.code, texts};
        },
    });
});

test('store_transactions_AUTO-05 Windows busy retries are bounded and typed', async () => {
    await recordCase(cases, {
        id: 'store_transactions_AUTO-05',
        expected: 'transient EBUSY succeeds within bound; exhausted returns RESOURCE_BUSY; non-retryable stops immediately',
        method: 'retryWindowsFileOperation with transient/exhausted/non-retryable callbacks',
        source: source(),
        run() {
            let n = 0;
            const success = retryWindowsFileOperation(() => {
                n += 1;
                if (n < 3) {
                    const e = new Error('busy');
                    e.code = 'EBUSY';
                    throw e;
                }
                return 'ok';
            }, {maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 4});
            assert.equal(success.ok, true);
            assert.equal(success.attempts, 3);
            const exhausted = retryWindowsFileOperation(() => {
                const e = new Error('sharing');
                e.code = 'ERROR_SHARING_VIOLATION';
                throw e;
            }, {maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2});
            assert.equal(exhausted.ok, false);
            assert.equal(exhausted.error.code, 'RESOURCE_BUSY');
            assert.equal(exhausted.error.attempts, 3);
            let calls = 0;
            const fatal = retryWindowsFileOperation(() => {
                calls += 1;
                const e = new Error('missing');
                e.code = 'ENOENT';
                throw e;
            }, {maxAttempts: 4});
            assert.equal(fatal.error.code, 'ENOENT');
            assert.equal(fatal.error.retryable, false);
            assert.equal(calls, 1);
            return {transientAttempts: success.attempts, exhausted: exhausted.error.code, fatal: fatal.error.code};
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
        conclusion: cases.length === 5 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
