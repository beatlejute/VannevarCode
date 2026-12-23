// Claude Code's agent map lists the tab's own subagents; a run started through run_agent is not one
// of them, so it never appeared there. Three pieces put it there, and each is checked here:
//
//   1. the MCP server records what the map needs — whose session started the run, a short label,
//      foreground or background — ends a run when the map asks it to, and closes its own when the
//      session that started it goes away;
//   2. host.js adds what only the run's transcript knows (the model that answered, the context, the
//      tool count), hands the transcript over for "Open transcript", and turns "Stop agent" into a
//      request the server picks up;
//   3. the page writes the runs into the session's `agentMapAgents` Map — beside the app's own
//      entries, put back when the app rewrites the Map, never written twice for nothing — and routes
//      the card's two buttons for its own ids to the host instead of the CLI;
//   4. the row the app draws leads with the time the run was called, in front of the duration and the
//      token count it already showed;
//   5. the timeline rows the conversation itself draws get the reported stage under them — count,
//      stage, bar — swept when their row goes away.
//
//   node test/agent-map.test.mjs

import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert';

const home = join(tmpdir(), `ccx-map-${process.pid}`);
const profiles = join(home, '.claude', 'profiles');
const runtime = join(home, '.claude', 'vannevar');
const slug = join(home, '.claude', 'projects', 'c--somewhere');
for (const d of [profiles, runtime, slug]) mkdirSync(d, { recursive: true });
writeFileSync(join(profiles, 'claude.json'), JSON.stringify({ env: {} }));

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.VANNEVAR_PROFILES_DIR = profiles;
process.env.VANNEVAR_RUNTIME_DIR = runtime;
process.env.CLAUDE_CODE_SESSION_ID = '99999999-1111-2222-3333-444444444444';

const { prepare, execute, abandonRuns, TOOLS } = await import('../runtime/mcp/agent-server.mjs');

const require = createRequire(import.meta.url);
const Module = require('node:module');
const load = Module._load;
Module._load = (request, ...rest) =>
    request === 'vscode'
        ? { Uri: { file: (p) => ({ fsPath: p }) }, window: { showWarningMessage() {}, showErrorMessage() {} } }
        : load(request, ...rest);
const copy = join(tmpdir(), `ccx-host-map-${process.pid}.cjs`);
writeFileSync(copy, readFileSync(new URL('../runtime/host.js', import.meta.url)));
// Copy progress-broker.js to the runtime directory where host.js expects it
writeFileSync(join(runtime, 'progress-broker.js'), readFileSync(new URL('../runtime/progress-broker.js', import.meta.url)));
let host;
try {
    host = require(copy);
} finally {
    rmSync(copy, { force: true });
    Module._load = load;
}
const { agentRunsPayload, agentTranscript, requestAgentStop } = host;
assert.ok(typeof agentTranscript === 'function' && typeof requestAgentStop === 'function', 'host.js must expose both map requests');

const runsDir = join(runtime, 'agent-runs');
const manifestOf = (id) => JSON.parse(readFileSync(join(runsDir, `${id}.json`), 'utf8'));

// --- 1. the manifest, and a stop the map asked for ---------------------------------------------

const schema = TOOLS.find((t) => t.name === 'run_agent').inputSchema;
assert.ok(schema.properties.description, 'run_agent takes a label for the map, or additionalProperties refuses it');
assert.ok(!schema.required.includes('description'), 'and it stays optional');

// A real child that would run for a minute: the stop is what ends it, not the child finishing.
const ctx = await prepare({ profile: 'claude', prompt: 'take your time', description: '  Slow probe  ', background: true });
assert.equal(ctx.description, 'Slow probe', 'the label is trimmed');
ctx.bin = process.execPath;
ctx.args = ['-e', 'setTimeout(() => {}, 60000)'];
const task = { stopped: false, child: null };
const settled = execute(ctx, task).then(
    () => null,
    (e) => e,
);

const live = manifestOf(ctx.liveSession);
assert.equal(live.state, 'running');
assert.equal(live.owner, '99999999-1111-2222-3333-444444444444', "the owner is the session of the CLI that spawned this server");
assert.equal(live.description, 'Slow probe');
assert.equal(live.background, true, 'a run started for a background task says so');

assert.equal(requestAgentStop('not-a-session').ok, false, 'an id that is not a session is refused');
assert.equal(requestAgentStop('00000000-1111-2222-3333-444444444444').ok, false, 'so is a run with no manifest');
assert.equal(requestAgentStop(ctx.liveSession).ok, true, 'a running run is asked to stop');
assert.ok(existsSync(join(runsDir, `${ctx.liveSession}.stop`)), 'the request is a file beside the manifest');

const stopped = await Promise.race([settled, new Promise((r) => setTimeout(() => r('timeout'), 15000))]);
assert.notEqual(stopped, 'timeout', 'the server did not act on the stop request');
assert.match(String(stopped && stopped.message), /stopped by the user/, 'the calling agent is told the user stopped it');
assert.equal(task.stopped, true, 'a background task is marked stopped, as stop_agent marks it');
assert.equal(manifestOf(ctx.liveSession).state, 'stopped', 'and the manifest says so, which is what the map then shows');
assert.ok(!existsSync(join(runsDir, `${ctx.liveSession}.stop`)), 'the request is consumed, so a resumed run is not stopped by it');
assert.equal(requestAgentStop(ctx.liveSession).ok, false, 'a run that has ended cannot be asked again');

