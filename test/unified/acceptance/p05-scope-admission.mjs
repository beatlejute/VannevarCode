import assert from 'node:assert/strict';
import {ScopeAdmission} from '../../../runtime/unified/core/permissions.mjs';
import {createIsolatedRoot, identitySources, runAcceptance, sourceOf, verifyEvidence} from '../helpers/evidence.mjs';
const TASK = 'P05_SCOPE_ADMISSION';
const IDS = ['P05_SCOPE_ADMISSION-01', 'P05_SCOPE_ADMISSION-02', 'P05_SCOPE_ADMISSION-03', 'P05_SCOPE_ADMISSION-04'];
const MODULE = 'runtime/unified/core/permissions.mjs';
const SELF = 'test/unified/acceptance/p05-scope-admission.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const isolation = createIsolatedRoot('p05-scope-admission');
const base = {engineId: 'anthropic/claude', mode: 'manual', buildDigest: 'b1', adapterDigest: 'a1', configDigest: 'c1', policyDigest: 'p1', hookDigest: 'h1'};
const caseSpecs = [
    {id: 'P05_SCOPE_ADMISSION-01', expected: 'exact admitted combination permits only recorded scope; unknown build/mode inherits no tools', method: 'ScopeAdmission admit/evaluate calls', async run() {
        const s = new ScopeAdmission();
        s.admit({...base, scopes: ['file.read', 'file.write', 'file.edit'], evidenceRef: 'ev-1'});
        assert.equal(s.evaluate({...base, scope: 'file.read'}).admitted, true);
        const write = s.evaluate({...base, scope: 'file.write'});
        assert.equal(write.admitted, true);
        const unrecorded = s.evaluate({...base, scope: 'process.execute'});
        assert.equal(unrecorded.admitted, false);
        assert.equal(unrecorded.reason, 'SCOPE_NOT_ADMITTED');
        const unknownBuild = s.evaluate({...base, buildDigest: 'b2', scope: 'file.write'});
        assert.equal(unknownBuild.admitted, false);
        assert.equal(unknownBuild.reason, 'COMBINATION_NOT_ADMITTED');
        const unknownMode = s.evaluate({...base, mode: 'bypass', scope: 'file.write'});
        assert.equal(unknownMode.admitted, false);
        return {exactScope: true, unrecordedScope: unrecorded.reason, unknownBuild: unknownBuild.reason, unknownMode: unknownMode.reason};
    }},
    {id: 'P05_SCOPE_ADMISSION-02', expected: 'changed binary/hook/policy invalidates affected gates while independent engine stays available', method: 'ScopeAdmission invalidation across engines and scopes', async run() {
        const s = new ScopeAdmission();
        s.admit({...base, scopes: ['file.read', 'file.write']});
        s.admit({...base, engineId: 'earendil/pi', scopes: ['file.read']});
        const scoped = s.invalidate({engineId: 'anthropic/claude', scope: 'file.write', reason: 'HOOK_DIGEST_CHANGED'});
        assert.equal(scoped.affected, 1);
        assert.equal(s.evaluate({...base, scope: 'file.write'}).admitted, false);
        assert.equal(s.evaluate({...base, scope: 'file.read'}).admitted, true);
        assert.equal(s.evaluate({...base, engineId: 'earendil/pi', scope: 'file.read'}).admitted, true);
        const all = s.invalidate({engineId: 'anthropic/claude', reason: 'BINARY_CHANGED'});
        assert.equal(all.affected, 1);
        assert.equal(s.evaluate({...base, scope: 'file.read'}).admitted, false);
        assert.equal(s.evaluate({...base, engineId: 'earendil/pi', scope: 'file.read'}).admitted, true);
        assert.ok(s.facts.length >= 2);
        return {scopedAffected: scoped.affected, claudeReadAfterBinaryChange: false, piStillAdmitted: true, independentEngines: all.independentEnginesRemain};
    }},
    {id: 'P05_SCOPE_ADMISSION-03', expected: 'PROOF_BOUND_EXCEEDED and COVERAGE_MISMATCH have distinct scoped consequences and preserve old facts', method: 'ScopeAdmission handleProofFault calls', async run() {
        const s = new ScopeAdmission();
        s.admit({...base, scopes: ['file.write']});
        const factsBefore = s.facts.length;
        const bound = s.handleProofFault({engineId: 'anthropic/claude', reasonCode: 'PROOF_BOUND_EXCEEDED', scope: 'file.write'});
        const coverage = s.handleProofFault({engineId: 'anthropic/claude', reasonCode: 'COVERAGE_MISMATCH', scope: 'file.write'});
        assert.equal(bound.consequence, 'review_required');
        assert.equal(bound.scopeBlocked, false);
        assert.equal(coverage.consequence, 'scope_blocked');
        assert.equal(coverage.scopeBlocked, true);
        assert.notEqual(bound.consequence, coverage.consequence);
        assert.equal(bound.oldFactsPreserved, true);
        assert.equal(coverage.oldFactsPreserved, true);
        assert.equal(s.facts.length, factsBefore);
        assert.deepEqual(s.proofConsequences.map((c) => c.reasonCode), ['PROOF_BOUND_EXCEEDED', 'COVERAGE_MISMATCH']);
        return {bound: bound.consequence, coverage: coverage.consequence, distinct: true, oldFactsLength: s.facts.length};
    }},
    {id: 'P05_SCOPE_ADMISSION-04', expected: 'unproven extra scope unavailable; text-only scope not blocked by exec/MCP research', method: 'ScopeAdmission text-only and extra scope checks', async run() {
        const s = new ScopeAdmission();
        s.admit({...base, engineId: 'anthropic/claude', scopes: [], evidenceRef: 'text-ev'});
        const text = s.evaluate({...base, engineId: 'anthropic/claude', scope: 'file.write'});
        assert.equal(text.admitted, false);
        assert.equal(text.allowedScopes.length, 0);
        const textNoScope = s.evaluate({...base, engineId: 'anthropic/claude'});
        assert.equal(textNoScope.admitted, true);
        assert.equal(textNoScope.textOnly, true);
        s.admit({...base, engineId: 'earendil/pi', scopes: ['file.read']});
        const exec = s.evaluate({...base, engineId: 'earendil/pi', scope: 'process.execute'});
        assert.equal(exec.admitted, false);
        const read = s.evaluate({...base, engineId: 'earendil/pi', scope: 'file.read'});
        assert.equal(read.admitted, true);
        return {textOnlyAdmitted: true, extraWriteUnavailable: true, execUnavailable: exec.reason, provenReadStillAdmitted: true};
    }},
];
for (const s of caseSpecs) s.source = {...sourceOf([MODULE]), id: s.id};
if (process.argv.includes('--verify')) { try { const r = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS}); console.log(JSON.stringify({task: r.task, conclusion: r.conclusion})); } catch (e) { console.error(e.message); process.exit(1); } } else { for (const s of caseSpecs) s.method = 'ScopeAdmission API probe'; await runAcceptance({task: TASK, caseSpecs, identity: identitySources(SOURCE_PATHS), isolationFactory() { return {root: isolation.root, before: {}, cleanup() { return isolation.cleanup(); }, after() { return {}; }}; }}); }
