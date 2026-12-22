import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {CodingAdmissionManifest} from '../../runtime/unified/core/permissions.mjs';
import {buildReport, createIsolatedRoot, identitySources, publishEvidence, recordCase, sourceOf} from './helpers/evidence.mjs';
const TASK = 'P05_CODING_ADMISSION_AUTO';
const MODULE = 'runtime/unified/core/permissions.mjs';
const SELF = 'test/unified/p05-coding-admission.test.mjs';
const SOURCE_PATHS = [MODULE, SELF];
const source = () => sourceOf([MODULE, SELF]);
const isolation = createIsolatedRoot('p05-coding-admission-auto');
const cases = [];
const base = {engineId: 'anthropic/claude', buildDigest: 'b', adapterDigest: 'a', configDigest: 'c', mode: 'manual', hookDigest: 'h', mcpIdentity: 'server-1/tool/schema'};
const scopes = {
    'file.read': {admitted: true, evidenceRef: 'native-read-v1', brokerConstraints: {scopeRef: 'filesystem.read', immutableArgs: true}},
    'file.write': {admitted: true, evidenceRef: 'native-write-v1', brokerConstraints: {scopeRef: 'filesystem.write', immutableArgs: true}},
    'file.edit': {admitted: true, evidenceRef: 'native-edit-v1', brokerConstraints: {scopeRef: 'filesystem.edit', immutableArgs: true}},
};

test('P05_CODING_ADMISSION_AUTO-01 coding scopes bind native evidence and broker constraints', async () => {
    await recordCase(cases, {id: 'P05_CODING_ADMISSION_AUTO-01', expected: 'read/write/edit allowed with evidence refs and broker constraints', method: 'manifest register/checkScope calls', source: source(), run() {
        const m = new CodingAdmissionManifest(); m.register({...base, codingScopes: scopes, exec: {status: 'unsupported'}, mcp: {status: 'unknown'}});
        for (const cap of ['file.read', 'file.write', 'file.edit']) {
            const r = m.checkScope({...base, capability: cap});
            assert.equal(r.allowed, true); assert.ok(r.evidenceRef); assert.equal(r.brokerConstraints.immutableArgs, true);
        }
        return {read: true, write: true, edit: true, evidenceBound: true, constraints: true};
    }});
});
test('P05_CODING_ADMISSION_AUTO-02 exec/MCP statuses retain limitations', async () => {
    await recordCase(cases, {id: 'P05_CODING_ADMISSION_AUTO-02', expected: 'unknown exec and unsupported MCP stay disallowed with limitations; supported exec allowed', method: 'manifest checkScope calls', source: source(), run() {
        const m = new CodingAdmissionManifest(); m.register({...base, codingScopes: scopes, exec: {status: 'unknown', evidenceRef: 'e', limitation: 'no sandbox'}, mcp: {status: 'unsupported', evidenceRef: 'm', limitation: 'no predicate'}});
        const exec = m.checkScope({...base, capability: 'process.execute'}); const mcp = m.checkScope({...base, capability: 'mcp.call'});
        assert.equal(exec.allowed, false); assert.equal(exec.status, 'unknown'); assert.equal(exec.limitation, 'no sandbox');
        assert.equal(mcp.allowed, false); assert.equal(mcp.status, 'unsupported'); assert.equal(mcp.limitation, 'no predicate');
        m.register({...base, buildDigest: 'b2', codingScopes: scopes, exec: {status: 'supported', evidenceRef: 'ok', limitation: null}});
        assert.equal(m.checkScope({...base, buildDigest: 'b2', capability: 'process.execute'}).allowed, true);
        return {exec: exec.status, mcp: mcp.status, limitationsRetained: true, supportedAllowed: true};
    }});
});
test('P05_CODING_ADMISSION_AUTO-03 mandatory beta blockers carry ADR/delta owner decision', async () => {
    await recordCase(cases, {id: 'P05_CODING_ADMISSION_AUTO-03', expected: 'uncovered beta capability remains blocked with assigned owner resolution', method: 'manifest blockers calls', source: source(), run() {
        const m = new CodingAdmissionManifest(); m.register({...base, codingScopes: scopes, exec: {status: 'unsupported'}, mcp: {status: 'unknown'}, betaRequired: true, ownerDecision: {owner: 'architect', resolution: 'ADR_OR_DELTA_REQUIRED'}});
        const b = m.blockers({...base}); assert.equal(b.blocked, true); assert.equal(b.blockers.length, 2); assert.equal(b.blockers[0].ownerDecision.owner, 'architect'); assert.equal(b.blockers[0].requiredAction, 'ADR_OR_DELTA_REQUIRED');
        return {blocked: true, blockers: 2, owner: 'architect', action: b.blockers[0].requiredAction};
    }});
});
test('P05_CODING_ADMISSION_AUTO-04 server/schema/mode/binary changes invalidate only affected combination', async () => {
    await recordCase(cases, {id: 'P05_CODING_ADMISSION_AUTO-04', expected: 'MCP identity change affects one combo; binary change invalidates engine combos only', method: 'manifest invalidate/checkScope calls', source: source(), run() {
        const m = new CodingAdmissionManifest(); m.register({...base, codingScopes: scopes, exec: {status: 'unsupported'}, mcp: {status: 'supported', evidenceRef: 'a'}}); m.register({...base, mcpIdentity: 'server-2/tool/schema', codingScopes: scopes, exec: {status: 'unsupported'}, mcp: {status: 'supported', evidenceRef: 'b'}}); m.register({...base, engineId: 'earendil/pi', mcpIdentity: 'pi/tool/schema', codingScopes: scopes, exec: {status: 'unsupported'}, mcp: {status: 'supported', evidenceRef: 'p'}});
        const one = m.invalidate({engineId: 'anthropic/claude', change: 'schema', mcpIdentity: 'server-1/tool/schema'});
        assert.equal(one.affected, 1); assert.equal(m.checkScope({...base, capability: 'mcp.call'}).allowed, false); assert.equal(m.checkScope({...base, mcpIdentity: 'server-2/tool/schema', capability: 'mcp.call'}).allowed, true); assert.equal(m.checkScope({...base, capability: 'file.read'}).allowed, true);
        const bin = m.invalidate({engineId: 'anthropic/claude', change: 'binary'}); assert.equal(m.checkScope({...base, capability: 'file.read'}).allowed, false); assert.equal(m.checkScope({...base, engineId: 'earendil/pi', mcpIdentity: 'pi/tool/schema', capability: 'file.read'}).allowed, true);
        return {scopedAffected: one.affected, binaryAffected: bin.affected, independentPi: true};
    }});
});
after(() => { let cleanup = true; try { cleanup = isolation.cleanup(); } catch { cleanup = false; } const report = buildReport({task: TASK, cases, conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL', isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}}, identity: identitySources(SOURCE_PATHS)}); report.isolation.after = {}; publishEvidence(TASK, report); });