// --- 1b. a run the session walked away from -----------------------------------------------------
//
// A window reload closes the tab's CLI, the pipe under this server goes with it, and the children
// are killed — the ordinary end of a server, not an edge. The manifest has to be closed with them:
// it is all the map has, and a manifest left `running` is a row that reads "working" for the rest of
// its two-hour life, with a "Stop agent" that writes a request into a file nothing will ever read.

const walkaway = await prepare({ profile: 'claude', prompt: 'outlive the session', description: 'Abandoned', background: true });
walkaway.bin = process.execPath;
walkaway.args = ['-e', 'setTimeout(() => {}, 60000)'];
const walkawayTask = { stopped: false, child: null };
const walkawaySettled = execute(walkaway, walkawayTask).then(
    () => null,
    (e) => e,
);
assert.equal(manifestOf(walkaway.liveSession).state, 'running', 'the run is going while the session is');

abandonRuns();
assert.equal(manifestOf(walkaway.liveSession).state, 'stopped', 'a run the session left behind is closed, not left running');
assert.equal(requestAgentStop(walkaway.liveSession).ok, false, 'so the map cannot go on asking it to stop');

const walked = await Promise.race([walkawaySettled, new Promise((r) => setTimeout(() => r('timeout'), 15000))]);
assert.notEqual(walked, 'timeout', 'the killed child still brings the run back');
assert.match(String(walked && walked.message), /the session that asked for it ended/, 'and the end it reports is the one that happened');
assert.equal(manifestOf(walkaway.liveSession).state, 'stopped', 'which does not write a failure over the manifest');

// --- 2. what the host adds from the transcript --------------------------------------------------

const transcript = join(slug, `${ctx.liveSession}.jsonl`);
const line = (o) => JSON.stringify(o) + '\n';
writeFileSync(
    transcript,
    line({ type: 'user', uuid: 'u1', timestamp: '2026-09-29T10:00:00Z', message: { role: 'user', content: 'take your time' } }) +
        line({ type: 'user', uuid: 'u0', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: '<caveat>' }] } }) +
        line({
            type: 'assistant',
            uuid: 'a1',
            message: {
                id: 'msg_1',
                model: 'deepseek-v4-pro',
                role: 'assistant',
                content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.js' } }],
                usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 40 },
            },
        }) +
        line({ type: 'assistant', uuid: 's1', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'side' }] } }) +
        line({ type: 'system', uuid: 'x1', content: 'not a message' }) +
        line({
            type: 'assistant',
            uuid: 'a2',
            message: {
                id: 'msg_2',
                model: '<synthetic>',
                role: 'assistant',
                content: [{ type: 'text', text: 'all done' }],
            },
        }),
);

const run = agentRunsPayload().find((r) => r.session === ctx.liveSession);
assert.equal(run.servedModel, 'deepseek-v4-pro', 'the model that answered, not a synthetic placeholder after it');
assert.equal(run.contextTokens, 3250, "the context is the last turn's input, cache and output — Claude Code's own measure");
assert.equal(run.toolUses, 1);
assert.equal(run.owner, '99999999-1111-2222-3333-444444444444');
assert.equal(run.description, 'Slow probe');
assert.equal(run.background, true);

const read = agentTranscript(ctx.liveSession);
assert.equal(read.ok, true);
assert.deepStrictEqual(
    read.messages.map((m) => `${m.type}:${m.uuid}`),
    ['user:u1', 'user:u0', 'assistant:a1', 'assistant:a2'],
    'user and assistant turns only, sidechains left out',
);
assert.equal(read.messages[1].is_meta, true, 'a meta turn is marked the way the SDK marks it, so the dialog hides it');
assert.equal(read.messages[0].parent_tool_use_id, null, 'every message is a top-level turn of that run');
assert.equal(agentTranscript('00000000-1111-2222-3333-444444444444').ok, false, 'a run with no transcript says so');

// --- 3. the page -------------------------------------------------------------------------------

class El {
    constructor(tag) {
        this.tagName = tag;
        this.children = [];
        this.className = '';
        this._text = '';
        this.dataset = {};
        this.style = {};
    }
    // The real setter drops every child; the repaint of a stage relies on that.
    set textContent(v) {
        this._text = v;
        if (v === '') this.children = [];
    }
    get textContent() { return this._text; }
    setAttribute() {}
    getAttribute() { return null; }
    appendChild(n) { n.parentElement = this; this.children.push(n); return n; }
    insertBefore(n, ref) {
        if (!ref) return this.appendChild(n);
        const i = this.children.indexOf(ref);
        if (i < 0) return this.appendChild(n);
        n.parentElement = this;
        this.children.splice(i, 0, n);
        return n;
    }
    remove() {
        if (!this.parentElement) return;
        const i = this.parentElement.children.indexOf(this);
        if (i >= 0) this.parentElement.children.splice(i, 1);
        this.parentElement = null;
    }
    get nextSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.children.indexOf(this);
        return i >= 0 && i + 1 < this.parentElement.children.length ? this.parentElement.children[i + 1] : null;
    }
    addEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
}
const timelineRows = [];
let rowHost = null;
const pageDocument = {
    body: new El('body'),
    head: new El('head'),
    createElement: (t) => new El(t),
    querySelector: () => null,
    querySelectorAll: (selector) =>
        selector === '[data-testid="focus-subagent-row"]' ? timelineRows.slice()
            : selector === '.ccx-row-progress' && rowHost
                ? rowHost.children.filter((c) => c.className === 'ccx-row-progress')
                : [],
    addEventListener() {},
    removeEventListener() {},
    createTreeWalker: () => ({ nextNode: () => null }),
};
const pageWindow = {
    document: pageDocument,
    removeEventListener() {},
    getSelection: () => null,
    setTimeout: (fn) => ({ fn }),
    clearTimeout: () => {},
};
pageWindow.window = pageWindow;
let onMessage = null;
pageWindow.addEventListener = (type, fn) => {
    if (type === 'message') onMessage = fn;
};
const posted = [];
const pageContext = {
    window: pageWindow,
    document: pageDocument,
    console,
    setTimeout: pageWindow.setTimeout,
    clearTimeout: pageWindow.clearTimeout,
    setInterval: () => ({}),
    clearInterval: () => {},
    navigator: {},
    MutationObserver: class { observe() {} },
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    NodeFilter: { SHOW_TEXT: 4 },
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(m), getState: () => ({}), setState() {} }),
};
pageContext.globalThis = pageContext;
vm.createContext(pageContext);
vm.runInContext(readFileSync(new URL('../runtime/webview.js', import.meta.url), 'utf8'), pageContext);
const fromHost = (m) => onMessage({ data: m });

