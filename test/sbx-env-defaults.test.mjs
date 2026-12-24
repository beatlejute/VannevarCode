import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const require = createRequire(import.meta.url);
const Module = require('node:module');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccx-sbx-defaults-'));
const runtime = path.join(home, '.claude', 'vannevar');
const profiles = path.join(home, '.claude', 'profiles');
fs.mkdirSync(runtime, { recursive: true });
fs.mkdirSync(profiles, { recursive: true });
for (const file of ['host.js', 'webview.js', 'model-preferences.js', 'model-catalog.js', 'progress-broker.js',
    'progress-reporting.js', 'native-progress.js', 'pi-cli.cjs', 'pi-mcp.cjs', 'pi-hooks.cjs', 'pi-plugins.cjs',
    'pi-context.cjs', 'channel-relay.js', 'sbx-controller.cjs', 'sbx-chat.cjs']) {
    try { fs.copyFileSync(new URL('../runtime/' + file, import.meta.url), path.join(runtime, file)); } catch {}
}
fs.writeFileSync(path.join(runtime, 'sbx.cjs'), `
const fs = require('fs'), path = require('path');
const cfg = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'sbx-fixture.json'), 'utf8'));
module.exports = {
    resolveSbx: () => '/bin/sbx',
    listEnvironments: async () => cfg().rows || [],
    probeEnvironment: async (name) => cfg().probe[name],
    readProfiles: async (name) => cfg().profiles[name] || { home: '/home/agent', envs: {} },
    readPiModels: async () => cfg().piModels || { available: false, stdout: '' },
    sandboxCommand: () => ({ file: process.execPath, args: ['-e', ''] }),
};
`);
const fixture = {
    rows: [],
    probe: {
        'claude-only': { name: 'claude-only', path: '/mounted', claudeAvailable: true, piAvailable: false },
        'both': { name: 'both', path: '/mounted', claudeAvailable: true, piAvailable: true },
        'profiled': { name: 'profiled', path: '/mounted', claudeAvailable: true, piAvailable: false },
        'pibox': { name: 'pibox', path: '/mounted', claudeAvailable: false, piAvailable: true },
    },
    piModels: { available: true, stdout: 'provider    model          context\npi-demo     demo-fast      128K\npi-demo     demo-pro       128K\n' },
    profiles: {
        profiled: { home: '/home/agent', envs: {
            p1: { ANTHROPIC_BASE_URL: 'https://guest.example/v1', ANTHROPIC_AUTH_TOKEN: 'guest-key' },
            p2: { ANTHROPIC_BASE_URL: 'https://guest2.example/v1' },
        } },
    },
};
fs.writeFileSync(path.join(home, 'sbx-fixture.json'), JSON.stringify(fixture));
fs.writeFileSync(path.join(profiles, 'p1.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://host-p1.example/v1' } }));
fs.writeFileSync(path.join(profiles, 'claude.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://leftover.example/v1' } }));

const vscode = {
    Uri: { file: p => ({ fsPath: p }) },
    window: { showWarningMessage: async () => undefined, showErrorMessage: () => {}, showInformationMessage: () => {} },
    workspace: {
        workspaceFolders: [{ uri: { fsPath: 'C:\\\\tmp\\\\project' } }],
        isTrusted: true,
        getConfiguration: () => ({ get: () => undefined }),
        getWorkspaceFolder: p => ({ uri: p }),
    },
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
    if (name === 'vscode') return vscode;
    if (name === 'os') return { ...os, homedir: () => home };
    return originalLoad.call(this, name, ...args);
};
const host = require(path.join(runtime, 'host.js'));
const listeners = [], posted = [];
const webview = { postMessage: m => { posted.push(m); return Promise.resolve(true); }, onDidReceiveMessage: fn => listeners.push(fn), onDidDispose() {} };
host.renderScript(webview, 'n');
const send = m => listeners.forEach(fn => fn(m));
const wait = ms => new Promise(r => setTimeout(r, ms));

send({ type: 'ccx:get' });
send({ type: 'ccx:sbxEnable', enabled: true });
await wait(80);
send({ type: 'ccx:sbxSelect', name: 'claude-only' });
await wait(80);
const applied = () => posted.filter(m => m.type === 'ccx:sbxApplied').at(-1);
assert.deepEqual(applied(), { type: 'ccx:sbxApplied', name: 'claude-only' }, 'a single available CLI is chosen automatically');
assert.equal(posted.filter(m => m.type === 'ccx:state').at(-1).active, 'claude', 'built-in Claude is the implicit profile');
const stateAfterClaudeOnly = posted.filter(m => m.type === 'ccx:state').at(-1);
assert.equal(stateAfterClaudeOnly.sbx.selected, 'claude-only');

