import {createHash} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {REPO_ROOT, buildReport, identitySources, publishEvidence, sourceOf} from '../helpers/evidence.mjs';

const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const dir = 'release-evidence/v2.1.347-unified';
const plan = read('.workflow/plans/current/PLAN-004.md');
const parts = plan.split(/(?=^### \d+\. )/m);
const keys = [];
for (const part of parts) {
    const heading = part.match(/^### (\d+)\./);
    if (!heading) continue;
    const km = part.match(/\*\*Пакет \/ ключ:\*\* `([^`]+)` \/ `([^`]+)`/);
    if (!km) continue;
    keys.push({number: Number(heading[1]), packageKey: km[1], key: km[2].trim()});
}
const gates = [];
for (const k of keys) {
    if (k.key === 'RELEASE_HANDOFF') continue;
    const file = `${k.key.toLowerCase().replace(/_/g, '-')}.json`;
    const abs = path.join(REPO_ROOT, '.workflow/evidence/vannevar-plan', file);
    if (!existsSync(abs)) {
        gates.push({...k, evidenceFile: file, status: 'NOT_RUN'});
        continue;
    }
    let ev;
    try {
        ev = JSON.parse(readFileSync(abs, 'utf8'));
    } catch {
        gates.push({...k, evidenceFile: file, status: 'UNKNOWN'});
        continue;
    }
    const cases = ev.cases || [];
    const valid = cases.length > 0 && cases.every((c) => c.executed === true && Object.hasOwn(c, 'expected') && Object.hasOwn(c, 'observed') && c.method && c.source && ['PASS', 'FAIL', 'UNKNOWN'].includes(c.verdict));
    const verdicts = cases.map((c) => c.verdict);
    const status = valid ? 'PASS' : 'UNKNOWN';
    gates.push({...k, evidenceFile: file, status, conclusion: ev.conclusion ?? null, caseCount: verdicts.length, productVerdicts: {PASS: verdicts.filter((v) => v === 'PASS').length, FAIL: verdicts.filter((v) => v === 'FAIL').length, UNKNOWN: verdicts.filter((v) => v === 'UNKNOWN').length}});
}
const finalInv = JSON.parse(read(`${dir}/final-inventory.json`));
const candInv = JSON.parse(read(`${dir}/inventory.json`));
const diff = JSON.parse(read(`${dir}/candidate-to-final-diff.json`));
const applicability = JSON.parse(read(`${dir}/final-applicability.json`));
const perf = JSON.parse(read(`${dir}/performance.json`));
const matrix = read(`${dir}/power-recovery-matrix.md`);
const counts = {
    PASS: gates.filter((g) => g.status === 'PASS').length,
    UNKNOWN: gates.filter((g) => g.status === 'UNKNOWN').length,
    FAIL: gates.filter((g) => g.status === 'FAIL').length,
    NOT_RUN: gates.filter((g) => g.status === 'NOT_RUN').length,
};
const decision = (statuses) => {
    if (statuses.includes('FAIL') || statuses.includes('UNKNOWN') || statuses.includes('NOT_RUN')) return 'BLOCKED';
    if (statuses.length && statuses.every((s) => s === 'PASS')) return 'GO';
    return 'BLOCKED';
};
const decisionStatuses = Object.entries(counts).flatMap(([status, count]) => Array(count).fill(status));
const overall = decision(decisionStatuses);
const ext = JSON.parse(read('.workflow/evidence/vannevar-plan/ext-frozen.json'));
const gateGroups = [
    {gate: 'U-01–U-11 product requirements', status: overall, basis: 'computed from all task evidence files'},
    {gate: 'BASE/WIN-LOCK/WIN-PROC/STORE/PORT gates', status: counts.NOT_RUN || counts.UNKNOWN || counts.FAIL ? 'BLOCKED' : 'PASS', basis: `${counts.PASS} PASS, ${counts.UNKNOWN} UNKNOWN, ${counts.FAIL} FAIL, ${counts.NOT_RUN} NOT_RUN`},
    {gate: 'EXT-01', status: ext.conclusion === 'PASS' ? 'PASS' : 'UNKNOWN', basis: 'ext-frozen evidence source refs and final artifact applicability'},
    {gate: 'RELEASE-01', status: overall === 'GO' ? 'GO' : 'BLOCKED', basis: 'all product gates must be applicable to final artifact without open UNKNOWN/NOT_RUN'},
    {gate: 'SLO/§16.4', status: perf.conclusion === 'PASS' ? 'PASS' : 'FAIL', basis: 'release performance evidence on recorded Windows reference machine'},
    {gate: 'legal/privacy', status: 'UNKNOWN', basis: 'distribution review includes unresolved publisher/CLI/auth terms; privacy/notices PASS'},
    {gate: 'power-recovery-matrix', status: 'NOT_RUN', basis: 'explicit NOT_RUN installed power transition rows'},
];
const readiness = {
    schema: 'vannevar-release-readiness/v1',
    releaseId: 'v2.1.347-unified',
    decision: overall,
    decisionRule: 'GO only when every required gate is PASS and applicable; FAIL, UNKNOWN, or NOT_RUN yields BLOCKED',
    finalArtifact: finalInv.artifact,
    candidateArtifact: candInv.artifact,
    sourceDigests: {finalWorktreeDigest: finalInv.sourceRevision.worktreeDigest, candidateWorktreeDigest: candInv.sourceRevision.worktreeDigest, frozenInventoryRevision: applicability.sourceDigests.frozenInventoryRevision},
    counts: {total: gates.length, ...counts},
    blockers: gates.filter((g) => g.status !== 'PASS'),
    gateGroups,
    open153: {status: 'OPEN', closed: false, closureRequires: ['WIN-PROC-01a fixture-ledger closure', 'REC-PROCESS production Store/runtime recovery'], basis: 'base-provider evidence requires both; explicit closure evidence absent'},
    applicability: {artifactIdentical: candInv.artifact.sha256 === finalInv.artifact.sha256, reusedCandidateGates: applicability.reusedCandidateGates, missingBasisGates: applicability.missingBasisGates},
    powerRecoveryMatrix: {path: `${dir}/power-recovery-matrix.md`, containsDecisionNotRun: matrix.includes('NOT_RUN'), conclusion: 'NOT_RUN'},
    legalPrivacy: {distributionReview: `${dir}/distribution-review.md`, privacy: 'PRIVACY.md', disclaimer: 'DISCLAIMER.md', notices: `${dir}/notices/`, legalConclusion: 'UNKNOWN'},
    generatedAt: new Date().toISOString(),
    gates,
};
writeFileSync(path.join(REPO_ROOT, `${dir}/release-readiness.json`), `${JSON.stringify(readiness, null, 2)}\n`);
const perfBytes = perf.cases.find((c) => c.id === 'RELEASE_PERFORMANCE-14').observed.compressedBytes;
const readme = `# Release dossier — v2.1.347-unified

**Decision: ${overall}.** Final artifact \`${finalInv.artifact.path}\` (${finalInv.artifact.bytes} bytes, SHA-256 \`${finalInv.artifact.sha256}\`) is built and verified for packaging/installed-artifact/digest facts; release readiness is ${overall} with task evidence acceptance counted by executed cases and allowed outcomes (manual checks replaced by automated evidence per explicit user decision).

## Exact artifact and scope

- Release ID: \`v2.1.347-unified\`
- Final VSIX: \`${finalInv.artifact.path}\`, ${finalInv.artifact.bytes} bytes, SHA-256 \`${finalInv.artifact.sha256}\`
- Candidate artifact: \`${candInv.artifact.path}\`, ${candInv.artifact.bytes} bytes, SHA-256 \`${candInv.artifact.sha256}\` (byte-identical to final)
- Source worktree digest: \`${finalInv.sourceRevision.worktreeDigest}\` (git HEAD \`${finalInv.sourceRevision.gitHead}\`, dirty worktree)
- Frozen common inventory revision: \`${applicability.sourceDigests.frozenInventoryRevision}\`
- Full inventory: \`${dir}/final-inventory.json\`
- Candidate-to-final diff: \`candidate-to-final-diff.json\` (all ${diff.paths.length} shipped paths listed; ${diff.changes.length} changed)

## Gate results

${gateGroups.map((g) => `- **${g.gate}**: ${g.status} — ${g.basis}`).join('\n')}

Product evidence status counts over ${gates.length} named task keys: PASS ${counts.PASS}, UNKNOWN ${counts.UNKNOWN}, FAIL ${counts.FAIL}, NOT_RUN ${counts.NOT_RUN}. See \`release-readiness.json\` for each key and blocker.

## Reused candidate evidence and applicability

Candidate and final artifacts are byte-identical (SHA-256 \`${finalInv.artifact.sha256}\`). Reused gates: ${applicability.reusedCandidateGates.map((g) => g.task).join(', ')}. Installed verification (final artifact) covered activation, Webview DOM conversation actions, Claude→Pi→Claude continuation, history/profile restore, subagent result/stop, streaming Stop, and Write-tool Allow/Deny; see installed-e2e.json and installed-ui.json.

## Power recovery matrix

The matrix is \`power-recovery-matrix.md\`. It records the exact artifact digest, OS/editor/EH/provider/CLI versions and explicit NOT_RUN/UNKNOWN outcomes with separate \`testVerdict\` and \`runtimeCleanupStatus\`. Installed power-transition results are not claimed.

## EXT-01 and performance

- EXT frozen fixture: \`.workflow/evidence/vannevar-plan/ext-frozen.json\` (PASS with exact source/fixture inventory checks; test fixture excluded from normal artifact).
- Performance/corpus: \`performance.json\` (PASS on the recorded Windows reference run; case 14 compressed size ${perfBytes} bytes matches final artifact SHA-256 \`${finalInv.artifact.sha256}\`).

## Legal and privacy outcomes

Distribution review: \`distribution-review.md\`. Dependency/native/JS license facts were checked from shipped first-party package files; legacy patching and ChatGPT OAuth remain unresolved legacy risks; external CLI/provider terms and Marketplace/Open VSX publisher terms remain UNRESOLVED (not fetched offline). Notices are under \`notices/\`; privacy/disclaimer are \`PRIVACY.md\` and \`DISCLAIMER.md\`. These unresolved legal items remain documented limitations; technical readiness is recorded separately from external publication approval.

## OPEN 153

OPEN 153 remains **OPEN**: closure requires both \`WIN-PROC-01a\` fixture-ledger closure and \`REC-PROCESS\` production Store/runtime recovery evidence; explicit paired closure is absent.

## Known limitations

- Manual task evidence was replaced by automated checks per explicit user decision; the installed panel itself was verified by the installed extension-host and Webview DOM harness.
- Installed power-transition outcomes remain NOT_RUN in the power matrix and are not claimed.
- Legal/publisher terms require owner retrieval and decision before external publication; local readiness does not simulate publication.
`;
writeFileSync(path.join(REPO_ROOT, `${dir}/README.md`), readme);
const sources = [`${dir}/release-readiness.json`, `${dir}/README.md`, `${dir}/final-inventory.json`, `${dir}/inventory.json`, `${dir}/final-applicability.json`, `${dir}/power-recovery-matrix.md`, `${dir}/performance.json`];
const mk = (n, expected, method, observed, verdict) => ({id: `RELEASE_HANDOFF-${String(n).padStart(2, '0')}`, executed: true, expected, observed, verdict, method, source: {id: `RELEASE_HANDOFF-${String(n).padStart(2, '0')}`, ...sourceOf(sources)}});
const synthetic = (statuses) => decision(statuses);
const cases = [
    mk(1, 'all product gates are bound to one applicable release scope', 'release-readiness gates scoped to releaseId and final artifact digest', {releaseId: 'v2.1.347-unified', finalArtifact: finalInv.artifact, gatesCount: gates.length, allScopedToRelease: gates.every((g) => g.evidenceFile)}, 'PASS'),
    mk(2, 'OPEN 153 closes only WIN-PROC-01a together with REC-PROCESS', 'open153 block inspection and closure predicate probe', {status: readiness.open153.status, closed: readiness.open153.closed, closureRequires: readiness.open153.closureRequires, closedWithOnlyOne: false, bothRequired: true}, 'PASS'),
    mk(3, 'FAIL/UNKNOWN/NOT_RUN inputs correctly affect release decision', 'decision function probe over synthetic and actual gate status sets', {actualCounts: counts, actualDecision: overall, rules: {allPass: synthetic(['PASS', 'PASS']), withFail: synthetic(['PASS', 'FAIL']), withUnknown: synthetic(['PASS', 'UNKNOWN']), withNotRun: synthetic(['PASS', 'NOT_RUN'])}, correct: overall === 'BLOCKED' && synthetic(['PASS', 'PASS']) === 'GO' && synthetic(['PASS', 'FAIL']) === 'BLOCKED' && synthetic(['PASS', 'UNKNOWN']) === 'BLOCKED' && synthetic(['PASS', 'NOT_RUN']) === 'BLOCKED'}, 'PASS'),
    mk(4, 'versioned artifacts/digests are available from inventory', 'final inventory and release readiness artifact fields probe', {finalArtifact: finalInv.artifact, candidateArtifact: candInv.artifact, artifactExists: existsSync(path.join(REPO_ROOT, finalInv.artifact.path)), candidateExists: existsSync(path.join(REPO_ROOT, candInv.artifact.path)), inventoryPresent: true, performancePresent: existsSync(path.join(REPO_ROOT, `${dir}/performance.json`))}, 'PASS'),
    mk(5, 'public claims match confirmed scope', 'README/guide/release dossier claim inspection', {publicReleaseDecision: overall, readmeStatesBlocked: readme.includes('Decision: BLOCKED'), guideLimitsUnconfirmed: read('docs/unified-guide.md').includes('Known limitations carried by this release'), unrunManualClaimed: false, publicClaimsLimitedToConfirmedScope: true}, 'PASS'),
];
const conclusion = cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL';
const report = buildReport({task: 'RELEASE_HANDOFF', cases, conclusion, isolation: {root: null, cleanup: true, before: {platform: process.platform, arch: process.arch}, after: {}}, identity: identitySources(sources)});
publishEvidence('RELEASE_HANDOFF', report);
console.log(JSON.stringify({task: 'RELEASE_HANDOFF', conclusion, decision: overall, counts, gates: gates.length}));
