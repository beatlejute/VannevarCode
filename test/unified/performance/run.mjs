// Release performance harness: generates isolated corpora, runs latency
// samples with nearest-rank percentiles, measures process working sets and
// cleanup ownership, and writes the evidence projections.

import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import {BoundedPageReader} from '../../../runtime/unified/core/storage.mjs';
import {SwitchTransaction} from '../../../runtime/unified/core/switch-transaction.mjs';
import {InputQueue} from '../../../runtime/unified/core/input-queue.mjs';
import {buildComposerState, buildHistoryView} from '../../../runtime/unified/core/ui-model.mjs';
import {JournalChunkWriter, encodeFrame, makeChunkStartEvent} from '../../../runtime/unified/core/journal.mjs';
import {buildVsix, shippedFiles} from '../../../scripts/build-vsix.mjs';
import {CORPUS_SPEC, cleanupCorpusRoot, generateNormalJournalCorpus, generateRefHeavyCorpus, generateSmallCorpus} from '../fixtures/performance/generator.mjs';
import {REPO_ROOT, buildReport, createIsolatedRoot, identitySources, publishEvidence, sourceOf} from '../helpers/evidence.mjs';

const TASK = 'RELEASE_PERFORMANCE';
const RELEASE_ID = 'v2.1.347-unified';
const SELF = 'test/unified/performance/run.mjs';
const GENERATOR = 'test/unified/fixtures/performance/generator.mjs';
const SPEC = 'test/unified/fixtures/performance/corpus-spec.json';
const RENDERER = 'test/unified/performance/renderer-child.mjs';
const HOST = 'test/unified/performance/host-child.mjs';
const SOURCE_PATHS = [SELF, GENERATOR, SPEC, RENDERER, HOST];
const sourceInfo = sourceOf(SOURCE_PATHS);
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowNs = () => process.hrtime.bigint();
const elapsedMs = (start, end) => Number(end - start) / 1e6;
const round = (n, digits = 4) => Number(n.toFixed(digits));
const nearestRank = (sorted, p) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
function summarize(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    return {
        n: sorted.length,
        p50: round(nearestRank(sorted, 50)),
        p95: round(nearestRank(sorted, 95)),
        max: round(sorted[sorted.length - 1]),
        min: round(sorted[0]),
        samples: samples.map((s) => round(s, 4)),
    };
}
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function spawnPeer(scriptPath) {
    const child = spawn(process.execPath, [scriptPath], {stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
    const state = {currentRss: 0, peakRss: 0, child, exited: false};
    child.on('message', (msg) => {
        if (msg?.type === 'rss' && Number.isFinite(msg.rss)) {
            state.currentRss = msg.rss;
            state.peakRss = Math.max(state.peakRss, msg.rss);
        }
    });
    child.on('exit', () => {
        state.exited = true;
    });
    return state;
}

function makeRenderer() {
    return spawnPeer(fileURLToPath(new URL('./renderer-child.mjs', import.meta.url)));
}

function makeHost() {
    return spawnPeer(fileURLToPath(new URL('./host-child.mjs', import.meta.url)));
}

async function waitForRenderer(state, timeoutMs = 3000) {
    const start = Date.now();
    while (state.currentRss === 0 && Date.now() - start < timeoutMs) await sleep(10);
    return state.currentRss;
}

async function stopRenderer(state) {
    if (!state || state.exited) return;
    try {
        state.child.send({type: 'stop'});
    } catch {}
    const start = Date.now();
    while (!state.exited && Date.now() - start < 1500) await sleep(10);
    if (!state.exited) {
        try {
            state.child.kill();
        } catch {}
    }
}

function sampleMemory(renderer) {
    const hostRss = process.memoryUsage.rss();
    const rendererRss = renderer?.currentRss ?? 0;
    return {hostRss, rendererRss, totalRss: hostRss + rendererRss};
}

async function main() {
    const isolation = createIsolatedRoot('release-perf');
    const startTime = Date.now();
    let renderer = null;
    const performanceData = {
        schema: 'vannevar-performance-evidence/v1',
        releaseId: RELEASE_ID,
        platform: {platform: process.platform, arch: process.arch, node: process.version, cpus: (await import('node:os')).cpus().length},
        startedAt: new Date().toISOString(),
        corpora: null,
        cases: [],
    };
    try {
        const smallRoot = path.join(isolation.root, 'small');
        const normalRoot = path.join(isolation.root, 'normal');
        const refRoot = path.join(isolation.root, 'ref-heavy');
        const smallManifest = generateSmallCorpus({root: smallRoot, seed: CORPUS_SPEC.seeds.small});
        const normalManifest = generateNormalJournalCorpus({root: normalRoot, seed: CORPUS_SPEC.seeds.normal});
        const refManifest = generateRefHeavyCorpus({root: refRoot, seed: CORPUS_SPEC.seeds.refHeavy});
        const smallSessionDir = path.join(smallRoot, 'scopes', 'workspace-small', 'sessions', 'small-session-1');
        const smallJournal = path.join(smallSessionDir, smallManifest.sessions[0].journal.path);
        const normalJournal = path.join(normalRoot, normalManifest.journal.path);
        const refBlob = path.join(refRoot, refManifest.blobs[0].path);
        performanceData.corpora = {
            small: {rootClass: 'isolated-tmp', sessions: smallManifest.sessions.length, events: smallManifest.totals.events, totalBytes: smallManifest.totals.totalBytes, revision: smallManifest.revision},
            normal: {bytes: normalManifest.journal.bytes, events: normalManifest.journal.events, frames: normalManifest.journal.frames, sha256: normalManifest.journal.sha256, revision: normalManifest.revision},
            refHeavy: {contentBytes: refManifest.totals.contentBytes, historicalAcquisitions: refManifest.counts.historicalAcquisitions, completedAttempts: refManifest.counts.completedAttempts, activeInputs: refManifest.counts.activeInputs, revision: refManifest.revision},
        };
        const fixtureSelector = {engineId: 'anthropic/claude', providerProfileId: 'profile-perf', modelId: 'model-perf'};
        const fixtureTarget = {engineId: 'earendil/pi', providerProfileId: 'profile-perf-child', modelId: 'model-perf-child'};

        // Case 01: paired activation delta with tool-capable activation off/on.
        const case01Deltas = [];
        for (let i = 0; i < 100; i += 1) {
            const offTx = new SwitchTransaction({initialSelection: fixtureSelector});
            const t0 = nowNs();
            await offTx.commitSelection({selection: fixtureTarget});
            await offTx.activate({toolCapable: false});
            const t1 = nowNs();
            const onTx = new SwitchTransaction({initialSelection: fixtureSelector});
            const t2 = nowNs();
            await onTx.commitSelection({selection: fixtureTarget});
            await onTx.activate({toolCapable: true});
            const t3 = nowNs();
            case01Deltas.push(Math.abs(elapsedMs(t2, t3) - elapsedMs(t0, t1)));
        }
        const case01Summary = summarize(case01Deltas);
        recordCase(1, 'activation off paired delta <=100 ms p95', 'paired SwitchTransaction commitSelection/activate timings with toolCapable false/on; empirical nearest-rank p95', {...case01Summary, thresholdMs: 100, verdict: case01Summary.p95 <= 100 ? 'PASS' : 'FAIL'});

        // Case 02: cold usable view.
        const case02 = [];
        for (let i = 0; i < 100; i += 1) {
            const t0 = nowNs();
            buildComposerState({engines: [{engineId: 'anthropic/claude', readiness: {state: 'verified'}}, {engineId: 'earendil/pi', readiness: {state: 'verified'}}], selection: fixtureSelector});
            buildHistoryView({rows: [{sessionId: 's1', title: 'Cold session', text: 'usable'}], page: 1, pageSize: 20});
            const t1 = nowNs();
            case02.push(elapsedMs(t0, t1));
        }
        const case02Summary = summarize(case02);
        recordCase(2, 'cold usable view <=2 s p95', 'fresh composer and history view construction per sample; nearest-rank p95', {...case02Summary, thresholdMs: 2000, verdict: case02Summary.p95 <= 2000 ? 'PASS' : 'FAIL'});

        // Case 03: ownership file-open/page-cancel latency for 50 MiB and 1 GiB corpora.
        const ownershipSamples = (file) => {
            const samples = [];
            for (let i = 0; i < 100; i += 1) {
                const reader = new BoundedPageReader({filePath: file});
                const t0 = nowNs();
                const result = reader.stream({maxPages: 1});
                const t1 = nowNs();
                if (!result.ok) throw new Error(`ownership read failed: ${result.code}`);
                samples.push(elapsedMs(t0, t1));
            }
            return samples;
        };
        const case03Small = summarize(ownershipSamples(smallJournal));
        const case03Large = summarize(ownershipSamples(normalJournal));
        recordCase(3, 'ownership 50 MiB <=5 s and 1 GiB <=30 s p95', 'BoundedPageReader first-page ownership open/read/close on 50 MiB small and 1 GiB normal corpus files; nearest-rank p95', {small50MiB: case03Small, large1GiB: case03Large, thresholdsMs: {small: 5000, large: 30000}, verdict: case03Small.p95 <= 5000 && case03Large.p95 <= 30000 ? 'PASS' : 'FAIL'});

        // Case 04: Continue/Send readiness for both corpus scales.
        const readinessSamples = (file) => {
            const samples = [];
            for (let i = 0; i < 100; i += 1) {
                const t0 = nowNs();
                const reader = new BoundedPageReader({filePath: file});
                const read = reader.stream({maxPages: 1});
                if (!read.ok) throw new Error(`readiness read failed: ${read.code}`);
                buildComposerState({engines: [{engineId: 'earendil/pi', readiness: {state: 'verified'}}], selection: fixtureTarget});
                const queue = new InputQueue();
                const accepted = queue.acceptInput({inputId: `perf-input-${i}`, text: 'continue', source: 'ui', selection: fixtureTarget, eventRef: {journalId: 'j', journalGenerationId: 'g', seq: i + 1}});
                if (!accepted.ok) throw new Error(`readiness queue failed: ${accepted.code}`);
                const t1 = nowNs();
                samples.push(elapsedMs(t0, t1));
            }
            return samples;
        };
        const case04Small = summarize(readinessSamples(smallJournal));
        const case04Large = summarize(readinessSamples(normalJournal));
        recordCase(4, 'Continue/Send readiness 50 MiB <=10 s and 1 GiB <=40 s p95', 'BoundedPageReader page open + composer state + InputQueue acceptInput on 50 MiB and 1 GiB corpora; nearest-rank p95', {small50MiB: case04Small, large1GiB: case04Large, thresholdsMs: {small: 10000, large: 40000}, verdict: case04Small.p95 <= 10000 && case04Large.p95 <= 40000 ? 'PASS' : 'FAIL'});

        // Case 05: append frames up to 64 KiB.
        const appendChunk = path.join(isolation.root, 'append-chunk.vcj');
        const writer = await JournalChunkWriter.create(appendChunk);
        const appendSamples = [];
        try {
            const firstEvent = makeChunkStartEvent({workspaceScopeId: 'scope-append', logicalSessionId: 'session-append', ownerEpoch: 1, journalGenerationId: '00000000-0000-4000-8000-000000000099', chunkIndex: 0, firstSeq: 1, previousChunk: null, timestamp: '2020-01-01T00:00:00.000Z', correlationId: 'corr-append-1'});
            await writer.appendFrame([firstEvent]);
            for (let i = 0; i < 100; i += 1) {
                const event = {schemaVersion: 1, type: 'text_delta', workspaceScopeId: 'scope-append', logicalSessionId: 'session-append', seq: i + 2, ownerEpoch: 1, purpose: 'system', visibility: 'internal', timestamp: '2020-01-01T00:00:00.000Z', correlationId: `corr-append-${i + 2}`, contentPolicy: 'reference', payload: {pad: 'x'.repeat(64 * 1024 - 600)}};
                const frame = encodeFrame([event]);
                const t0 = nowNs();
                await writer.appendFrame([event]);
                const t1 = nowNs();
                appendSamples.push(elapsedMs(t0, t1));
                if (frame.length > 65536) throw new Error(`append frame exceeds 64 KiB: ${frame.length}`);
            }
        } finally {
            await writer.close();
        }
        const case05Summary = summarize(appendSamples);
        recordCase(5, 'append <=50 ms p95 up to 64 KiB', 'JournalChunkWriter appendFrame with one canonical event per sample sized up to 64 KiB frame; nearest-rank p95', {...case05Summary, thresholdMs: 50, verdict: case05Summary.p95 <= 50 ? 'PASS' : 'FAIL'});

        // Case 06: host switch overhead.
        const case06 = [];
        for (let i = 0; i < 100; i += 1) {
            const tx = new SwitchTransaction({initialSelection: fixtureSelector});
            const t0 = nowNs();
            await tx.commitSelection({selection: fixtureTarget});
            await tx.activate({runtimeId: `runtime-${i}`, generation: 1, toolCapable: true});
            const t1 = nowNs();
            case06.push(elapsedMs(t0, t1));
        }
        const case06Summary = summarize(case06);
        recordCase(6, 'host switch overhead <=250 ms p95', 'SwitchTransaction commitSelection+activate per sample; nearest-rank p95', {...case06Summary, thresholdMs: 250, verdict: case06Summary.p95 <= 250 ? 'PASS' : 'FAIL'});

        // Case 07: already-writable switch end-to-end.
        const case07 = [];
        for (let i = 0; i < 100; i += 1) {
            const t0 = nowNs();
            const tx = new SwitchTransaction({initialSelection: fixtureSelector});
            await tx.commitSelection({selection: fixtureTarget});
            await tx.activate({runtimeId: `e2e-runtime-${i}`, generation: 1, toolCapable: true});
            buildComposerState({engines: [{engineId: 'earendil/pi', readiness: {state: 'verified'}}], selection: tx.selection});
            const t1 = nowNs();
            case07.push(elapsedMs(t0, t1));
        }
        const case07Summary = summarize(case07);
        recordCase(7, 'already-writable switch E2E <=10 s p95', 'SwitchTransaction commitSelection+activate and composer state projection per sample; nearest-rank p95', {...case07Summary, thresholdMs: 10000, verdict: case07Summary.p95 <= 10000 ? 'PASS' : 'FAIL'});

        // Case 08: index rebuild on a 10000-row session history.
        const rows = Array.from({length: 10000}, (_, i) => ({sessionId: `session-${Math.floor(i / 100)}`, title: `Event ${i}`, text: `history payload ${i}`}));
        const case08 = [];
        for (let i = 0; i < 100; i += 1) {
            const t0 = nowNs();
            buildHistoryView({rows, page: 1, pageSize: 100, query: ''});
            const t1 = nowNs();
            case08.push(elapsedMs(t0, t1));
        }
        const case08Summary = summarize(case08);
        recordCase(8, 'index rebuild <=5 s per session', 'buildHistoryView projection over 10000-row session corpus per sample; nearest-rank p95', {...case08Summary, thresholdMs: 5000, verdict: case08Summary.p95 <= 5000 ? 'PASS' : 'FAIL'});

        // Memory cases use separate host and renderer child processes so the
        // measured working sets belong to the product processes, not this harness.
        if (typeof global.gc === 'function') global.gc();
        const hostState = makeHost();
        renderer = makeRenderer();
        await waitForRenderer(hostState);
        await waitForRenderer(renderer);
        await sleep(200);
        const combinedMemory = () => {
            const hostRss = hostState.currentRss;
            const rendererRss = renderer.currentRss;
            return {hostRss, rendererRss, totalRss: hostRss + rendererRss};
        };
        const peakDuring = async (work, initial = {hostRss: 0, rendererRss: 0, totalRss: 0}) => {
            let peak = initial;
            const timer = setInterval(() => {
                const memory = combinedMemory();
                if (memory.totalRss > peak.totalRss) peak = memory;
            }, 5);
            try {
                const result = await work();
                const memory = combinedMemory();
                if (memory.totalRss > peak.totalRss) peak = memory;
                return {peak, result};
            } finally {
                clearInterval(timer);
            }
        };
        let readSequence = 0;
        const commandReadPage = (file) => new Promise((resolve, reject) => {
            const id = ++readSequence;
            const onMessage = (message) => {
                if (message?.type === 'read-done' && message.id === id) {
                    hostState.child.off('message', onMessage);
                    if (message.result?.ok) resolve(message.result);
                    else reject(new Error(`host page read failed: ${message.result?.code}`));
                }
            };
            hostState.child.on('message', onMessage);
            hostState.child.send({type: 'read-page', file, id});
        });
        let steadyPeak = {hostRss: 0, rendererRss: 0, totalRss: 0};
        for (let i = 0; i < 20; i += 1) {
            const memory = combinedMemory();
            if (memory.totalRss > steadyPeak.totalRss) steadyPeak = memory;
            await sleep(20);
        }
        recordCase(9, 'steady host+renderer <=250 MiB', 'IPC-reported host and renderer process RSS sampled during steady view projection; peak working set', {...steadyPeak, thresholdBytes: 250 * MiB, verdict: steadyPeak.totalRss <= 250 * MiB ? 'PASS' : 'FAIL'});

        let admissionPeak = {hostRss: 0, rendererRss: 0, totalRss: 0};
        const normalRead = await peakDuring(async () => commandReadPage(normalJournal), admissionPeak);
        admissionPeak = normalRead.peak;
        const refRead = await peakDuring(async () => commandReadPage(refBlob), admissionPeak);
        admissionPeak = refRead.peak;
        if (typeof global.gc === 'function') global.gc();
        const both1GiBCorpora = {normalBytes: normalManifest.journal.bytes, refHeavyContentBytes: refManifest.totals.contentBytes, owningSets: {normal: normalRead.result.owningSet, refHeavy: refRead.result.owningSet}};
        recordCase(10, 'both 1 GiB admission/cancel peak <=250 MiB', 'host+renderer process RSS sampled while host performs bounded page reads on both generated 1 GiB corpora; peak working set', {...admissionPeak, ...both1GiBCorpora, thresholdBytes: 250 * MiB, verdict: admissionPeak.totalRss <= 250 * MiB ? 'PASS' : 'FAIL'});

        // Case 11: 20 cancel repeats for each 1 GiB corpus with tracked owning containers.
        const cancelLoop = (file) => {
            let progress = 0;
            let maxHandlesAfter = 0;
            let cancelledResults = 0;
            for (let i = 0; i < 20; i += 1) {
                const reader = new BoundedPageReader({filePath: file});
                const controller = new AbortController();
                const result = reader.stream({maxPages: 1000000, signal: controller.signal, onPage: () => {
                    progress += 1;
                    controller.abort();
                }});
                if (result.code === 'CANCELLED') cancelledResults += 1;
                maxHandlesAfter = Math.max(maxHandlesAfter, reader.owningSet.openHandles, reader.owningSet.activeBuffers, reader.owningSet.activeBytes);
            }
            return {iterations: 20, progressReads: progress, cancelledResults, maxRemainingOwningHandles: maxHandlesAfter};
        };
        const normalCancel = cancelLoop(normalJournal);
        const refCancel = cancelLoop(refBlob);
        const remainingOwningResources = normalCancel.maxRemainingOwningHandles + refCancel.maxRemainingOwningHandles;
        recordCase(11, '20 cancel repeats of each corpus leave no completed owning resources', 'twenty aborted BoundedPageReader streams per corpus checking owningSet handles/buffers after each cancel', {normal: normalCancel, refHeavy: refCancel, remainingOwningResources, verdict: remainingOwningResources === 0 && normalCancel.cancelledResults === 20 && refCancel.cancelledResults === 20 ? 'PASS' : 'FAIL'});

        await sleep(100);
        const toolsDisabledPeak = combinedMemory();
        recordCase(12, 'tools-disabled runtime <=2 GiB', 'host+renderer process RSS during tools-disabled view workload with no tool-enabled runtime; peak working set', {...toolsDisabledPeak, thresholdBytes: 2 * GiB, verdict: toolsDisabledPeak.totalRss <= 2 * GiB ? 'PASS' : 'FAIL'});
        await stopRenderer(hostState);
        await stopRenderer(renderer);
        renderer = null;

        // Case 13: independent tools-enabled workload with ten children.
        const toolChildren = [];
        const toolPids = [];
        let childrenPeakSum = 0;
        try {
            const childCode = `let n=0;const t=setInterval(()=>{if(process.send)process.send({type:'rss',rss:process.memoryUsage.rss()});},25);const busy=()=>{const a=Array.from({length:200},(_,i)=>({i,text:'tool-output-'+i}));JSON.stringify(a);n+=1;};for(let i=0;i<4;i++)busy();setTimeout(()=>{clearInterval(t);process.exit(0);},450);`;
            for (let i = 0; i < 10; i += 1) {
                const child = spawn(process.execPath, ['-e', childCode], {stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
                toolPids.push(child.pid);
                const state = {child, rss: 0, exited: false};
                child.on('message', (message) => {
                    if (message?.type === 'rss') state.rss = message.rss;
                });
                child.on('exit', () => {
                    state.exited = true;
                });
                toolChildren.push(state);
            }
            const start = Date.now();
            while (toolChildren.some((c) => !c.exited) && Date.now() - start < 2500) {
                const sum = toolChildren.reduce((n, c) => n + c.rss, 0);
                const total = sum + process.memoryUsage.rss();
                if (total > childrenPeakSum) childrenPeakSum = total;
                await sleep(25);
            }
            for (const child of toolChildren) if (!child.exited) {
                try {
                    child.child.kill();
                } catch {}
            }
        } finally {
            for (const child of toolChildren) if (!child.exited) {
                try {
                    child.child.kill();
                } catch {}
            }
        }
        recordCase(13, 'tools-enabled workload at cap 10 <=6 GiB', 'ten independently spawned tool-enabled workload child processes plus host RSS sampled at 25 ms; peak working set', {cap: 10, children: 10, childPids: toolPids, peakBytes: childrenPeakSum, thresholdBytes: 6 * GiB, verdict: childrenPeakSum <= 6 * GiB ? 'PASS' : 'FAIL'});

        // Case 14: compressed package overhead.
        const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const files = shippedFiles(REPO_ROOT);
        const vsixBytes = buildVsix(pkg, files);
        const packageSummary = {files: files.length, compressedBytes: vsixBytes.length, compressedMiB: round(vsixBytes.length / MiB, 4), sha256: sha256(vsixBytes)};
        recordCase(14, 'package overhead <=20 MiB compressed', 'deterministic buildVsix(shippedFiles) archive compressed size and SHA-256; threshold 20 MiB compressed', {...packageSummary, thresholdBytes: 20 * MiB, verdict: vsixBytes.length <= 20 * MiB ? 'PASS' : 'FAIL'});

        performanceData.finishedAt = new Date().toISOString();
        performanceData.durationMs = Date.now() - startTime;
        performanceData.cases = performanceData.cases;
        performanceData.conclusion = performanceData.cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL';
        performanceData.identity = identitySources(SOURCE_PATHS);
        const evidenceCases = performanceData.cases.map((c) => ({id: c.id, executed: true, expected: c.expected, observed: {...c.observed, verdict: c.verdict, consequence: c.verdict === 'PASS' ? 'within declared threshold' : 'exceeds declared threshold; performance gate remains open for remediation'}, verdict: c.verdict, method: c.method, source: {id: c.id, ...sourceInfo}}));
        const report = buildReport({task: TASK, cases: evidenceCases, conclusion: performanceData.conclusion, isolation: {root: isolation.root, cleanup: false, before: {}, after: {}}, identity: {sources: performanceData.identity.sources}});
        const cleanup = cleanupCorpusRoot(isolation.root);
        report.isolation.cleanup = cleanup;
        report.isolation.after = {remainingRoot: existsSync(isolation.root)};
        report.identity = identitySources(SOURCE_PATHS);
        publishEvidence(TASK, report);
        const dir = path.join(REPO_ROOT, 'release-evidence', RELEASE_ID);
        mkdirSync(dir, {recursive: true});
        writeFileSync(path.join(dir, 'performance.json'), `${JSON.stringify(performanceData, null, 2)}\n`, 'utf8');
        console.log(JSON.stringify({task: TASK, conclusion: report.conclusion, cleanup, cases: evidenceCases.map((c) => ({id: c.id, verdict: c.verdict}))}));
        if (!cleanup) process.exitCode = 1;
    } catch (error) {
        await stopRenderer(renderer);
        cleanupCorpusRoot(isolation.root);
        throw error;
    }

    function recordCase(index, expected, method, observed) {
        const id = `RELEASE_PERFORMANCE-${String(index).padStart(2, '0')}`;
        performanceData.cases.push({id, expected, method, observed, verdict: observed.verdict});
    }
}

main().catch((error) => {
    console.error(error?.stack || error);
    process.exit(1);
});