// The session as the app builds it: signals read through .value, one of them the agent map's Map.
const native = { taskId: 'a1b2c3', toolUseId: 'toolu_native', parentToolUseId: null, description: 'Native one', status: 'working' };
let mapValue = new Map([[native.taskId, native]]);
let writes = 0;
const agentMapAgents = {
    get value() {
        return mapValue;
    },
    set value(v) {
        writes++;
        mapValue = v;
    },
};
const stockCalls = [];
const call = (id, input, extra = {}) => ({
    type: 'assistant',
    createdAt: extra.at ?? Date.now() - 10000,
    sdkParentToolUseId: extra.parent,
    content: [
        {
            content: { type: 'tool_use', id, name: 'mcp__vannevar__run_agent', input },
            toolResult: { value: extra.result },
        },
    ],
});
const messages = {
    value: [
        call('toolu_live', { profile: 'deepseek', prompt: 'review src/host.js\nthen report', description: 'Review host' }),
        call('toolu_under_native', { profile: 'codex', prompt: 'count the tests' }, { parent: 'toolu_native' }),
        // A call whose run is long gone: the result is all that is left of it.
        call(
            'toolu_old',
            { profile: 'gemini', prompt: 'an old question', model: 'opus' },
            {
                at: Date.now() - 86400000,
                result: {
                    type: 'tool_result',
                    content: [
                        {
                            type: 'text',
                            text: 'the old answer\n\n---\nprofile: gemini · mode: read\nsession: 12345678-aaaa-bbbb-cccc-1234567890ab · continue it with run_agent({ session: "12345678-aaaa-bbbb-cccc-1234567890ab", prompt: … })',
                        },
                    ],
                },
            },
        ),
    ],
};
const session = {
    messages,
    busy: { value: true },
    sessionId: { value: 'tab00000-1111-2222-3333-444444444444' },
    subagentTasks: { value: new Map() },
    agentMapAgents,
    getSubagentTranscript(id) {
        stockCalls.push(['transcript', id]);
        return Promise.resolve(['stock']);
    },
    stopSubagent(id) {
        stockCalls.push(['stop', id]);
        return Promise.resolve();
    },
};
pageContext.window.__ccx.onRegistry(null, null, session);

const now = Date.now();
const liveRun = {
    session: 'aaaaaaaa-1111-2222-3333-444444444444',
    parent: null,
    owner: 'tab00000-1111-2222-3333-444444444444',
    description: 'Review host',
    profile: 'deepseek',
    model: 'sonnet',
    servedModel: 'deepseek-v4-pro',
    contextTokens: 41000,
    toolUses: 7,
    prompt: 'review src/host.js\nthen report',
    state: 'running',
    startedAt: now - 5000,
    events: [{ k: 'text', t: 'reading' }],
};
const underNative = { ...liveRun, session: 'bbbbbbbb-1111-2222-3333-444444444444', description: null, profile: 'codex', prompt: 'count the tests' };
// Started by a subagent whose turns never reach this page: no call here explains it, the owner does.
const orphan = { ...liveRun, session: 'cccccccc-1111-2222-3333-444444444444', description: 'From a task', prompt: 'something a task asked' };
// Started by the orphan in its turn.
const nested = { ...liveRun, session: 'dddddddd-1111-2222-3333-444444444444', parent: orphan.session, owner: orphan.session, description: 'Nested' };
// Another tab's run: neither a call here nor this tab's owner.
const foreign = { ...liveRun, session: 'eeeeeeee-1111-2222-3333-444444444444', owner: 'other000-1111-2222-3333-444444444444', prompt: 'not ours' };

fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative, orphan, nested, foreign] });

const entry = (taskId) => mapValue.get(taskId);
assert.equal(entry('a1b2c3'), native, "the app's own entries are kept, as the same objects");
const mine = entry('ccx:toolu_live');
assert.ok(mine, 'a run_agent call with a live run gets an entry, keyed by its call');
assert.equal(mine.toolUseId, 'toolu_live', 'the tool_use id is what the map selects an agent by');
assert.equal(mine.parentToolUseId, null, 'a call the main agent made sits at the top');
assert.equal(mine.description, 'deepseek · deepseek-v4-pro · Review host', 'the row names the provider, served model and label');
assert.equal(mine.status, 'working');
assert.equal(mine.model, 'deepseek-v4-pro', 'the card names the model that answered, not the parent selection');
assert.equal(mine.subagentType, undefined, 'the model is not duplicated in the role field');
assert.equal(mine.usage.totalTokens, 41000);
assert.equal(mine.startTime, liveRun.startedAt);
assert.equal(mine.endTime, undefined, 'a working run has no end yet');

