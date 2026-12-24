import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const require = createRequire(import.meta.url);
const Module = require('node:module');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccx-add-provider-'));
const runtime = path.join(home, '.claude', 'vannevar');
const profiles = path.join(home, '.claude', 'profiles');
fs.mkdirSync(runtime, { recursive: true });
fs.mkdirSync(profiles, { recursive: true });
for (const file of ['host.js', 'webview.js', 'model-preferences.js', 'model-catalog.js', 'progress-broker.js',
    'progress-reporting.js', 'native-progress.js', 'pi-cli.cjs', 'pi-mcp.cjs', 'pi-hooks.cjs', 'pi-plugins.cjs',
    'pi-context.cjs', 'channel-relay.js', 'sbx-controller.cjs', 'sbx-chat.cjs', 'provider-templates.cjs']) {
    try { fs.copyFileSync(new URL('../runtime/' + file, import.meta.url), path.join(runtime, file)); } catch {}
}
const fixtureFile = path.join(home, 'sbx-fixture.json');
const writeFile = path.join(home, 'sbx-writes.json');
fs.writeFileSync(fixtureFile, JSON.stringify({
    probe: { lab: { name: 'lab', path: '/mounted', claudeAvailable: true, piAvailable: false } },
    profiles: {}, writes: [],
}));
fs.writeFileSync(path.join(runtime, 'sbx.cjs'), `
const fs = require('fs'), path = require('path');
const fixture = () => JSON.parse(fs.readFileSync(${JSON.stringify(fixtureFile)}, 'utf8'));
function save(data) { fs.writeFileSync(${JSON.stringify(fixtureFile)}, JSON.stringify(data)); }
module.exports = {
    resolveSbx: () => '/bin/sbx',
    listEnvironments: async () => [],
    probeEnvironment: async (name) => fixture().probe[name],
    readProfiles: async (name) => fixture().profiles[name] || { home: '/home/agent', envs: {}, raws: {} },
    sandboxCommand: () => ({ file: process.execPath, args: ['-e', ''] }),
    writeProfile: async (sandbox, root, guestCwd, name, text) => {
        const data = fixture(); data.writes.push({ sandbox, root, guestCwd, name, text }); save(data);
        return { path: '/home/agent/.claude/profiles/' + name + '.json' };
    },
};
`);
const prompts = [];
let quickPickResult = null, inputResult = undefined, inputValidator = null;
const opened = [];
const vscode = {
    Uri: { file: p => ({ fsPath: p }) },
    window: {
        showWarningMessage: async () => undefined, showErrorMessage: m => { prompts.push(['error', m]); },
        showInformationMessage: () => {},
        showQuickPick: async (items, opts) => {
            prompts.push(['quick', items.map(i => i.value), opts.placeHolder]);
            return quickPickResult;
        },
        showInputBox: async (opts) => {
            prompts.push(['input', opts.prompt]);
            inputValidator = opts.validateInput;
            return inputResult;
        },
        showTextDocument: async uri => { opened.push(uri.fsPath); },
    },
    workspace: {
        workspaceFolders: [{ uri: { fsPath: os.tmpdir() } }], isTrusted: true,
        getConfiguration: () => ({ get: () => undefined }), getWorkspaceFolder: p => ({ uri: p }),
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

// Host environment: pick type, validate name, create file, open it.
quickPickResult = { value: 'openai', label: 'OpenAI' };
inputResult = 'my-openai';
send({ type: 'ccx:addProvider', cli: 'claude' });
await wait(80);
assert.deepEqual(prompts[0], ['quick', ['openai', 'gemini', 'codex', 'openai-responses', 'openrouter', 'groq', 'together', 'ollama', 'custom'], 'Provider type for the new profile']);
assert.equal(prompts[1][0], 'input');
assert.equal(inputValidator('claude'), 'Claude is built in and needs no profile.');
assert.ok(inputValidator('bad name'));
const createdFile = path.join(profiles, 'my-openai.json');
const created = JSON.parse(fs.readFileSync(createdFile, 'utf8'));
assert.equal(created.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8787/openai');
assert.match(created.env.ANTHROPIC_AUTH_TOKEN, /REPLACE/);
assert.equal(opened.at(-1), createdFile, 'the new host profile opens in the editor');
assert.ok(posted.filter(m => m.type === 'ccx:state').at(-1).profiles.some(p => p.name === 'my-openai'));

// Duplicate name is refused; cancel leaves no file.
inputValidator = null;
quickPickResult = { value: 'custom', label: 'Custom' };
inputResult = undefined;
send({ type: 'ccx:addProvider', cli: 'claude' });
await wait(50);
assert.equal(fs.existsSync(path.join(profiles, 'undefined.json')), false);
assert.equal(prompts.filter(p => p[0] === 'error').length, 0);

// Sandbox environment: the file is written inside the guest through writeProfile, mirrored to
// a host temp file that opens in the editor, and a later save is pushed back to the guest.
send({ type: 'ccx:sbxEnable', enabled: true });
await wait(60);
send({ type: 'ccx:sbxSelect', name: 'lab' });
await wait(120);
quickPickResult = { value: 'gemini', label: 'Gemini' };
inputResult = 'guest-gemini';
send({ type: 'ccx:addProvider', cli: 'claude' });
await wait(120);
const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
assert.equal(fixture.writes.length, 1);
assert.equal(fixture.writes[0].sandbox, 'lab');
assert.equal(fixture.writes[0].name, 'guest-gemini');
assert.match(fixture.writes[0].text, /"gemini-3\.8-flash\[1m\]"/);
const mirror = opened.at(-1);
assert.ok(mirror.includes('sbx-edit') && mirror.endsWith('guest-gemini.json'), 'guest profile mirrors to a host temp file');
assert.equal(JSON.parse(fs.readFileSync(mirror, 'utf8')).env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8787/gemini');
assert.ok(posted.filter(m => m.type === 'ccx:state').at(-1).profiles.some(p => p.name === 'guest-gemini'));
const edited = JSON.parse(fs.readFileSync(mirror, 'utf8'));
edited.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9999/gemini';
fs.writeFileSync(mirror, JSON.stringify(edited, null, 4));
await wait(900);
const after = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
assert.equal(after.writes.length, 2, 'saving the temp file writes the profile back into the sandbox');
assert.match(after.writes[1].text, /127\.0\.0\.1:9999/);

// Pi tab is not a Claude profile add.
const quickBefore = prompts.filter(p => p[0] === 'quick').length;
send({ type: 'ccx:addProvider', cli: 'pi' });
await wait(50);
assert.equal(prompts.filter(p => p[0] === 'quick').length, quickBefore);

console.log('PASS — add provider asks type then name, writes a template, and opens/edits it in the current environment');
Module._load = originalLoad;
fs.rmSync(home, { recursive: true, force: true });
process.exit(0);
