import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, cpSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import vm from 'node:vm';
import net from 'node:net';
import { ProgressClient } from '../runtime/mcp/progress-client.mjs';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const os = require('node:os');
const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'vannevar-progress-launch-')));
const runtime = path.join(home, '.claude', 'vannevar');
mkdirSync(runtime, { recursive: true });
cpSync(new URL('../runtime/host.js', import.meta.url), path.join(runtime, 'host.cjs'));
cpSync(new URL('../runtime/progress-broker.js', import.meta.url), path.join(runtime, 'progress-broker.js'));
cpSync(new URL('../runtime/progress-reporting.js', import.meta.url), path.join(runtime, 'progress-reporting.js'));
cpSync(new URL('../runtime/native-progress.js', import.meta.url), path.join(runtime, 'native-progress.js'));
writeFileSync(path.join(runtime, 'webview.js'), '// isolated page');
const load = Module._load;
const config = { enabled: true };
let host;
const clients = [];
const sockets = [];
function loadHost() {
    Module._load = function (id, ...args) {
        if (id === 'vscode') return {
            workspace: { isTrusted:true, getConfiguration: () => ({ get: (key, fallback) => key === 'progress.enabled' ? config.enabled : key === 'progress.nativeSemantic' ? config.nativeSemantic === true : fallback }) },
            Uri: { file: (file) => ({ fsPath: file }) },
        };
        if (id === 'os') return { ...os, homedir: () => home };
        return load.call(this, id, ...args);
    };
    try {
        delete require.cache[require.resolve(path.join(runtime, 'host.cjs'))];
        return require(path.join(runtime, 'host.cjs'));
    } finally { Module._load = load; }
}

function loadPage(webview, sent) {
    class El {
        constructor() { this.children = []; this.dataset = {}; this.style = {}; }
        setAttribute() {}
        getAttribute() { return null; }
        appendChild(child) { this.children.push(child); return child; }
        addEventListener() {}
        querySelector() { return null; }
        querySelectorAll() { return []; }
    }
    const document = {
        body: new El(), head: new El(), createElement: () => new El(),
        querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, removeEventListener() {},
        createTreeWalker: () => ({ nextNode: () => null }),
    };
    const listeners = [];
    const window = {
        document, addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
        removeEventListener() {}, getSelection: () => null,
        setTimeout: (fn) => ({ fn }), clearTimeout() {},
    };
    const posted = [];
    const context = vm.createContext({
        window, document, console, setTimeout: window.setTimeout, clearTimeout() {},
        setInterval: () => ({}), clearInterval() {}, navigator: {},
        MutationObserver: class { observe() {} disconnect() {} },
        Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, NodeFilter: { SHOW_TEXT: 4 },
        acquireVsCodeApi: () => ({
            postMessage(message) { const copy = structuredClone(message); posted.push(copy); webview.receive(copy); },
            getState: () => ({}), setState() {},
        }),
    });
    vm.runInContext(readFileSync(new URL('../runtime/webview.js', import.meta.url), 'utf8'), context);
    const deliver = (message) => { for (const fn of listeners) fn({ data: structuredClone(message) }); };
    webview.postMessage = (message) => { sent.push(message); deliver(message); return Promise.resolve(true); };
    for (const message of [...sent]) deliver(message);
    return { posted, mount: (session) => window.__ccx.onRegistry(null, null, session) };
}

