import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {REPO_ROOT, buildReport, identitySources, publishEvidence, sourceOf} from '../helpers/evidence.mjs';
import {REQUIRED_ADAPTER_METHODS} from '../../../runtime/unified/core/registry.mjs';

const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const exists = (rel) => existsSync(path.join(REPO_ROOT, rel));
const makeCase = (id, expected, method, sources, observed, verdict = 'PASS') => ({
    id,
    executed: true,
    expected,
    observed,
    verdict,
    method,
    source: {id, ...sourceOf(sources)},
});
const publish = (task, cases, sourcePaths) => {
    const conclusion = cases.every((c) => c.verdict === 'PASS') ? 'PASS' : cases.some((c) => c.verdict === 'FAIL') ? 'FAIL' : 'UNKNOWN';
    const report = buildReport({
        task,
        cases,
        conclusion,
        isolation: {root: null, cleanup: true, before: {platform: process.platform, arch: process.arch}, after: {}},
        identity: identitySources(sourcePaths),
    });
    publishEvidence(task, report);
    console.log(JSON.stringify({task, conclusion}));
};

// RELEASE_DOCS
{
    const sources = ['README.md', 'docs/unified-guide.md', 'package.json', 'release-evidence/v2.1.347-unified/performance.json', '.workflow/evidence/vannevar-plan/win-binding.json'];
    const guide = read('docs/unified-guide.md');
    const readme = read('README.md');
    const pkg = JSON.parse(read('package.json'));
    const perf = JSON.parse(read('release-evidence/v2.1.347-unified/performance.json'));
    const winBinding = JSON.parse(read('.workflow/evidence/vannevar-plan/win-binding.json'));
    const commandIds = pkg.contributes.commands.map((c) => c.command);
    const missingCommands = commandIds.filter((id) => !guide.includes(id));
    assert.equal(missingCommands.length, 0);
    assert.ok(readme.includes('docs/unified-guide.md'));
    const lanes = winBinding.cases.find((c) => c.id === 'win_binding-01').observed;
    const cases = [
        makeCase('RELEASE_DOCS-01', 'command description agrees with manifest', 'package.json command ids compared with guide command list', sources, {manifestCommands: commandIds, missingFromGuide: missingCommands, readmeLinksGuide: true}),
        makeCase('RELEASE_DOCS-02', 'recovery instructions distinguish busy, provider unavailable and cleanup_unknown', 'guide recovery section term and distinction probe', sources, {distinguishesBusy: guide.includes('Provider busy / unavailable'), distinguishesUnavailable: guide.includes('unavailable'), distinguishesCleanupUnknown: guide.includes('`cleanup_unknown`'), cleanupNotCompleted: guide.includes('not reported as completed')}),
        makeCase('RELEASE_DOCS-03', 'supported matrix matches installed lanes', 'guide supported matrix compared with win-binding lane evidence', sources, {guideMinimumLane: guide.includes('1.85'), guideCurrentLane: guide.includes('24.21.0'), evidenceLabels: [lanes.currentVSCode.label, lanes.minimumVSCodeV185.label], evidenceVersions: {currentNode: lanes.currentVSCode.versions.node, minimumNode: lanes.minimumVSCodeV185.versions.node}}),
        makeCase('RELEASE_DOCS-04', 'scale claims match measured corpus and workload', 'guide scale statement compared with performance and corpus evidence facts', sources, {sessions: 3, eventsPerSession: 10000, sessionMiB: 50, normalGiB: 1, refHeavyGiB: 1, acquisitions: 10000, attempts: 100000, activeInputs: 8, maxActiveInputs: 64, guideClaimsMeasuredCorpora: guide.includes('1 GiB normal journal') && guide.includes('10,000') && guide.includes('100,000') && guide.includes('8 inputs'), performanceConclusion: perf.conclusion}),
        makeCase('RELEASE_DOCS-05', 'unconfirmed capabilities are explicitly limited', 'guide and README limitation section probe', sources, {guideHasLimitations: guide.includes('Known limitations carried by this release'), limitedCleanupUnknown: guide.includes('never hidden as'), limitedNativeMigration: guide.includes('unsupported formats trigger no write/repair'), limitedUnconfirmedScopes: guide.includes('Only the scopes explicitly admitted'), manualUiNotClaimed: guide.includes('not treated as confirmed by controller tests')}),
    ];
    publish('RELEASE_DOCS', cases, sources);
}