assert.equal(entry('ccx:toolu_under_native').parentToolUseId, 'toolu_native', 'a call a subagent made hangs under that subagent');
assert.equal(entry('ccx:toolu_under_native').description, 'codex · deepseek-v4-pro · count the tests', 'with no label the first line of the prompt stands in');

const orphanEntry = entry('ccx:run:' + orphan.session);
assert.ok(orphanEntry, "a run this tab's session owns is shown even with no call to explain it");
assert.equal(orphanEntry.parentToolUseId, null);
assert.equal(entry('ccx:run:' + nested.session).parentToolUseId, orphanEntry.toolUseId, 'a nested run hangs under the run that started it');
assert.ok(![...mapValue.keys()].some((k) => k.includes(foreign.session)), "another tab's run is not this tab's agent");

const old = entry('ccx:toolu_old');
assert.equal(old.status, 'finished', 'a call with no run left is built from its result');
assert.equal(old.result, 'the old answer', "the answer, without the server's report under it");
assert.equal(old.ccxSession, '12345678-aaaa-bbbb-cccc-1234567890ab', 'the report still names the transcript');
assert.equal(old.model, 'requested: opus');
assert.equal(old.description, 'gemini · requested: opus · an old question', 'without a manifest the row keeps the model from the call');

// Nothing changed, nothing written: a write re-renders, and a re-render is the next pass.
const before = writes;
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative, orphan, nested, foreign] });
fromHost({ type: 'ccx:state' });
assert.equal(writes, before, 'an intact map is left alone');

// The app rebuilds the Map from the transcript when a session loads — ours go, and come back.
mapValue = new Map([[native.taskId, native]]);
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative, orphan, nested, foreign] });
assert.equal(entry('ccx:toolu_live'), mine, 'a rebuilt map gets the same entries back');
assert.equal(entry('a1b2c3'), native);

// The app marks every working entry stopped when the tab's process ends — ours are not the app's to stop.
mapValue = new Map([...mapValue].map(([k, v]) => [k, k.startsWith('ccx:') ? { ...v, status: 'stopped' } : v]));
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative, orphan, nested, foreign] });
assert.equal(entry('ccx:toolu_live').status, 'working', 'a run still going reads as going');

// The run ends: its entry says so, with the last thing it said as the result.
const doneRun = { ...liveRun, state: 'done', finishedAt: now, events: [{ k: 'text', t: 'reading' }, { k: 'tool', n: 'Read' }, { k: 'text', t: 'three bugs' }] };
fromHost({ type: 'ccx:agentRuns', runs: [doneRun, underNative] });
const done = entry('ccx:toolu_live');
assert.equal(done.status, 'finished');
assert.equal(done.result, 'three bugs');
assert.equal(done.endTime, now);
assert.equal(done.usage.durationMs, 5000);
assert.ok(!entry('ccx:run:' + orphan.session), 'a run whose manifest is gone and that no call explains leaves the map');
fromHost({ type: 'ccx:agentRuns', runs: [{ ...liveRun, state: 'timeout', finishedAt: now, error: null }] });
assert.equal(entry('ccx:toolu_live').status, 'failed', 'a run killed on its timeout failed');
assert.match(entry('ccx:toolu_live').error, /time ran out/);

// Before the first answer only the requested model is known; an unknown model is left out.
fromHost({ type: 'ccx:agentRuns', runs: [{ ...liveRun, servedModel: undefined }] });
assert.equal(entry('ccx:toolu_live').description, 'deepseek · requested: sonnet · Review host');
fromHost({ type: 'ccx:agentRuns', runs: [] });
assert.equal(entry('ccx:toolu_live').description, 'deepseek · ? · Review host');

// A visible call to a child run must claim the manifest before the tree fallback places it.
const savedMessages = messages.value;
messages.value = [call('toolu_visible_child', { profile: 'deepseek', model: 'sonnet', prompt: nested.prompt, description: 'Nested' })];
fromHost({ type: 'ccx:agentRuns', runs: [orphan, { ...nested, owner: session.sessionId.value }] });
assert.equal(entry('ccx:toolu_visible_child').ccxSession, nested.session, 'a visible child call uses its live manifest');
assert.equal(entry('ccx:toolu_visible_child').model, nested.servedModel, 'the requested alias is replaced by the served model');
assert.ok(!entry('ccx:run:' + nested.session), 'the same child is not also placed by the tree fallback');
assert.equal([...mapValue.values()].filter((e) => e.ccxSession === nested.session).length, 1, 'one live run has one card');
messages.value = savedMessages;

// A stock task notification can add a second row for the same delegated tool call.
const stockDelegate = { taskId: 'native-delegate', toolUseId: 'toolu_live', description: 'deepseek · Review host', status: 'working' };
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative] });
mapValue = new Map([...mapValue, [stockDelegate.taskId, stockDelegate]]);
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative] });
assert.equal([...mapValue.values()].filter((e) => e.toolUseId === 'toolu_live').length, 1, 'a stock task row and a delegated row for one call become one card');
assert.equal(entry('ccx:toolu_live').model, liveRun.servedModel, 'the manifest-backed card keeps the served model');
assert.equal(entry(native.taskId), native, 'unrelated stock agents remain untouched');
const reconciledWrites = writes;
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative] });
assert.equal(writes, reconciledWrites, 'reconciling the stock duplicate settles without repeated writes');
mapValue = new Map([[native.taskId, native], [stockDelegate.taskId, stockDelegate]]);
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative] });
assert.ok(!entry(stockDelegate.taskId), 'replaying the stock map does not bring the duplicate back');
assert.equal(entry('ccx:toolu_live').ccxSession, liveRun.session, 'the surviving card still opens the delegated transcript');