send({ type: 'ccx:sbxSelect', name: 'both' });
await wait(80);
assert.equal(applied().choose, 'cli', 'two available CLIs without a saved default ask for a choice');
send({ type: 'ccx:setDefaultCli', cli: 'claude' });
await wait(30);
send({ type: 'ccx:sbxSelect', name: null });
await wait(80);
send({ type: 'ccx:setDefaultCli', cli: 'claude' });
await wait(30);
send({ type: 'ccx:sbxSelect', name: null });
await wait(80);
assert.equal(applied().choose, 'provider', 'host has two provider profiles and no default, so the provider is asked');
send({ type: 'ccx:setDefault', name: 'p1' });
await wait(30);
send({ type: 'ccx:sbxSelect', name: 'both' });
await wait(80);
assert.equal(applied().choose, undefined, 'the sandbox has its own default CLI and no provider choice needed');
assert.equal(posted.filter(m => m.type === 'ccx:state').at(-1).active, 'claude');
send({ type: 'ccx:sbxSelect', name: 'profiled' });
await wait(80);
assert.equal(applied().choose, 'provider', 'two guest profiles without a saved default ask which one');
send({ type: 'ccx:apply', name: 'p1' });
await wait(50);
assert.equal(posted.filter(m => m.type === 'ccx:state').at(-1).active, 'p1');
send({ type: 'ccx:modelPreference', profile: 'p1', action: 'pin', id: 'guest-m' });
await wait(30);
const prefs = JSON.parse(fs.readFileSync(path.join(runtime, 'model-preferences.json'), 'utf8'));
assert.deepEqual(prefs['@env:profiled:p1'].pinned, ['guest-m'], 'the sandbox pin is stored under its environment');
assert.equal(prefs.p1, undefined, 'the sandbox pin does not land in the host preference');
assert.ok(!('guest-key' in prefs), 'profile secrets are not stored in preferences');
// Host model prefs remain separate for the same profile name.
send({ type: 'ccx:sbxSelect', name: null });
await wait(80);
send({ type: 'ccx:apply', name: 'p1' });
await wait(40);
send({ type: 'ccx:modelPreference', profile: 'p1', action: 'pin', id: 'host-m' });
await wait(30);
const prefs2 = JSON.parse(fs.readFileSync(path.join(runtime, 'model-preferences.json'), 'utf8'));
assert.deepEqual(prefs2.p1.pinned, ['host-m']);
assert.deepEqual(prefs2['@env:profiled:p1'].pinned, ['guest-m']);
// Host state lists built-in claude and ignores the leftover claude.json.
const hostState = posted.filter(m => m.type === 'ccx:state').at(-1);
const builtin = hostState.profiles.filter(p => p.name === 'claude');
assert.equal(builtin.length, 1, 'claude appears once, built in');
assert.equal(builtin[0].baseUrl, '', 'a leftover claude.json is ignored');
assert.ok(hostState.profiles.some(p => p.name === 'p1'));
// A Pi-only sandbox surfaces its own Pi CLI providers and models, not host profiles.
send({ type: 'ccx:sbxSelect', name: 'pibox' });
await wait(120);
assert.equal(applied().choose, 'model');
assert.equal(applied().provider, 'pi-demo');
const piState = posted.filter(m => m.type === 'ccx:state').at(-1);
assert.equal(piState.active, 'pi:pi-demo');
assert.deepEqual(piState.profiles.map(p => p.name), ['claude', 'pi:pi-demo'], 'guest Pi providers replace host providers');
send({ type: 'ccx:models', profile: 'pi:pi-demo', requestId: 7 });
await wait(60);
const guestModels = posted.filter(m => m.type === 'ccx:modelsResult' && m.requestId === 7).at(-1);
assert.deepEqual(guestModels.models.map(m => m.id), ['demo-fast', 'demo-pro']);
console.log('PASS — per-environment CLI/provider defaults, pins and guest profiles stay separate');
Module._load = originalLoad;
fs.rmSync(home, { recursive: true, force: true });
process.exit(0);