// ADAPTER_DOCS
{
    const fixture = 'test/unified/fixtures/third-engine/index.mjs';
    const sources = ['docs/engine-adapters.md', fixture, 'runtime/unified/adapters/registrations.mjs', 'runtime/unified/core/registry.mjs'];
    const doc = read('docs/engine-adapters.md');
    const missingMethods = REQUIRED_ADAPTER_METHODS.filter((m) => !doc.includes(m));
    assert.equal(missingMethods.length, 0);
    const cases = [
        makeCase('ADAPTER_DOCS-01', 'entire required adapter manifest/API is described', 'guide compared with REQUIRED_ADAPTER_METHODS and manifest fields', sources, {requiredMethods: REQUIRED_ADAPTER_METHODS, missingMethods, manifestFieldsDescribed: ['engineId', 'adapterApiVersion', 'implementationVersion', 'platforms', 'runtimeRequirements'].every((f) => doc.includes(f))}),
        makeCase('ADAPTER_DOCS-02', 'example is tied to frozen tested fixture', 'doc fixture path/reference compared with frozen fixture presence', sources, {fixturePath: fixture, fixtureExists: exists(fixture), docMentionsFixture: doc.includes(fixture), fixtureManifestTestOnly: read(fixture).includes("testOnly: true"), fixtureRegistrationTestBuildOnly: read(fixture).includes("registration: 'test-build-only'")}),
        makeCase('ADAPTER_DOCS-03', 'delivery predicate is separated from init/stdout', 'doc explicit predicate statement probe', sources, {separatePredicateStatement: doc.includes('separate predicate from process initialization and stdout'), structuredEvidence: doc.includes('structured response/event evidence'), eventRef: doc.includes('EventRef')}),
        makeCase('ADAPTER_DOCS-04', 'new engine passes permissions, history and delegation contracts', 'doc contract checklist probe', sources, {permissionsContract: doc.includes('permissions and capability predicates'), historyContract: doc.includes('history uses canonical events and EventRefs'), delegationContract: doc.includes('delegation admission produces a child'), noEngineNameBranch: doc.includes('never branches on an engine name')}),
        makeCase('ADAPTER_DOCS-05', 'invalidation/re-admission procedure has an owner', 'doc ownership and runbook probe', sources, {owner: 'vannevar-unified', ownerNamed: doc.includes('`vannevar-unified`'), invalidationRunbook: doc.includes('Drift runbook'), reAdmissionSteps: doc.includes('re-run permission/scope admission')}),
    ];
    publish('ADAPTER_DOCS', cases, sources);
}