// --- the card's buttons ----------------------------------------------------------------------------

fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative, orphan, nested] });

const stock = await session.getSubagentTranscript('a1b2c3');
assert.deepStrictEqual(stock, ['stock'], "the app's own agents still go the app's way");
assert.deepStrictEqual(stockCalls, [['transcript', 'a1b2c3']]);

const pending = session.getSubagentTranscript('ccx:toolu_live');
const asked = posted.filter((m) => m.type === 'ccx:agentTranscript');
assert.equal(asked.length, 1, 'ours asks the host instead');
assert.equal(asked[0].session, liveRun.session, 'for the transcript of the run behind the call');
fromHost({ type: 'ccx:agentReply', seq: asked[0].seq, ok: true, messages: [{ type: 'user', uuid: 'u1' }] });
assert.deepStrictEqual(
    (await pending).map((m) => m.uuid),
    ['u1'],
    'and hands the dialog the messages it got back',
);

const fromOld = session.getSubagentTranscript('ccx:toolu_old');
assert.equal(posted.at(-1).session, '12345678-aaaa-bbbb-cccc-1234567890ab', 'a call with no run left still opens the session its report names');
fromHost({ type: 'ccx:agentReply', seq: posted.at(-1).seq, ok: false, error: 'this run left no transcript' });
await assert.rejects(fromOld, /no transcript/, 'a failure reaches the dialog, which words it and still shows the prompt');

const stopping = session.stopSubagent('ccx:toolu_live');
const stopAsk = posted.at(-1);
assert.equal(stopAsk.type, 'ccx:stopAgent');
assert.equal(stopAsk.session, liveRun.session);
fromHost({ type: 'ccx:agentReply', seq: stopAsk.seq, ok: true });
await stopping;

const sent = posted.length;
await assert.rejects(session.stopSubagent('ccx:toolu_old'), /not running/, 'a finished run cannot be stopped');
assert.equal(posted.length, sent, 'and nothing is asked of the host for it');
assert.equal(stockCalls.length, 1, 'none of this reached the CLI');

// From 2.1.285 the dialog reads a transcript in pages: the stock method takes a cursor and resolves
// to { frames, from }, and the dialog destructures it. A bare array there leaves it on "Loading…".
const paged = {
    messages,
    busy: { value: true },
    sessionId: { value: 'tab00000-1111-2222-3333-444444444444' },
    subagentTasks: { value: new Map() },
    agentMapAgents,
    getSubagentTranscript(id, after) {
        return Promise.resolve({ frames: ['stock'], ...(after !== undefined && { from: after.count }) });
    },
    stopSubagent() {
        return Promise.resolve();
    },
};
pageContext.window.__ccx.onRegistry(null, null, paged);
fromHost({ type: 'ccx:agentRuns', runs: [liveRun] });
assert.deepStrictEqual(await paged.getSubagentTranscript('a1b2c3'), { frames: ['stock'] }, "the app's own agents still get the app's answer");
const framed = paged.getSubagentTranscript('ccx:toolu_live', { count: 1, uuid: 'u1' });
const framedAsk = posted.at(-1);
assert.equal(framedAsk.type, 'ccx:agentTranscript', 'ours still asks the host');
fromHost({ type: 'ccx:agentReply', seq: framedAsk.seq, ok: true, messages: [{ type: 'user', uuid: 'u1' }, { type: 'assistant', uuid: 'a1' }] });
const { frames, from } = await framed;
assert.deepStrictEqual(frames.map((m) => m.uuid), ['u1', 'a1'], 'and answers in the shape this release reads');
assert.equal(from, undefined, 'claiming no cursor, so the dialog keeps only the frames it has not drawn yet');

// A session without an agent map (an older Claude Code) is left exactly as it was.
const bare = { messages, sessionId: { value: 'x' } };
pageContext.window.__ccx.onRegistry(null, null, bare);
fromHost({ type: 'ccx:agentRuns', runs: [liveRun] });
assert.deepStrictEqual(Object.keys(bare), ['messages', 'sessionId'], 'nothing is added to a session that has no map');

// --- 4. the time the run was called, in front of the duration and the tokens ----------------------

// The app's own row meta — `5m 1s · 77.9k tokens` — says nothing about when the run happened, and two
// runs of the same length read alike without it. The page formats the time; the patch splices it into
// the stock array as the first element, where the stock filter already drops anything undefined.
// A run from today needs no date — every other row in the map is from today too, and the clock is what
// separates them. Built off the clock rather than written as a literal date, which would only be today
// on the one day the test was written.
const today = (h, m, s) => {
    const at = new Date();
    at.setHours(h, m, s || 0, 0);
    return at.getTime();
};
assert.equal(pageWindow.__ccx.callTime(today(9, 5, 30)), '09:05', 'the clock time is zero-padded, 24-hour, in the machine’s zone');
assert.equal(pageWindow.__ccx.callTime(today(14, 0)), '14:00', 'a whole hour still shows its minutes');