try {
    host = loadHost();
    function view(channelId) {
        const sent = [];
        const webview = {
            __ccxChannelId: channelId,
            postMessage: (m) => { sent.push(m); return Promise.resolve(true); },
            onDidReceiveMessage: (handler) => { webview.receive = handler; return { dispose() {} }; },
        };
        host.renderScript(webview, 'nonce');
        return { webview, sent };
    }
    const first = view('one');
    const second = view('two');
    const input1 = {};
    const input2 = {};
    const manager = { pendingChannels: new Map([['one', { in: input1 }], ['two', { in: input2 }]]) };
    const opts1 = {};
    const opts2 = {};
    const ambient = { ...process.env, VANNEVAR_PROGRESS_CAP: 'inherited-invalid', VANNEVAR_PROGRESS_ENDPOINT: 'inherited-invalid' };
    const attachedHost = host;
    host = loadHost();
    const env1 = host.envFor(ambient, undefined, opts1, { manager, input: input1 });
    const env2 = host.envFor(ambient, undefined, opts2, { manager, input: input2 });
    assert.match(opts1.sessionId, /^[0-9a-f-]{36}$/);
    assert.notEqual(opts1.sessionId, opts2.sessionId);
    assert.notEqual(env1.VANNEVAR_PROGRESS_CAP, env2.VANNEVAR_PROGRESS_CAP);
    assert.equal(first.webview.__ccxSessionId, opts1.sessionId);
    assert.equal(second.webview.__ccxSessionId, opts2.sessionId);
    assert.ok(env1.VANNEVAR_PROGRESS_ENDPOINT);
    assert.notEqual(env1.VANNEVAR_PROGRESS_CAP, 'inherited-invalid');
    const repeated = host.envFor(ambient, undefined, opts1, { manager, input: input1 });
    assert.equal(repeated.VANNEVAR_PROGRESS_CAP, env1.VANNEVAR_PROGRESS_CAP);
    const probe = host.envFor(ambient, undefined, {}, { manager, input: {} });
    assert.equal(Object.keys(probe).some((key) => key.startsWith('VANNEVAR_PROGRESS_')), false);
    const unmatched = host.envFor(ambient, undefined, {});
    assert.equal(Object.keys(unmatched).some((key) => key.startsWith('VANNEVAR_PROGRESS_')), false);

    // A tab that was closed leaves a panel whose webview cannot even be read: VS Code flags the panel
    // disposed before onDidDispose fires, and every getter throws from then on. The next launch must
    // still receive its credentials, and the dead panel must leave the list.
    const deadPanel = { get webview() { throw new Error('Webview is disposed'); } };
    globalThis.__ccxState.panels.set(deadPanel, {});
    const third = view('three');
    const input3 = {};
    manager.pendingChannels.set('three', { in: input3 });
    const opts3 = {};
    const env3 = host.envFor(ambient, undefined, opts3, { manager, input: input3 });
    assert.ok(env3.VANNEVAR_PROGRESS_ENDPOINT, 'a disposed panel must not strip the progress environment');
    assert.ok(env3.VANNEVAR_PROGRESS_CAP);
    assert.equal(third.webview.__ccxSessionId, opts3.sessionId);
    assert.equal(globalThis.__ccxState.panels.has(deadPanel), false, 'the disposed panel is dropped');

    // A capability belongs to the tab it was issued for. When that tab is gone, the next tab to
    // resume the session must get a usable one instead of inheriting a token nothing can present.
    const leaving = view('four');
    const input4 = {};
    manager.pendingChannels.set('four', { in: input4 });
    const opts4 = {};
    const env4 = host.envFor(ambient, undefined, opts4, { manager, input: input4 });
    const resumedId = opts4.sessionId;
    assert.ok(env4.VANNEVAR_PROGRESS_CAP);
    // Without a transcript on disk envFor drops the resume and starts a fresh session instead.
    mkdirSync(path.join(home, '.claude', 'projects', 'probe'), { recursive: true });
    writeFileSync(path.join(home, '.claude', 'projects', 'probe', resumedId + '.jsonl'), '');
    Object.defineProperty(leaving.webview, 'options', { get() { throw new Error('Webview is disposed'); } });
    const arriving = view('five');
    const input5 = {};
    manager.pendingChannels.set('five', { in: input5 });
    const opts5 = { resume: resumedId };
    const env5 = host.envFor(ambient, resumedId, opts5, { manager, input: input5 });
    assert.equal(arriving.webview.__ccxSessionId, resumedId);
    assert.ok(env5.VANNEVAR_PROGRESS_CAP, 'a session whose tab is gone must get a capability in the next tab');
    assert.notEqual(env5.VANNEVAR_PROGRESS_CAP, env4.VANNEVAR_PROGRESS_CAP);
    const clientPath = new URL('../runtime/mcp/progress-client.mjs', import.meta.url).href;
    const code = `import {createProgressClient} from ${JSON.stringify(clientPath)}; const c=createProgressClient(); const r=await c.report({done:0,total:3,plan:['one','two','three']}); c.close(); if(!r.accepted) { console.error(r.reason);process.exitCode=1; }`;
    const snapshot = first.sent.find((m) => m.type === 'ccx:progressSnapshot');
    assert.ok(snapshot?.runtimeEpoch);
    const page = loadPage(first.webview, first.sent);
    const session = {
        id: opts1.sessionId, busy: { value: true }, subagentTasks: new Map(),
        messages: { value: [{ type: 'user', uuid: 'user-one',
            content: [{ content: { type: 'text', text: 'check launch progress' } }] }] },
    };
    page.mount(session);
    const projection = page.posted.findLast((m) => m.type === 'ccx:progressRuntime' && m.projection?.root);
    assert.ok(projection, 'the real page must publish a rendered user turn');
    const owner = globalThis.__ccxState.progress;
    assert.equal(owner.sessionProjections.get(opts1.sessionId).root.rootId, projection.projection.root.rootId);
    const client = new ProgressClient(env1);
    clients.push(client);
    const result = await client.report({ done: 0, total: 3, plan: ['one', 'two', 'three'] });
    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.ok(first.sent.some((m) => m.type === 'ccx:progressDelta' && m.payload.changedRoot?.semantic?.total === 3));
    const broker = owner.broker;
    const subscription = owner.brokerSubscription;
    const thirdHost = loadHost();
    const thirdEnv = thirdHost.envFor(ambient, undefined, opts1, { manager, input: input1 });
    assert.equal(globalThis.__ccxState.progress, owner);
    assert.equal(owner.broker, broker);
    assert.equal(owner.brokerSubscription, subscription);
    assert.equal(thirdEnv.VANNEVAR_PROGRESS_CAP, env1.VANNEVAR_PROGRESS_CAP);
    assert.equal(thirdEnv.VANNEVAR_PROGRESS_ENDPOINT, env1.VANNEVAR_PROGRESS_ENDPOINT);
    // Hold a connection across the real page's root switch to send an old generation once.
    const socket = net.createConnection(env1.VANNEVAR_PROGRESS_ENDPOINT);
    sockets.push(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    const frames = [];
    let wake;
    socket.on('data', (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
            frames.push(JSON.parse(buffer.slice(0, newline)));
            buffer = buffer.slice(newline + 1);
        }
        wake?.();
    });
    async function frame(type) {
        const deadline = setTimeout(() => { socket.destroy(new Error('frame timeout')); }, 3000);
        try {
            while (!frames.some((m) => m.type === type)) {
                await new Promise((resolve, reject) => {
                    wake = resolve;
                    socket.once('error', reject);
                });
            }
            return frames.splice(frames.findIndex((m) => m.type === type), 1)[0];
        } finally { clearTimeout(deadline); wake = null; }
    }
    socket.write(JSON.stringify({ type: 'hello', protocol: 2, cap: env1.VANNEVAR_PROGRESS_CAP, pid: process.pid }) + '\n');
    const hello = await frame('helloAck');
    session.messages.value.push({ type: 'user', uuid: 'user-two',
        content: [{ content: { type: 'text', text: 'check next turn' } }] });
    page.mount(session);
    // The page coalesces rapid remounts; its own clock, not host ordering, gates this publish.
    await new Promise((resolve) => setTimeout(resolve, 110));
    page.mount(session);
    assert.notEqual(owner.broker.snapshot(opts1.sessionId).root.generation, hello.rootGeneration);
    socket.write(JSON.stringify({ type: 'report', rootGeneration: hello.rootGeneration, done: 1, total: 3 }) + '\n');
    const stale = await frame('ack');
    assert.equal(stale.accepted, false);
    assert.equal(stale.reason, 'stale_generation');
    socket.destroy();
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: env1, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stderr.on('data', (data) => { output += data; });
    const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(status, 0, output);
    mkdirSync(path.join(runtime,'mcp'),{recursive:true});
    for (const file of ['pi-cli.cjs','pi-mcp.cjs','mcp/agent-server.mjs','mcp/progress-client.mjs'])
        cpSync(new URL('../runtime/'+file,import.meta.url),path.join(runtime,file));
    process.env.VANNEVAR_PI_BIN=path.join(home,'fixture.cjs');
    writeFileSync(process.env.VANNEVAR_PI_BIN,'process.exit(0)');
    const pi=view('pi');const piInput={};manager.pendingChannels.set('pi',{in:piInput});
    pi.webview.receive({type:'ccx:apply',name:'pi:demo',model:'fixture'});
    pi.webview.receive({type:'launch_claude',channelId:'pi'});
    config.nativeSemantic=true;
    const piContext={manager,input:piInput};
    const piOpts={};const piEnv=host.envFor(ambient,undefined,piOpts,piContext);
    assert.equal(piContext.nativeBridge,undefined,'Pi uses root progress reports without the Claude native classifier');
    const tool=piOpts.mcpServers.vannevar;
    assert.equal(tool.env.VANNEVAR_PROGRESS_CAP,piEnv.VANNEVAR_PROGRESS_CAP);
    assert.ok(piOpts.allowedTools.includes('mcp__vannevar__progress'));
    const piPage=loadPage(pi.webview,pi.sent);
    piPage.mount({id:piOpts.sessionId,busy:{value:true},subagentTasks:new Map(),messages:{value:[{type:'user',uuid:'pi-user',content:[{content:{type:'text',text:'Pi progress'}}]}]}});
    const server=spawn(tool.command,tool.args,{env:{...tool.env,HOME:home,USERPROFILE:home,SystemRoot:process.env.SystemRoot},stdio:['pipe','pipe','pipe']});
    let response='',serverError='';server.stdout.on('data',chunk=>response+=chunk);server.stderr.on('data',chunk=>serverError+=chunk);
    const answer=new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('MCP progress timed out: '+response+' '+serverError.slice(-300))),20000);
        const fail=error=>{clearTimeout(timer);reject(error);};
        server.once('error',fail);
        server.once('exit',(code,signal)=>{if(!response.includes('\n')) fail(Error('MCP progress exited '+code+' '+signal+' '+serverError.slice(-300)));});
        server.stdout.on('data',()=>{if(response.includes('\n')) {clearTimeout(timer);resolve();}});
    });
    try {
        server.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'progress',arguments:{done:0,total:3,plan:['one','two','three']}}})+'\n');
        await answer;assert.match(response,/Progress reported \(accepted\)/);
    } finally { server.kill(); }
    config.enabled = false;
    const disabled = host.envFor(ambient, undefined, {}, { manager, input: input1 });
    assert.equal(Object.keys(disabled).some((key) => key.startsWith('VANNEVAR_PROGRESS_')), false);
    assert.equal(owner.broker, null);
    assert.equal(owner.brokerSubscription, null);
    assert.equal(owner.runtimeEpochs.size, 0);
    assert.equal(owner.sessionProjections.size, 0);
    assert.equal(owner.inactiveSessionTimers.size, 0);
    assert.equal(owner.disableLatched, true);
    const disabledCount = first.sent.filter((m) => m.disabled).length;
    loadHost().envFor(ambient, undefined, {}, { manager, input: input1 });
    assert.equal(first.sent.filter((m) => m.disabled).length, disabledCount);
    assert.equal(globalThis.__ccxState.progress, owner);
    attachedHost.closeProgressBroker();
    console.log('OK — reloads share progress ownership, real page reports reach the launch broker, stale generations stay rejected');
} finally {
    Module._load = load;
    for (const client of clients) client.close();
    for (const socket of sockets) socket.destroy();
    host?.closeProgressBroker();
    const state = globalThis.__ccxState;
    if (state) {
        for (const key of ['extensionsWatcher', 'agentRunsWatcher', 'settingsWatcher', 'bindingsWatcher', 'defaultWatcher', 'profilesWatcher', 'healthWatcher', 'piHealthWatcher', 'modelWatcher', 'piBindingsWatcher', 'cliWatcher']) state[key]?.close();
        clearTimeout(state.agentRunsTimer);
    }
    rmSync(home, { recursive: true, force: true });
}
