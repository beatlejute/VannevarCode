import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {ScopeAdmission} from '../../runtime/unified/core/permissions.mjs';
import {buildReport, createIsolatedRoot, identitySources, publishEvidence, recordCase, sourceOf} from './helpers/evidence.mjs';
const TASK = 'P05_SCOPE_ADMISSION_AUTO';
const MODULE = 'runtime/unified/core/permissions.mjs';
const SELF = 'test/unified/p05-scope-admission.test.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const source = () => sourceOf([MODULE, SELF]);
const isolation = createIsolatedRoot('p05-scope-admission-auto');
const cases = [];
const base = {engineId: 'anthropic/claude', mode: 'manual', buildDigest: 'b', adapterDigest: 'a', configDigest: 'c', policyDigest: 'p', hookDigest: 'h'};

test('P05_SCOPE_ADMISSION_AUTO-01 exact combination allows only recorded scope', async () => {
    await recordCase(cases, {id: 'P05_SCOPE_ADMISSION_AUTO-01', expected: 'recorded scope admitted; unknown build/mode/scope denied', method: 'ScopeAdmission calls', source: source(), run() {
        const s = new ScopeAdmission(); s.admit({...base, scopes: ['file.read', 'file.write']});
        assert.equal(s.evaluate({...base, scope: 'file.read'}).admitted, true);
        assert.equal(s.evaluate({...base, scope: 'process.execute'}).admitted, false);
        assert.equal(s.evaluate({...base, buildDigest: 'other', scope: 'file.read'}).admitted, false);
        assert.equal(s.evaluate({...base, mode: 'auto', scope: 'file.read'}).admitted, false);
        return {scopeAdmitted: true, unknownBuild: false, unknownMode: false, extraScope: false};
    }});
});
test('P05_SCOPE_ADMISSION_AUTO-02 changed identity invalidates affected gates only', async () => {
    await recordCase(cases, {id: 'P05_SCOPE_ADMISSION_AUTO-02', expected: 'scoped invalidation removes one scope; other engine stays admitted', method: 'ScopeAdmission invalidate calls', source: source(), run() {
        const s = new ScopeAdmission(); s.admit({...base, scopes: ['file.read', 'file.write']}); s.admit({...base, engineId: 'earendil/pi', scopes: ['file.read']});
        s.invalidate({engineId: 'anthropic/claude', scope: 'file.write'});
        assert.equal(s.evaluate({...base, scope: 'file.write'}).admitted, false);
        assert.equal(s.evaluate({...base, scope: 'file.read'}).admitted, true);
        assert.equal(s.evaluate({...base, engineId: 'earendil/pi', scope: 'file.read'}).admitted, true);
        return {removedScope: true, readKept: true, piKept: true};
    }});
});
test('P05_SCOPE_ADMISSION_AUTO-03 proof fault consequences differ and facts persist', async () => {
    await recordCase(cases, {id: 'P05_SCOPE_ADMISSION_AUTO-03', expected: 'bound overflow review_required vs coverage scope_blocked; old facts preserved', method: 'ScopeAdmission handleProofFault calls', source: source(), run() {
        const s = new ScopeAdmission(); s.admit({...base, scopes: ['file.write']}); const before = s.facts.length;
        const bound = s.handleProofFault({engineId: 'anthropic/claude', reasonCode: 'PROOF_BOUND_EXCEEDED', scope: 'file.write'});
        const coverage = s.handleProofFault({engineId: 'anthropic/claude', reasonCode: 'COVERAGE_MISMATCH', scope: 'file.write'});
        assert.equal(bound.consequence, 'review_required'); assert.equal(coverage.consequence, 'scope_blocked');
        assert.equal(s.facts.length, before);
        return {bound: bound.consequence, coverage: coverage.consequence, factsPreserved: true};
    }});
});
test('P05_SCOPE_ADMISSION_AUTO-04 text-only allowed while extra tool scope remains unavailable', async () => {
    await recordCase(cases, {id: 'P05_SCOPE_ADMISSION_AUTO-04', expected: 'text-only scope admitted; exec scope not admitted; proven read still allowed', method: 'ScopeAdmission evaluation calls', source: source(), run() {
        const s = new ScopeAdmission(); s.admit({...base, scopes: []}); s.admit({...base, engineId: 'earendil/pi', scopes: ['file.read']});
        assert.equal(s.evaluate({...base, engineId: 'anthropic/claude'}).admitted, true);
        assert.equal(s.evaluate({...base, engineId: 'anthropic/claude', scope: 'file.write'}).admitted, false);
        assert.equal(s.evaluate({...base, engineId: 'earendil/pi', scope: 'process.execute'}).admitted, false);
        assert.equal(s.evaluate({...base, engineId: 'earendil/pi', scope: 'file.read'}).admitted, true);
        return {textOnly: true, extraScopeUnavailable: true, execUnavailable: true, readAllowed: true};
    }});
});
after(() => { let cleanup = true; try { cleanup = isolation.cleanup(); } catch { cleanup = false; } const report = buildReport({task: TASK, cases, conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL', isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}}, identity: identitySources(SOURCE_PATHS)}); report.isolation.after = {}; publishEvidence(TASK, report); });