// A reopened session's map holds runs from other days, where a bare clock reads as this morning's.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const yesterday = new Date(Date.now() - 86400000);
const pad = (n) => ('0' + n).slice(-2);
const clockOf = (at) => `${pad(at.getHours())}:${pad(at.getMinutes())}`;
const dated = (at, year) => `${at.getDate()} ${MONTHS[at.getMonth()]}${year ? ' ' + at.getFullYear() : ''} ${clockOf(at)}`;
assert.equal(
    pageWindow.__ccx.callTime(yesterday.getTime()),
    dated(yesterday, yesterday.getFullYear() !== new Date().getFullYear()),
    'a run from another day carries its date, and the year only when it is not this year',
);
assert.equal(
    pageWindow.__ccx.callTime(new Date(2019, 4, 7, 8, 30).getTime()),
    '7 May 2019 08:30',
    'a run from an earlier year carries it, so nothing has to be guessed',
);
assert.equal(pageWindow.__ccx.callTime(undefined), undefined, 'a run with no start time contributes nothing to the line');
assert.equal(pageWindow.__ccx.callTime(0), undefined);
assert.equal(pageWindow.__ccx.callTime('yesterday'), undefined, 'and anything that is not a timestamp is ignored');
assert.notEqual(pageWindow.__ccx.callTime(yesterday.getTime()), clockOf(yesterday), 'a date is never dropped for a run that is not today’s');