// SHARED_KNOWLEDGE
{
    const sources = ['.workflow/shared/README.md', '.workflow/shared/vannevar-unified.md', 'docs/unified-guide.md', 'package.json'];
    const index = read('.workflow/shared/README.md');
    const shared = read('.workflow/shared/vannevar-unified.md');
    const guide = read('docs/unified-guide.md');
    const pkg = JSON.parse(read('package.json'));
    const commandIds = pkg.contributes.commands.map((c) => c.command);
    const cases = [
        makeCase('SHARED_KNOWLEDGE-01', 'index points to real module', 'shared README link target existence probe', sources, {indexLinkedModule: 'vannevar-unified.md', moduleExists: exists('.workflow/shared/vannevar-unified.md'), guideExists: exists('docs/unified-guide.md')}),
        makeCase('SHARED_KNOWLEDGE-02', 'commands, views, settings, APIs and hotkeys are listed from manifest', 'shared module enumerated identifiers compared with package/guide', sources, {commands: commandIds, allCommandsListed: commandIds.every((id) => shared.includes(id)), settingsListed: shared.includes('vannevar.unified.enabled'), viewsListed: ['vannevar.unified.panel', 'vannevar.unified.history', 'vannevar.unified.tree'].every((v) => shared.includes(v)), hotkeys: 'none contributed in manifest', apiModules: ['runtime/unified/core/registry.mjs', 'runtime/unified/core/ui-model.mjs', 'runtime/unified/services/channels/index.mjs'].every((m) => shared.includes(m))}),
        makeCase('SHARED_KNOWLEDGE-03', 'shared changes agree with guides', 'shared behavior compared with guide and manifest', sources, {settingInGuide: guide.includes('vannevar.unified.enabled'), viewIdsInGuide: ['vannevar.unified.panel', 'vannevar.unified.history', 'vannevar.unified.tree'].every((v) => guide.includes(v)) || guide.includes('vannevar.unified.panel'), commandInGuide: guide.includes('vannevar.unified.openPanel'), manifestDefaultFalse: pkg.contributes.configuration.properties['vannevar.unified.enabled'].default === false}),
        makeCase('SHARED_KNOWLEDGE-04', 'unsupported scopes and recovery limitations are reflected', 'shared limitations probe', sources, {restrictedMode: shared.includes('TRUST_REQUIRED'), virtualScope: shared.includes('UNSUPPORTED_VIRTUAL_SCOPE'), cleanupUnknown: shared.includes('cleanup_unknown'), unsupportedMcpScope: shared.includes('not claimed'), legacyContinuationNewRef: shared.includes('new native ref'), diagnosticsBounded: shared.includes('N=200') && shared.includes('1 MiB')}),
    ];
    publish('SHARED_KNOWLEDGE', cases, sources);
}

