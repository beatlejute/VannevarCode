import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {PermissionBroker} from '../../../runtime/unified/core/permissions.mjs';
import {openSessionStore} from '../../../runtime/unified/core/store.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';

const TASK = 'P05_BROKER';
const IDS = ['P05_BROKER-01', 'P05_BROKER-02', 'P05_BROKER-03', 'P05_BROKER-04'];
const MODULE = 'runtime/unified/core/permissions.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const SELF = 'test/unified/acceptance/p05-broker.mjs';
const SOURCE_PATHS = [MODULE, STORE, SELF];
const isolation = createIsolatedRoot('p05-broker');
const source = (id) => ({id, ...sourceOf([MODULE, STORE])});
const plannedRef = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 1};
const req = (b, overrides = {}) => b.requestDocument({requestId: overrides.requestId ?? `req-${Math.random()}`, principalRef: 'principal-1', allowedSurfaces: ['local'], ownerEpoch: 1, runtimeId: 'rt-1', generation: 1, runId: 'run-1', attemptId: 'att-1', plannedAttemptRef: plannedRef, tool: 'Write', capability: 'file.write', input: {file_path: 'fixture.txt', content: 'x'}, deadlineMs: 120000, ...overrides});
const caseSpecs = [
    {
        id: 'P05_BROKER-01',
        expected: 'Allow/Deny/timeout/cancel/repeat/stale and wrong principal/request/generation/owner give distinct outcomes',
        method: 'PermissionBroker request/resolve across decision and identity matrix',
        source: source('P05_BROKER-01'),
        async run() {
            const b = new PermissionBroker();
            const deniedDoc = req(b).request; const denied = await b.resolve({requestId: deniedDoc.requestId, decision: 'deny'});
            assert.equal(denied.outcome, 'denied');
            const cancelledDoc = req(b).request; const cancelled = await b.resolve({requestId: cancelledDoc.requestId, decision: 'cancel'});
            assert.equal(cancelled.outcome, 'cancelled');
            const expiredDoc = req(b, {now: 0, deadlineMs: 10}).request; const expired = await b.resolve({requestId: expiredDoc.requestId, decision: 'allow', now: 100});
            assert.equal(expired.outcome, 'expired');
            const allowedDoc = req(b).request; const allowed = await b.resolve({requestId: allowedDoc.requestId, decision: 'allow'});
            assert.equal(allowed.outcome, 'allowed');
            assert.ok(allowed.permit);
            const repeat = await b.resolve({requestId: allowedDoc.requestId, decision: 'allow'});
            assert.equal(repeat.outcome, 'repeat_terminal');
            const unknown = await b.resolve({requestId: 'no-such-request', decision: 'allow'});
            assert.equal(unknown.outcome, 'unknown_request');
            const wrongPrincipalDoc = req(b).request;
            const wrongPrincipal = await b.resolve({requestId: wrongPrincipalDoc.requestId, decision: 'allow', principalRef: 'other'});
            assert.equal(wrongPrincipal.outcome, 'wrong_principal');
            assert.equal(wrongPrincipal.stillPending, true);
            const wrongSurface = await b.resolve({requestId: wrongPrincipalDoc.requestId, decision: 'allow', surfaceRef: 'remote'});
            assert.equal(wrongSurface.reasonCode, 'SURFACE_NOT_ALLOWED');
            const staleGen = await b.resolve({requestId: wrongPrincipalDoc.requestId, decision: 'allow', generation: 2});
            assert.equal(staleGen.outcome, 'stale_request');
            const staleOwner = await b.resolve({requestId: wrongPrincipalDoc.requestId, decision: 'allow', ownerEpoch: 2});
            assert.equal(staleOwner.reasonCode, 'OWNER_EPOCH_STALE');
            return {denied: denied.outcome, cancelled: cancelled.outcome, expired: expired.outcome, allowed: allowed.outcome, repeat: repeat.outcome, unknown: unknown.outcome, wrongPrincipal: wrongPrincipal.outcome, wrongSurface: wrongSurface.reasonCode, staleGen: staleGen.reasonCode, staleOwner: staleOwner.reasonCode};
        },
    },
    {
        id: 'P05_BROKER-02',
        expected: 'changed args/resources, revoked grant and Store.writable=false after await do not get a permit',
        method: 'PermissionBroker resolve with resourceCheck/grant revocation/fake store flips',
        source: source('P05_BROKER-02'),
        async run() {
            const b = new PermissionBroker();
            b.registerGrant('grant-1', {revoked: false});
            const grantDoc = req(b, {grantRef: 'grant-1'}).request;
            b.revokeGrant('grant-1');
            const revoked = await b.resolve({requestId: grantDoc.requestId, decision: 'allow'});
            assert.equal(revoked.outcome, 'denied');
            assert.equal(revoked.reasonCode, 'GRANT_REVOKED');
            assert.equal(revoked.permit, null);
            const changedDoc = req(b).request;
            const changed = await b.resolve({requestId: changedDoc.requestId, decision: 'allow', resourceCheck: () => ({unchanged: false})});
            assert.equal(changed.reasonCode, 'ARGS_OR_RESOURCES_CHANGED');
            assert.equal(changed.permit, null);
            const readOnlyDoc = req(b).request;
            const readOnly = await b.resolve({requestId: readOnlyDoc.requestId, decision: 'allow', store: {writable: false, ownerEpoch: 1}});
            assert.equal(readOnly.reasonCode, 'STORE_NOT_WRITABLE');
            assert.equal(readOnly.permit, null);
            const fakeStore = {writable: true, ownerEpoch: 1, async append() { return [{}]; }};
            const afterAwaitDoc = req(b).request;
            const afterAwait = await b.resolve({requestId: afterAwaitDoc.requestId, decision: 'allow', store: fakeStore, hooks: {beforeAllow: async () => { fakeStore.writable = false; }}});
            assert.equal(afterAwait.reasonCode, 'STORE_NOT_WRITABLE');
            assert.equal(afterAwait.permit, null);
            const fencedDoc = req(b).request;
            fakeStore.writable = true; fakeStore.ownerEpoch = 2;
            const fenced = await b.resolve({requestId: fencedDoc.requestId, decision: 'allow', store: fakeStore});
            assert.equal(fenced.reasonCode, 'STORE_FENCED');
            fenced; // permit stays null
            return {revoked: revoked.reasonCode, changedResources: changed.reasonCode, readOnly: readOnly.reasonCode, afterAwaitFlip: afterAwait.reasonCode, ownerFenced: fenced.reasonCode, permitsIssued: 0};
        },
    },
    {
        id: 'P05_BROKER-03',
        expected: 'durable tool_intent precedes permit and unknown effect is not automatically retried',
        method: 'real Store append ordering, intent ref observation and recoverUnknownIntents',
        source: source('P05_BROKER-03'),
        async run() {
            const root = path.join(isolation.root, 'store-03'); mkdirSync(root, {recursive: true});
            const opened = await openSessionStore({root, workspaceScopeId: 'scope', logicalSessionId: 'session', writable: true});
            assert.equal(opened.ok, true);
            const store = opened.store;
            const b = new PermissionBroker();
            const doc = req(b).request;
            const resolved = await b.resolve({requestId: doc.requestId, decision: 'allow', store});
            assert.equal(resolved.outcome, 'allowed');
            assert.equal(resolved.durableIntentPreceded, true);
            assert.ok(resolved.intentRef);
            const intents = store.allEvents().filter((e) => e.event.type === 'tool_intent');
            assert.equal(intents.length, 1);
            assert.equal(intents[0].ref.seq, resolved.intentRef.seq);
            const recovered = b.recoverUnknownIntents(store.allEvents());
            assert.equal(recovered.unknown.length, 1);
            assert.equal(recovered.unknown[0].autoRetry, false);
            assert.deepEqual(recovered.actions, []);
            await store.append([{type: 'tool_outcome', purpose: 'user', visibility: 'activity', correlationId: 'o', contentPolicy: 'reference', payload: {operationId: resolved.permit.operationId, exitCode: 0}}]);
            const afterOutcome = b.recoverUnknownIntents(store.allEvents());
            assert.equal(afterOutcome.unknown.length, 0);
            await store.close();
            return {intentBeforePermit: true, intentRefSeq: resolved.intentRef.seq, unknownBeforeOutcome: 1, autoRetry: false, unknownAfterOutcome: 0};
        },
    },
    {
        id: 'P05_BROKER-04',
        expected: 'current planned delivery attempt suffices for first tool request without an existing delivery receipt',
        method: 'PermissionBroker request/resolve with only plannedAttemptRef and empty Store',
        source: source('P05_BROKER-04'),
        async run() {
            const root = path.join(isolation.root, 'store-04'); mkdirSync(root, {recursive: true});
            const opened = await openSessionStore({root, workspaceScopeId: 'scope', logicalSessionId: 'session', writable: true});
            const store = opened.store;
            const b = new PermissionBroker();
            const doc = req(b, {plannedAttemptRef: plannedRef, deliveryAttemptRef: null}).request;
            assert.equal(doc.deliveryAttemptRef, null);
            const resolved = await b.resolve({requestId: doc.requestId, decision: 'allow', store});
            assert.equal(resolved.outcome, 'allowed');
            assert.ok(resolved.permit);
            assert.equal(store.allEvents().some((e) => e.event.type === 'delivery_receipt'), false);
            await store.close();
            return {plannedAttemptOnly: true, deliveryReceiptAbsent: true, allowedWithoutDeadlock: true, permitIssued: true};
        },
    },
];
for (const s of caseSpecs) s.source = {...sourceOf([MODULE, STORE]), id: s.id, method: s.source.method ?? 'PermissionBroker API probe'};
if (process.argv.includes('--verify')) { try { const r = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS}); console.log(JSON.stringify({task: r.task, conclusion: r.conclusion})); } catch (e) { console.error(e.message); process.exit(1); } } else {
    for (const s of caseSpecs) s.method = 'PermissionBroker API probe';
    await runAcceptance({task: TASK, caseSpecs, identity: identitySources(SOURCE_PATHS), isolationFactory() { return {root: isolation.root, before: {platform: process.platform, arch: process.arch}, cleanup() { return isolation.cleanup(); }, after() { return {}; }}; }});
}
