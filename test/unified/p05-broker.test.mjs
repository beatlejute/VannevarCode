import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {PermissionBroker} from '../../runtime/unified/core/permissions.mjs';
import {openSessionStore} from '../../runtime/unified/core/store.mjs';
import {buildReport, createIsolatedRoot, identitySources, publishEvidence, recordCase, sourceOf} from './helpers/evidence.mjs';

const TASK = 'P05_BROKER_AUTO';
const MODULE = 'runtime/unified/core/permissions.mjs';
const STORE = 'runtime/unified/core/store.mjs';
const SELF = 'test/unified/p05-broker.test.mjs';
const SOURCE_PATHS = [MODULE, STORE, SELF];
const source = () => sourceOf([MODULE, STORE, SELF]);
const isolation = createIsolatedRoot('p05-broker-auto');
const cases = [];
const plannedRef = {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 1};
const request = (b, overrides = {}) => b.requestDocument({requestId: overrides.requestId ?? `r-${Math.random()}`, principalRef: 'p', allowedSurfaces: ['local'], ownerEpoch: 1, generation: 1, plannedAttemptRef: plannedRef, tool: 'Write', capability: 'file.write', input: {file_path: 'f', content: 'x'}, deadlineMs: 1000, ...overrides});

test('P05_BROKER_AUTO-01 decision and identity outcomes are distinct', async () => {
    await recordCase(cases, {
        id: 'P05_BROKER_AUTO-01',
        expected: 'allow/deny/expired/cancelled/repeat/unknown/wrong-principal/stale outcomes distinct',
        method: 'PermissionBroker resolve matrix',
        source: source(),
        async run() {
            const b = new PermissionBroker();
            const d1 = request(b).request; const denied = await b.resolve({requestId: d1.requestId, decision: 'deny'});
            const d2 = request(b).request; const cancelled = await b.resolve({requestId: d2.requestId, decision: 'cancel'});
            const d3 = request(b, {now: 0, deadlineMs: 5}).request; const expired = await b.resolve({requestId: d3.requestId, decision: 'allow', now: 50});
            const d4 = request(b).request; const allowed = await b.resolve({requestId: d4.requestId, decision: 'allow'});
            const repeat = await b.resolve({requestId: d4.requestId, decision: 'allow'});
            const unknown = await b.resolve({requestId: 'missing', decision: 'allow'});
            const d5 = request(b).request; const wrong = await b.resolve({requestId: d5.requestId, decision: 'allow', principalRef: 'other'});
            const stale = await b.resolve({requestId: d5.requestId, decision: 'allow', generation: 2});
            const outcomes = [denied.outcome, cancelled.outcome, expired.outcome, allowed.outcome, repeat.outcome, unknown.outcome, wrong.outcome, stale.outcome];
            assert.equal(new Set(outcomes).size, outcomes.length);
            assert.equal(allowed.permit !== null, true);
            return {outcomes, distinct: true};
        },
    });
});

test('P05_BROKER_AUTO-02 mutated resources, revoked grant and store flip block permit', async () => {
    await recordCase(cases, {
        id: 'P05_BROKER_AUTO-02',
        expected: 'revoked grant, changed resources, read-only store and post-await writable flip yield no permit',
        method: 'PermissionBroker resolve negative calls',
        source: source(),
        async run() {
            const b = new PermissionBroker();
            b.registerGrant('g', {}); b.revokeGrant('g');
            const g = request(b, {grantRef: 'g'}).request;
            const revoked = await b.resolve({requestId: g.requestId, decision: 'allow'});
            const r = request(b).request;
            const changed = await b.resolve({requestId: r.requestId, decision: 'allow', resourceCheck: () => ({unchanged: false})});
            const s = request(b).request;
            const store = {writable: true, ownerEpoch: 1, async append() { return [{}]; }};
            const flipped = await b.resolve({requestId: s.requestId, decision: 'allow', store, hooks: {beforeAllow: async () => { store.writable = false; }}});
            assert.equal(revoked.permit, null);
            assert.equal(changed.permit, null);
            assert.equal(flipped.permit, null);
            return {revoked: revoked.reasonCode, changed: changed.reasonCode, afterAwait: flipped.reasonCode, permits: 0};
        },
    });
});

windowsTest('P05_BROKER_AUTO-03 durable intent precedes permit and unknown outcome has no autoretry', async () => {
    await recordCase(cases, {
        id: 'P05_BROKER_AUTO-03',
        expected: 'tool_intent is durably appended before permit; unresolved intent classified unknown without retry',
        method: 'real Store ordering and recoverUnknownIntents',
        source: source(),
        async run() {
            const root = path.join(isolation.root, `s-${Date.now()}-${Math.random()}`);
            mkdirSync(root, {recursive: true});
            const opened = await openSessionStore({root, workspaceScopeId: 'scope', logicalSessionId: 'session', writable: true});
            const b = new PermissionBroker();
            const doc = request(b).request;
            const resolved = await b.resolve({requestId: doc.requestId, decision: 'allow', store: opened.store});
            assert.equal(resolved.durableIntentPreceded, true);
            assert.equal(opened.store.allEvents().filter((e) => e.event.type === 'tool_intent').length, 1);
            const recovered = b.recoverUnknownIntents(opened.store.allEvents());
            assert.equal(recovered.unknown.length, 1);
            assert.equal(recovered.autoRetry, false);
            await opened.store.close();
            return {intentBeforePermit: true, unknownCount: 1, autoRetry: false};
        },
    });
});

test('P05_BROKER_AUTO-04 planned attempt suffices without delivery receipt', async () => {
    await recordCase(cases, {
        id: 'P05_BROKER_AUTO-04',
        expected: 'request resolves using plannedAttemptRef only; no delivery receipt deadlock',
        method: 'PermissionBroker with plannedAttemptRef and empty Store',
        source: source(),
        async run() {
            const b = new PermissionBroker();
            const doc = request(b, {plannedAttemptRef: plannedRef, deliveryAttemptRef: null}).request;
            const resolved = await b.resolve({requestId: doc.requestId, decision: 'allow'});
            assert.equal(resolved.outcome, 'allowed');
            assert.ok(resolved.permit);
            return {plannedAttemptOnly: true, deliveryReceiptRequired: false, outcome: resolved.outcome};
        },
    });
});

after(() => {
    let cleanup = true;
    try { cleanup = isolation.cleanup(); } catch { cleanup = false; }
    if (process.platform !== 'win32') return;
    const report = buildReport({task: TASK, cases, conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL', isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}}, identity: identitySources(SOURCE_PATHS)});
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