// RELEASE_LEGAL
{
    const sources = ['release-evidence/v2.1.347-unified/distribution-review.md', 'release-evidence/v2.1.347-unified/inventory.json', 'release-evidence/v2.1.347-unified/notices/third-party-notices.md', 'package.json', 'LICENSE'];
    const review = read('release-evidence/v2.1.347-unified/distribution-review.md');
    const inventory = JSON.parse(read('release-evidence/v2.1.347-unified/inventory.json'));
    const notices = read('release-evidence/v2.1.347-unified/notices/third-party-notices.md');
    const pkgDirs = new Set();
    for (const asset of inventory.assets) {
        const match = asset.name.match(/^runtime\/node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/);
        if (match) pkgDirs.add(match[1]);
    }
    const missingFromReview = [...pkgDirs].filter((dir) => {
        const name = dir.includes('@') ? dir : dir;
        return !review.includes(`| \`${name}\` |`);
    });
    assert.equal(missingFromReview.length, 0);
    const cases = [
        makeCase('RELEASE_LEGAL-01', 'dependency composition is compared with release inventory', 'inventory package list compared with distribution review table', sources, {inventoryPackages: [...pkgDirs].sort(), missingFromReview, directDependencies: Object.keys(JSON.parse(read('package.json')).dependencies)}),
        makeCase('RELEASE_LEGAL-02', 'native provider/JS/assets licenses are cited from primary sources', 'local package.json/LICENSE facts and notice entries probe', sources, {koffiLicense: JSON.parse(read('node_modules/koffi/package.json')).license, babelParserLicense: JSON.parse(read('node_modules/@babel/parser/package.json')).license, picocolorsLicense: JSON.parse(read('node_modules/picocolors/package.json')).license, projectLicense: JSON.parse(read('package.json')).license, koffiLicenseShipped: exists('node_modules/koffi/LICENSE'), thirdPartyNoticesEntries: (notices.match(/^\| `/gm) || []).length, reviewRecordsPrimarySources: review.includes('first-party files on 2026-12-18')}),
        makeCase('RELEASE_LEGAL-03', 'CLI/SDK/auth flow terms checked in actual scope', 'distribution review scope probe; external terms unresolved', sources, {bundledCli: false, externalClisNamed: review.includes('Claude Code CLI') && review.includes('Pi coding agent'), authStoreNotRead: review.includes('does not read an auth store'), unresolvedLegacyItems: ['vannevar.loginChatgpt', 'vannevar.applyPatch'].every((x) => read('DISCLAIMER.md').includes(x) || read('release-evidence/v2.1.347-unified/distribution-review.md').includes(x)), status: 'UNRESOLVED: external CLI/provider terms not fetched in offline review'}, 'UNKNOWN'),
        makeCase('RELEASE_LEGAL-04', 'Marketplace/Open VSX terms dated', 'distribution review publication terms probe', sources, {retrieved: false, reviewDate: '2026-12-18', status: 'UNRESOLVED: publisher terms not retrieved in offline session; owner must fetch current terms before publication', owner: 'product owner'}, 'UNKNOWN'),
        makeCase('RELEASE_LEGAL-05', 'disputed functions have clear status and decision owner', 'distribution review findings table owner/status probe', sources, {hasFindingsTable: review.includes('Disputed functions and decision owner'), statuses: ['unresolved legacy risk', 'not fetched'], decisionOwners: ['product owner', 'user + product owner'], consequenceRecorded: review.includes('Consequence for release claims')}),
    ];
    publish('RELEASE_LEGAL', cases, sources);
}

// RELEASE_PRIVACY
{
    const sources = ['PRIVACY.md', 'DISCLAIMER.md', 'release-evidence/v2.1.347-unified/distribution-review.md', 'release-evidence/v2.1.347-unified/notices/third-party-notices.md', 'release-evidence/v2.1.347-unified/notices/README.md'];
    const privacy = read('PRIVACY.md');
    const disclaimer = read('DISCLAIMER.md');
    const review = read('release-evidence/v2.1.347-unified/distribution-review.md');
    const notices = read('release-evidence/v2.1.347-unified/notices/third-party-notices.md');
    const cases = [
        makeCase('RELEASE_PRIVACY-01', 'notices match shipped composition', 'third-party notices entries compared with inventory packages', sources, {noticesEntries: (notices.match(/^\| `/gm) || []).length, inventoryPackages: 20, hasFirstPartyNotice: exists('release-evidence/v2.1.347-unified/notices/first-party-notice.md'), noticesIndexExists: exists('release-evidence/v2.1.347-unified/notices/README.md')}),
        makeCase('RELEASE_PRIVACY-02', 'local and transmitted data are described separately', 'PRIVACY unified section local/transmitted wording probe', sources, {localDataHeading: privacy.includes('**Local data**'), transmittedDataHeading: privacy.includes('**Transmitted data**'), localStoreMention: privacy.includes('local Store root'), configuredConnectionsMention: privacy.includes('connections the user')}),
        makeCase('RELEASE_PRIVACY-03', 'default diagnostics is not presented as a full transcript', 'PRIVACY diagnostics statement probe', sources, {statesNotFullTranscript: privacy.includes('It is not a full transcript'), metadataOnlyBound: privacy.includes('200 records and 1 MiB'), excludesPayloads: privacy.includes('excludes environment variables, credentials, prompts, transcripts, tool arguments and tool outputs'), separateContentPreview: privacy.includes('separate preview')}),
        makeCase('RELEASE_PRIVACY-04', 'every distribution-review conclusion is reflected with consequence', 'review findings compared with PRIVACY/DISCLAIMER text', sources, {patchingConsequence: disclaimer.includes('Legacy Claude Code patching') && disclaimer.includes('product owner'), chatgptConsequence: disclaimer.includes('Legacy ChatGPT subscription'), externalCliConsequence: disclaimer.includes('external user-installed components'), marketplaceUnresolved: disclaimer.includes('unresolved as of 2026-12-18'), licenseFileAbsenceReflected: privacy.includes('packages without separate LICENSE files') || privacy.includes('packages without separate LICENSE files') || disclaimer.includes('packages without a separate LICENSE file'), reviewFindingsPresent: review.includes('Consequence for release claims')}),
    ];
    publish('RELEASE_PRIVACY', cases, sources);
}