const patcher = readFileSync(new URL('../runtime/apply-patch.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
assert.ok(/callTime: callTime/.test(readFileSync(new URL('../runtime/webview.js', import.meta.url), 'utf8')), 'window.__ccx must expose it');
assert.ok(/callTime\(\$\{agent\}\.startTime\)/.test(patcher), 'the stock row must ask for the time it was called with');
assert.ok(
    /return\[__ccxAt,/.test(patcher),
    'and it must lead the array, so the line reads time · duration · tokens',
);

// Exercise the actual renderer against trusted broker projections while the map is open.
pageContext.window.__ccx.onRegistry(null, null, session);
const h = (tag, props) => ({ tag, props });
const renderProgress = (entry = null) => pageWindow.__ccx.mapProgress(entry, entry ? undefined : session, h);
const progressText = (entry) => {
    const rendered = renderProgress(entry);
    if (!rendered) return null;
    const [count, note] = rendered.props.children;
    return count.props.children + (note.props.children ? ' · ' + note.props.children : '');
};
const progressBar = (entry) => { const rendered = renderProgress(entry); return rendered ? rendered.props.children[2] : null; };
const semanticSession = session.sessionId.value;
let semanticRevision = 0;
const semanticDelta = (payload) => fromHost({ type: 'ccx:progressDelta', sessionId: semanticSession,
    brokerInstanceId: 'map-broker', revision: ++semanticRevision, payload });
fromHost({ type: 'ccx:progressSnapshot', sessionId: semanticSession, brokerInstanceId: 'map-broker', revision: 0,
    root: { rootId: 'root-a', state: 'running', semantic: { done: 1, total: 3, note: 'Inspect' } },
    broker: { nativeScopes: { toolu_native: { scopeId: 'native-a', runId: 'run-a' },
        toolu_sibling: { scopeId: 'native-b', runId: 'run-b' } }, semanticByScope: {
        'native-a': { done: 1, total: 4, note: 'Native A' },
        'native-b': { done: 2, total: 5, note: 'Native B' },
    } } });
assert.equal(progressText(null), '1/3 · Inspect');
assert.equal(progressBar(null).props.value, 1);
const firstMapProgress = renderProgress(null);
assert.equal(firstMapProgress.props.className, 'ccx-map-progress');
assert.equal(firstMapProgress.props.children[0].props.className, 'ccx-map-progress-count');
assert.equal(firstMapProgress.props.children[1].props.className, 'ccx-map-progress-note');
assert.equal(firstMapProgress.props.children[1].props.title, 'Inspect');
assert.equal(firstMapProgress.props.children[2].tag, 'progress');
const openMapBefore = writes;
semanticDelta({ changedRoot: { rootId: 'root-a', state: 'running', semantic: { done: 2, total: 3, note: 'Implement' } } });
assert.equal(progressText(null), '2/3 · Implement');
assert.ok(writes > openMapBefore, 'a semantic update invalidates an already open map');
const afterSemantic = writes;
semanticDelta({ changedRoot: { rootId: 'root-a', state: 'running', currentTool: 'Read', semantic: { done: 2, total: 3, note: 'Implement' } } });
assert.equal(writes, afterSemantic, 'activity-only changes do not invalidate the map');
semanticDelta({ changedRoot: { rootId: 'root-a', state: 'running', semantic: { done: 1, total: 3, plan: ['Inspect', 'Implement', 'Verify'] } } });
assert.equal(progressText(null), '1/3 · Implement', 'the next actual plan stage explains progress when no note is supplied');
semanticDelta({ changedRoot: { rootId: 'root-a', state: 'running', semantic: { done: 1, total: 3, note: 'Explicit note', plan: ['Inspect', 'Implement', 'Verify'] } } });
assert.equal(progressText(null), '1/3 · Explicit note', 'an explicit note takes precedence over the plan stage');
semanticDelta({ changedRoot: { rootId: 'root-a', state: 'running', semantic: { done: 3, total: 3, plan: ['Inspect', 'Implement', 'Verify'] } } });
assert.equal(progressText(null), '3/3 · Verify', 'completion can retain the actual final stage label');
semanticDelta({ changedRoot: { rootId: 'root-a', state: 'running', semantic: { done: 1, total: 3 } } });
assert.equal(renderProgress(null), null, 'no note or plan stage means no unexplained count or bar');
assert.equal(progressText(native), '1/4 · Native A');
assert.equal(progressText({ toolUseId: 'toolu_sibling' }), '2/5 · Native B');
semanticDelta({ changedScopes: { 'native-a': { done: 3, total: 4, note: 'Finish A' } } });
assert.equal(progressText(native), '3/4 · Finish A');
assert.equal(progressText({ toolUseId: 'toolu_sibling' }), '2/5 · Native B');
assert.equal(progressBar({ toolUseId: 'unknown' }), null);
assert.strictEqual(renderProgress({ toolUseId: 'unknown' }), null, 'no stages reported renders no element at all');
const delegatedRun = { ...liveRun, scopeId: 'delegated-scope', attemptId: 'delegated-attempt' };
fromHost({ type: 'ccx:agentRuns', runs: [delegatedRun] });
const delegatedEntry = [...mapValue.values()].find((e) => e.ccxAttemptId === 'delegated-attempt');
assert.ok(delegatedEntry && delegatedEntry.ccxScopeId === 'delegated-scope');
semanticDelta({ changedScopes: { 'delegated-scope': { done: 2, total: 7, note: 'Delegate' } } });
assert.equal(progressText(delegatedEntry), '2/7 · Delegate');
assert.equal(progressBar({ ...delegatedEntry, ccxAttemptId: 'other-attempt' }), null);
assert.equal(progressBar({ ...delegatedEntry, ccxScopeId: 'other-scope' }), null);
assert.equal(progressText({ toolUseId: 'toolu_sibling' }), '2/5 · Native B');
semanticDelta({ changedScopes: { 'native-a': null } });
assert.equal(progressBar(native), null, 'closed scopes lose their determinate bar');
semanticDelta({ changedRoot: { rootId: 'root-b', state: 'running' } });
assert.equal(progressBar(null), null, 'a new root without a plan has no inherited percentage');
semanticDelta({ changedRoot: { rootId: 'root-b', state: 'done', semantic: { done: 1, total: 3, note: 'Stopped early' } } });
assert.equal(progressBar(null).props.value, 1, 'terminal state does not fabricate completion');
assert.strictEqual(mapValue.get(native.taskId), native, 'invalidation preserves native entries');

// --- 5. the conversation's own subagent rows ---------------------------------------------------
//
// The timeline rows the app draws under a running turn — "Description: activity · tokens · tools ·
// time" — are the same launches the broker binds by tool_use id, so the stage a child reports sits
// under its row too: count · stage · a full-width bar, the root panel's grid at row size. Only
// broker-issued bindings select semantics, the bar is a sibling node the app's reconciliation never
// touches, and a bar whose row went away is swept on the next pass.

rowHost = new El('div');
pageDocument.body.appendChild(rowHost);
const timelineRow = (task, fiberProps) => {
    const row = new El('div');
    row.setAttribute('data-testid', 'focus-subagent-row');
    row['__reactFiber$tm'] = { memoizedProps: fiberProps || { task }, return: null };
    rowHost.appendChild(row);
    timelineRows.push(row);
    return row;
};
const rowBar = () => rowHost.children.find((c) => c.className === 'ccx-row-progress') || null;

const tlTask = { taskId: 'task_tl', toolUseId: 'toolu_tl', description: 'Нативный суб-агент' };
fromHost({ type: 'ccx:progressSnapshot', sessionId: semanticSession, brokerInstanceId: 'tl-broker', revision: 0,
    broker: { nativeScopes: { toolu_tl: { scopeId: 'scope-tl', runId: 'run-tl' } },
        semanticByScope: { 'scope-tl': { done: 1, total: 4, note: 'Reading' } } } });
const tlRow = timelineRow(tlTask);
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative] });
const tlBar = rowBar();
assert.ok(tlBar, 'a reporting subagent row gets a stage under it');
assert.ok(rowHost.children.indexOf(tlRow) < rowHost.children.indexOf(tlBar), 'the stage sits below its row');
assert.equal(tlBar.children[0].textContent, '1/4', 'the count leads the stage');
assert.equal(tlBar.children[1].textContent, 'Reading', 'the note names the stage');
assert.equal(tlBar.children[2].tagName, 'progress', 'a full-width bar closes the stage');
assert.equal(Number(tlBar.children[2].max), 4);
assert.equal(Number(tlBar.children[2].value), 1);

// A rendered copy can lack the tool id; the live task map supplies it by taskId.
session.subagentTasks.value = new Map([['task_tl', tlTask]]);
const bareRow = timelineRow({ taskId: 'task_tl' });
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative] });
const bareBar = rowHost.children[rowHost.children.indexOf(bareRow) + 1];
assert.ok(bareBar && bareBar.className === 'ccx-row-progress', 'a row without a tool id resolves its task by taskId');
session.subagentTasks.value = new Map();

// Broker deltas repaint the existing bar in place rather than re-creating it.
fromHost({ type: 'ccx:progressDelta', sessionId: semanticSession, brokerInstanceId: 'tl-broker', revision: 1,
    payload: { changedScopes: { 'scope-tl': { done: 2, total: 4, note: 'Reading' } } } });
assert.strictEqual(rowBar(), tlBar, 'a delta keeps the bar node');
assert.equal(tlBar.children[0].textContent, '2/4', 'the count follows the delta');
assert.equal(Number(tlBar.children[2].value), 2, 'the bar follows the delta');

