import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
const require = createRequire(import.meta.url);
const Module = require('node:module');
const os = require('node:os');
const home = mkdtempSync(join(tmpdir(), 'model-host-'));
const runtime = join(home, '.claude', 'vannevar');
const profiles = join(home, '.claude', 'profiles');
mkdirSync(runtime, { recursive: true });
mkdirSync(profiles, { recursive: true });
for (const file of ['host.js', 'model-preferences.js', 'model-catalog.js', 'progress-broker.js', 'webview.js']) {
    copyFileSync(new URL('../runtime/' + file, import.meta.url), join(runtime, file));
}
const originalLoad = Module._load;
const originalFetch = globalThis.fetch;
const vscode = { Uri: { file: p => ({ fsPath: p }) }, window: { showWarningMessage() {}, showErrorMessage() {} },
    workspace: { getConfiguration: () => ({ get: () => false }) } };
Module._load = (name, ...args) => name === 'vscode' ? vscode : name === 'os' ? { ...os, homedir: () => home } : originalLoad(name, ...args);
let requests = 0;
globalThis.fetch = async () => { requests++; return { ok: true, json: async () => ({ data: [{ id: 'alpha', display_name: 'Alpha' }] }) }; };
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
let adapterStub = null;
try {
    writeFileSync(join(profiles, 'provider.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example/v1' } }));
    writeFileSync(join(profiles, 'configured.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://configured.example/v1', ANTHROPIC_DEFAULT_OPUS_MODEL: 'gamma' } }));
    const host = require(join(runtime, 'host.js'));
    const listeners = [], posted = [];
    const webview = { postMessage: m => { posted.push(m); return Promise.resolve(true); }, onDidReceiveMessage: fn => listeners.push(fn), onDidDispose() {} };
    host.renderScript(webview, 'nonce');
    const send = message => listeners.forEach(fn => fn(message));
    send({ type: 'ccx:apply', name: 'provider' });
    send({ type: 'ccx:models', profile: 'provider', requestId: 1 });
    await settle();
    const catalog = posted.find(m => m.type === 'ccx:modelsResult' && m.requestId === 1);
    assert.equal(catalog.available, true);
    assert.equal(catalog.models[0].id, 'alpha');
    send({ type: 'ccx:models', profile: 'provider', requestId: 2 });
    await settle();
    assert.equal(requests, 1, 'same-profile discovery should use bounded cache');
    send({ type: 'ccx:modelPreference', profile: 'provider', action: 'pin', id: 'alpha' });
    send({ type: 'ccx:modelPreference', profile: 'provider', action: 'default', id: 'alpha' });
    await settle();
    const saved = JSON.parse(readFileSync(join(runtime, 'model-preferences.json'), 'utf8'));
    assert.deepEqual(saved.provider, { pinned: ['alpha'], defaultModel: 'alpha' });
    const next = {};
    host.envFor({}, undefined, next);
    assert.equal(next.model, 'alpha', 'new launch options carry the exact provider default');
    const id = 'aaaaaaaa-1111-4222-8333-444444444444';
    const projects = join(home, '.claude', 'projects', 'test');
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, id + '.jsonl'), '{"type":"user"}\n');
    const input = {};
    const context = { manager: { pendingChannels: new Map([['ch', { in: input }]]) }, input };
    send({ type: 'launch_claude', channelId: 'ch', resume: id });
    const switched = { resume: id, model: 'old-provider-model' };
    host.envFor({}, id, switched, context);
    assert.equal(switched.model, 'alpha', 'explicit provider switch uses new provider default');
    send({ type: 'launch_claude', channelId: 'ch', resume: id });
    const resumed = { resume: id, model: 'explicit-choice' };
    host.envFor({}, id, resumed, context);
    assert.equal(resumed.model, 'alpha', 'resume without a stored session choice applies the profile default');
    send({ type: 'ccx:modelSelected', profile: 'provider', sessionId: id, model: 'beta' });
    send({ type: 'launch_claude', channelId: 'ch', resume: id });
    const selected = { resume: id, model: 'explicit-choice' };
    host.envFor({}, id, selected, context);
    assert.equal(selected.model, 'beta', 'explicit session selection is restored on resume');
    send({ type: 'ccx:apply', name: 'provider' });
    send({ type: 'launch_claude', channelId: 'ch', resume: id });
    const switchedBack = { resume: id, model: 'beta' };
    host.envFor({}, id, switchedBack, context);
    assert.equal(switchedBack.model, 'alpha', 'an explicit provider switch resets to the profile default');
    send({ type: 'ccx:apply', name: 'configured' });
    const fallback = {};
    host.envFor({}, undefined, fallback);
    assert.equal(fallback.model, 'gamma', 'profiles without preferences use their configured model');
    const adapterRequests = [];
    adapterStub = http.createServer((req, res) => {
        adapterRequests.push({ url: req.url, auth: req.headers.authorization });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ available: true, models: [{ id: 'proxy-model', name: 'Proxy Model' }] }));
    });
    await new Promise((resolve) => adapterStub.listen(0, '127.0.0.1', resolve));
    const adapterPort = adapterStub.address().port;
    writeFileSync(join(profiles, 'localproxy.json'), JSON.stringify({
        env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${adapterPort}/openai`, ANTHROPIC_AUTH_TOKEN: 'real-key' },
    }));
    send({ type: 'ccx:apply', name: 'localproxy' });
    send({ type: 'ccx:models', profile: 'localproxy', requestId: 7 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const localResult = posted.find(m => m.type === 'ccx:modelsResult' && m.requestId === 7);
    assert.equal(localResult.available, true, 'adapter-routed profile returns its catalog');
    assert.equal(localResult.models[0].id, 'proxy-model');
    assert.equal(adapterRequests[0].url, '/openai/models');
    assert.equal(adapterRequests[0].auth, 'Bearer real-key');
    writeFileSync(join(profiles, 'placeholder.json'), JSON.stringify({
        env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${adapterPort}/openai`, ANTHROPIC_AUTH_TOKEN: 'sk-REPLACE-WITH-YOUR-OPENAI-KEY' },
    }));
    send({ type: 'ccx:apply', name: 'placeholder' });
    send({ type: 'ccx:models', profile: 'placeholder', requestId: 8 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const placeholderResult = posted.find(m => m.type === 'ccx:modelsResult' && m.requestId === 8);
    assert.equal(placeholderResult.available, false);
    assert.match(placeholderResult.error, /placeholder/i);
    send({ type: 'ccx:modelPreference', profile: 'stale-provider', action: 'default', id: 'bad' });
    assert.equal(JSON.parse(readFileSync(join(runtime, 'model-preferences.json'), 'utf8')).provider.defaultModel, 'alpha');
    console.log('model host integration passed');
} finally {
    if (adapterStub) adapterStub.close();
    Module._load = originalLoad;
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
}
process.exit(0);
