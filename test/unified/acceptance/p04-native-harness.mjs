import assert from 'node:assert/strict';
import {
    SYNTHETIC_TOKEN,
    defaultCliCandidates,
    runNativeFixtureCase,
} from '../../../runtime/unified/adapters/native-http-harness.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'P04_NATIVE_HARNESS';
const IDS = ['P04_NATIVE_HARNESS-01', 'P04_NATIVE_HARNESS-02', 'P04_NATIVE_HARNESS-03', 'P04_NATIVE_HARNESS-04'];
const HARNESS = 'runtime/unified/adapters/native-http-harness.mjs';
const CLAUDE = 'runtime/unified/adapters/claude.mjs';
const PI = 'runtime/unified/adapters/pi.mjs';
const ISOLATION = 'runtime/unified/core/isolation.mjs';
const SELF = 'test/unified/acceptance/p04-native-harness.mjs';
const SOURCE_PATHS = [HARNESS, CLAUDE, PI, ISOLATION, SELF];
const isolation = createIsolatedRoot('p04-native-harness');
const claudeCli = defaultCliCandidates('claude')[0];
const piCli = defaultCliCandidates('pi')[0];
const claudeText = await runNativeFixtureCase({engine: 'claude', fixture: 'text', claudeCliPath: claudeCli, timeoutMs: 6000});
const claudeSse = await runNativeFixtureCase({engine: 'claude', fixture: 'sse', claudeCliPath: claudeCli, timeoutMs: 6000});
const claudeTool = await runNativeFixtureCase({engine: 'claude', fixture: 'tool', claudeCliPath: claudeCli, timeoutMs: 6000});
const claudeError = await runNativeFixtureCase({engine: 'claude', fixture: 'error', claudeCliPath: claudeCli, timeoutMs: 1500});
const piText = await runNativeFixtureCase({engine: 'pi', fixture: 'text', claudeCliPath: claudeCli, piCliPath: piCli, model: 'synthetic-model', timeoutMs: 6000});

const safeTexts = (run) => JSON.stringify(run).includes(SYNTHETIC_TOKEN);
const caseSpecs = [
    {
        id: 'P04_NATIVE_HARNESS-01',
        expected: 'text fixture yields known answer with no tool scope for pinned Claude and Pi CLIs',
        method: 'local loopback HTTP fixture driving real adapters/CLIs with synthetic auth',
        source: {id: 'P04_NATIVE_HARNESS-01', ...sourceOf([HARNESS, CLAUDE, PI])},
        run() {
            assert.equal(claudeText.ok, true, JSON.stringify(claudeText.errorFrames));
            assert.equal(piText.ok, true, JSON.stringify(piText.errorFrames));
            const claudeTextDone = claudeText.events.find((e) => e.type === 'text_done');
            const piTextDone = piText.events.find((e) => e.type === 'text_done');
            assert.equal(claudeTextDone?.payload?.text, 'PONG');
            assert.equal(piTextDone?.payload?.text, 'PONG');
            assert.equal(claudeText.requests.every((r) => r.tools.length === 0), true);
            assert.equal(piText.requests.every((r) => r.tools.length === 0), true);
            return {claudeOk: claudeText.ok, piOk: piText.ok, claudeText: claudeTextDone.payload.text, piText: piTextDone.payload.text, toolCounts: claudeText.requests.map((r) => r.tools.length)};
        },
    },
    {
        id: 'P04_NATIVE_HARNESS-02',
        expected: 'tool/error/SSE fixtures produce native event frames from real pinned Claude CLI',
        method: 'real adapter+CLI runs for tool_use, HTTP error and multi-delta SSE fixtures',
        source: {id: 'P04_NATIVE_HARNESS-02', ...sourceOf([HARNESS, CLAUDE, PI])},
        run() {
            assert.equal(claudeTool.eventTypes.includes('tool_start'), true);
            assert.equal(claudeTool.eventTypes.includes('tool_end'), true);
            assert.equal(claudeTool.requests.length >= 2, true);
            assert.equal(claudeTool.requests.some((r) => r.hasToolResult), true);
            assert.equal(claudeSse.eventTypes.filter((t) => t === 'text_delta').length >= 2, true);
            assert.equal(claudeSse.events.find((e) => e.type === 'text_done')?.payload?.text, 'PONG');
            assert.equal(claudeError.requests.length >= 1, true);
            assert.equal(claudeError.errorFrames.some((e) => e.kind || e.message), true);
            return {toolTypes: claudeTool.eventTypes.filter((t) => t.includes('tool')), toolRequests: claudeTool.requests.length, sseDeltas: claudeSse.eventTypes.filter((t) => t === 'text_delta').length, errorRequests: claudeError.requests.length, errorFrames: claudeError.errorFrames.map((e) => e.kind || 'error')};
        },
    },
    {
        id: 'P04_NATIVE_HARNESS-03',
        expected: 'result contains CLI/adapter/build identities, measured exit and explicit proof boundaries',
        method: 'inspection of run results from real Claude/Pi fixture runs',
        source: {id: 'P04_NATIVE_HARNESS-03', ...sourceOf([HARNESS, CLAUDE, PI])},
        run() {
            for (const run of [claudeText, piText, claudeTool]) {
                assert.equal(run.buildIdentity.engine, run.engine);
                assert.equal(typeof run.buildIdentity.adapterVersion, 'string');
                assert.equal(typeof run.buildIdentity.cliVersion, 'string');
                assert.ok(run.buildIdentity.cliVersion.length > 0);
                assert.equal(typeof run.elapsedMs, 'number');
                assert.equal(run.proofBoundary.loopbackOnly, true);
                assert.equal(run.proofBoundary.externalUpstreamUsed, false);
                assert.equal(run.proofBoundary.provesRealUpstream, false);
                assert.equal(run.proofBoundary.provesTlsOrProxy, false);
            }
            return {claudeBuild: claudeText.buildIdentity, piBuild: piText.buildIdentity, claudeExitObserved: claudeText.processExitObserved, piExitObserved: piText.processExitObserved, elapsedMs: {claude: claudeText.elapsedMs, pi: piText.elapsedMs}, proofBoundary: claudeText.proofBoundary};
        },
    },
    {
        id: 'P04_NATIVE_HARNESS-04',
        expected: 'test homes/cwd/settings/localhost server are isolated and raw credentials are not saved',
        method: 'isolation/cleanup observations and synthetic-token leak scan across real runs',
        source: {id: 'P04_NATIVE_HARNESS-04', ...sourceOf([HARNESS, CLAUDE, PI, ISOLATION])},
        run() {
            for (const run of [claudeText, claudeSse, claudeTool, piText]) {
                assert.equal(run.isolation.modelHome.startsWith(run.isolation.root), true);
                assert.equal(run.isolation.cwd.startsWith(run.isolation.root), true);
                assert.equal(run.isolation.cleanup, true);
                assert.equal(run.isolation.rawCredentialsSaved, false);
                assert.equal(run.isolation.exitObserved, true);
                assert.equal(safeTexts(run), false, 'synthetic token must not appear in reports');
                assert.equal(run.proofBoundary.loopbackOnly, true);
            }
            return {rootsCleaned: [claudeText, piText].every((r) => r.isolation.cleanup), exitsObserved: [claudeText, piText].every((r) => r.isolation.exitObserved), rawCredentialsSaved: false, syntheticTokenInReports: false, loopbackOnly: true};
        },
    },
];
if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`p04-native-harness --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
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