// A bare count with no note and no plan explains nothing and is not drawn.
fromHost({ type: 'ccx:progressDelta', sessionId: semanticSession, brokerInstanceId: 'tl-broker', revision: 2,
    payload: { changedScopes: { 'scope-tl': { done: 1, total: 4 } } } });
assert.strictEqual(rowBar(), null, 'unexplained progress draws nothing');
assert.ok(!rowHost.children.includes(tlBar), 'the stale bar is removed');

// The next plan stage explains the count when the note is missing.
fromHost({ type: 'ccx:progressDelta', sessionId: semanticSession, brokerInstanceId: 'tl-broker', revision: 3,
    payload: { changedScopes: { 'scope-tl': { done: 1, total: 4, plan: ['A', 'B', 'C', 'D'] } } } });
assert.equal(rowBar().children[0].textContent, '1/4');
assert.equal(rowBar().children[1].textContent, 'B', 'the plan stage stands in for the note');

// A bar whose row went away — fold collapsed, session switched — does not linger.
const orphanBar = rowBar();
timelineRows.length = 0;
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative] });
assert.ok(!rowHost.children.includes(orphanBar), 'a bar without its row is swept');

// A row with no task behind it is left exactly as the app drew it.
const plainRow = timelineRow(null, { something: 1 });
fromHost({ type: 'ccx:agentRuns', runs: [liveRun, underNative] });
assert.strictEqual(rowBar(), null, 'a row with no task draws nothing');
assert.ok(rowHost.children.includes(plainRow), 'the row itself is untouched');

// A delegated run pairs through the map memo instead of a native scope: the call block names the
// tool_use id, the manifest names the scope, and the memo carries both.
const dlRun = { ...liveRun, session: 'd0d0d0d0-1111-2222-3333-444444444444', attemptId: 'att-dl',
    scopeId: 'scope-dl', startedAt: now - 20000, state: 'running' };
fromHost({ type: 'ccx:progressSnapshot', sessionId: semanticSession, brokerInstanceId: 'tl-broker', revision: 4,
    broker: { nativeScopes: {}, semanticByScope: { 'scope-dl': { done: 2, total: 3, note: 'Delegate' } } } });
fromHost({ type: 'ccx:agentRuns', runs: [dlRun, underNative] });
assert.equal(entry('ccx:toolu_live').ccxScopeId, 'scope-dl', 'the scoped delegated run claimed the visible call');
const dlRow = timelineRow({ taskId: 'task_dl', toolUseId: 'toolu_live' });
fromHost({ type: 'ccx:agentRuns', runs: [dlRun, underNative] });
const dlBar = rowHost.children[rowHost.children.indexOf(dlRow) + 1];
assert.ok(dlBar && dlBar.className === 'ccx-row-progress', 'a delegated row takes its stage from the map memo pairing');
assert.equal(dlBar.children[0].textContent, '2/3', 'the delegated count comes from its own scope');
assert.equal(dlBar.children[1].textContent, 'Delegate', 'the delegated note names its stage');

// The row stage ships its stylesheet with the rest of the progress styles.
const styles = pageDocument.head.children.map((c) => c.textContent).join('\n');
assert.match(styles, /\.ccx-row-progress\{/, 'the row stage has its stylesheet');

// Read actual patch records, not a copied regex, and evaluate only the matched row functions.
const recordStart = patcher.indexOf('    {\n        // Anchor the row');
const recordEnd = patcher.indexOf('    // --- Plugin channels', recordStart);
assert.ok(recordStart > 0 && recordEnd > recordStart);
const rowRecords = vm.runInNewContext('[' + patcher.slice(recordStart, recordEnd) + ']');
assert.equal(rowRecords.length, 2);
const fixtures = [
    'function Child({agent:a,waiting:w,onClick:c}){let s=status(a,w);return many("button",{type:"button",className:`${P.serverItem} ${Y.row}`,onClick:c,title:a.description,"data-agent-status":s,children:[many("span",{className:Y.rowTitle,children:[one(icon,{state:s}),one("span",{children:a.description})]}),one("span",{className:Y.rowMeta,children:one(Meta,{agent:a})})]})}',
    'function Root({session:s,onClick:c}){track();let title=s.summary.value||"This session",busy=s.visiblyBusy.value;return many("button",{type:"button",className:`${P.serverItem} ${Y.row} ${Y.rowMain}`,onClick:c,title:title,children:[many("span",{className:Y.rowTitle,children:[one(icon,{state:busy?"running":"idle"}),one("span",{children:title})]}),one("span",{className:Y.rowMeta,children:[model(s),tokens(s)].filter((v)=>v!==void 0).join(" · ")})]})}',
];
for (let i = 0; i < rowRecords.length; i++) {
    const record = rowRecords[i];
    assert.ok(record.find.test(fixtures[i]), 'structural fixture matches its actual record');
    const patched = fixtures[i].replace(record.find, record.replace);
    new vm.Script(patched);
    assert.ok(patched.includes('mapProgress('), 'the real JSX row receives a progress child');
    assert.ok(patched.includes('onClick:c'), 'stock row handlers stay intact');
}
const inputBefore = JSON.stringify(messages.value);
renderProgress(native);
renderProgress(null);
assert.equal(JSON.stringify(messages.value), inputBefore, 'rendering never rewrites input or CLI content');

console.log('OK — delegated runs, map row progress, scoped isolation, invalidation and structural patches');
