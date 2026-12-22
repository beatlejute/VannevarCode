// Unified panel host process: owns the real CLI adapters, canonical session
// history, permissions, child runs and durable panel state. It communicates
// with the extension webview bridge over newline-delimited JSON on stdio.

import {createServer} from 'node:http';
import {copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import readline from 'node:readline';
import {createScratchRun} from '../core/isolation.mjs';
import {createAdapter as createClaudeAdapter, ENGINE_ID as CLAUDE_ENGINE_ID} from '../adapters/claude.mjs';
import piAdapter, {ENGINE_ID as PI_ENGINE_ID} from '../adapters/pi.mjs';
import {SYNTHETIC_TOKEN, defaultCliCandidates} from '../adapters/native-http-harness.mjs';

const storageDir = process.argv[2] || path.join(process.cwd(), '.vannevar-panel-state');
const sessionFile = path.join(storageDir, 'panel-session.json');
mkdirSync(storageDir, {recursive: true});
let settings = {};
let profiles = new Map();
let fixtureServer = null;
let fixtureUrl = null;
let fixtureTool = {filePath: path.join(storageDir, 'fixture-tool.txt'), content: 'panel-allowed-content'};
let session = {logicalSessionId: `panel-${randomUUID()}`, selectedProfileId: null, history: [], children: [], nativeRefs: {}, runRoot: null};
let active = null;
let activeChild = null;
let pendingPermissions = new Map();
let childCounter = 0;
const copiedSecretFiles = [];
function cleanupCopiedSecrets() { for (const f of copiedSecretFiles) { try { if (existsSync(f)) unlinkSync(f); } catch {} } }

function post(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}
function saveSession() {
    try {
        writeFileSync(sessionFile, JSON.stringify(session, null, 2), 'utf8');
    } catch {}
}
function loadSession() {
    try {
        const parsed = JSON.parse(readFileSync(sessionFile, 'utf8'));
        if (parsed && typeof parsed === 'object') session = {...session, ...parsed};
    } catch {}
}
function ensureRunRoot() {
    if (session.runRoot && existsSync(session.runRoot)) return session.runRoot;
    session.runRoot = createScratchRun('panel-');
    saveSession();
    return session.runRoot;
}
function publicState() {
    return {
        logicalSessionId: session.logicalSessionId,
        profiles: [...profiles.values()].map((p) => ({id: p.id, label: p.label || `${p.engine} · ${p.providerProfileId} · ${p.modelId}`, engine: p.engine, providerProfileId: p.providerProfileId, modelId: p.modelId, fixture: p.fixture === true, tool: p.tool || null})),
        selectedProfileId: session.selectedProfileId,
        history: session.history,
        children: session.children,
        nativeRefs: session.nativeRefs,
        activeEngine: active ? active.profile.engine : null,
        activeProfileId: active ? active.profile.id : null,
        fixtureProvider: Boolean(fixtureUrl),
    };
}
function renderContext() {
    const lines = session.history.filter((m) => m.text).map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`).join('\n');
    if (!lines) return null;
    return {text: `Conversation so far:\n${lines}`, fromSeq: 1, toSeq: session.history.length};
}
function resolveNodeRuntime() {
    if (process.env.VANNEVAR_NODE_BIN && existsSync(process.env.VANNEVAR_NODE_BIN)) return process.env.VANNEVAR_NODE_BIN;
    const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const candidates = [
        ...pathDirs.map((dir) => path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node')),
        'C:/nvm4w/nodejs/node.exe',
        'C:/Program Files/nodejs/node.exe',
        'C:/Program Files (x86)/nodejs/node.exe',
        '/usr/local/bin/node',
        '/usr/bin/node',
    ];
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    return process.execPath;
}
function cliFor(profile) {
    if (profile.cliPath) return profile.cliPath;
    const candidates = defaultCliCandidates(profile.engine);
    for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
    return profile.engine === 'claude' ? 'claude' : 'pi';
}
function readJsonFile(file) {
    try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}
function safeProfilePart(value) {
    return String(value || 'profile').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
}
function claudeHomeDir() { return path.join(os.homedir(), '.claude'); }
function piAgentHomeDir() { return path.join(os.homedir(), '.pi', 'agent'); }
function discoverClaudeProfiles() {
    const dir = path.join(claudeHomeDir(), 'profiles');
    const names = [];
    try {
        for (const f of readdirSyncSafe(dir)) if (f.endsWith('.json')) names.push(f.slice(0, -5));
    } catch {}
    const defaultName = readJsonFile(path.join(claudeHomeDir(), 'vannevar', 'default-profile.json'))?.name || null;
    names.sort((a, b) => {
        if (a === defaultName) return -1;
        if (b === defaultName) return 1;
        return a.localeCompare(b);
    });
    const out = [];
    for (const name of names) {
        const data = readJsonFile(path.join(dir, `${name}.json`));
        const env = data && typeof data.env === 'object' && data.env ? data.env : {};
        const baseUrl = typeof env.ANTHROPIC_BASE_URL === 'string' && env.ANTHROPIC_BASE_URL ? env.ANTHROPIC_BASE_URL : null;
        const token = (typeof env.ANTHROPIC_AUTH_TOKEN === 'string' && env.ANTHROPIC_AUTH_TOKEN) || (typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY) || null;
        const modelId = (typeof env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'string' && env.ANTHROPIC_DEFAULT_OPUS_MODEL) || (typeof env.ANTHROPIC_MODEL === 'string' && env.ANTHROPIC_MODEL) || (typeof env.ANTHROPIC_DEFAULT_SONNET_MODEL === 'string' && env.ANTHROPIC_DEFAULT_SONNET_MODEL) || (typeof env.ANTHROPIC_DEFAULT_HAIKU_MODEL === 'string' && env.ANTHROPIC_DEFAULT_HAIKU_MODEL) || null;
        if (!baseUrl && !token) continue;
        const envStrings = Object.fromEntries(Object.entries(env).filter(([key, value]) => typeof value === 'string' && value));
        out.push({
            id: `claude/${name}`,
            label: `Claude · ${name} · ${modelId || 'CLI default'}`,
            engine: 'claude',
            providerProfileId: name,
            modelId: modelId || null,
            baseUrl,
            token: null,
            env: envStrings,
            fixture: false,
            legacyDefault: name === defaultName,
        });
    }
    return out;
}
function readdirSyncSafe(dir) {
    try { return readdirSync(dir); } catch { return []; }
}
function discoverPiProfiles() {
    const out = [];
    const cli = cliFor({engine: 'pi', fixture: false, cliPath: null});
    let listing = '';
    try {
        listing = execFileSync(resolveNodeRuntime(), [cli, '--list-models'], {
            encoding: 'utf8',
            timeout: 15000,
            env: {...process.env, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1'},
            windowsHide: true,
        });
    } catch { return out; }
    for (const raw of String(listing).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('provider')) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 2) continue;
        const providerId = parts[0];
        const modelId = parts[1];
        if (!providerId || !modelId || modelId === 'model') continue;
        const id = `pi/${providerId}/${modelId}`;
        out.push({id, label: `Pi · ${providerId} · ${modelId}`, engine: 'pi', providerProfileId: providerId, modelId, fixture: false});
    }
    return out;
}

function providerBaseUrl(profile) {
    if (profile.fixture) return `${fixtureUrl}/${profile.engine === 'claude' ? 'claude' : 'pi'}/api/anthropic`;
    return profile.baseUrl || null;
}
function providerToken(profile) {
    return profile.token || (profile.fixture ? SYNTHETIC_TOKEN : null);
}

function startFixtureServer() {
    const server = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) {
            body += chunk;
            if (body.length > 2_000_000) {
                res.writeHead(413).end();
                return;
            }
        }
        if (req.method === 'HEAD') {
            res.writeHead(200, {'content-length': '0'}).end();
            return;
        }
        let json = {};
        try { json = JSON.parse(body); } catch {}
        const model = json.model || 'synthetic-model';
        const messages = Array.isArray(json.messages) ? json.messages : [];
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        let userText = '';
        if (lastUser) {
            if (typeof lastUser.content === 'string') userText = lastUser.content;
            else if (Array.isArray(lastUser.content)) userText = lastUser.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
        }
        const hasToolResult = messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
        const toolNames = Array.isArray(json.tools) ? json.tools.map((t) => t.name).filter(Boolean) : [];
        const wantsWrite = toolNames.includes('Write') && !hasToolResult;
        const wantsSlow = /\bSLOW\b/i.test(userText) || /\bLONG\b/i.test(userText);
        const cleanPrompt = userText.includes('\n\n') ? userText.slice(userText.lastIndexOf('\n\n') + 2) : userText;
        const text = hasToolResult ? 'Tool completed' : `Echo from fixture provider: ${cleanPrompt.slice(0, 200)}`;
        const sse = (chunks, delayMs = 0) => {
            res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
            const emit = (type, value) => { if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify({type, ...value})}\n\n`); };
            const msg = {id: `msg_fixture_${Date.now()}`, type: 'message', role: 'assistant', model, content: [{type: 'text', text: ''}], stop_reason: 'end_turn', stop_sequence: null, usage: {input_tokens: 8, output_tokens: 2}};
            emit('message_start', {message: {...msg, content: [], stop_reason: null, usage: {input_tokens: 8, output_tokens: 0}}});
            emit('content_block_start', {index: 0, content_block: {type: 'text', text: ''}});
            let index = 0;
            let aborted = false;
            req.on('close', () => { aborted = true; });
            const next = () => {
                if (aborted || res.destroyed) return;
                if (index >= chunks.length) {
                    emit('content_block_stop', {index: 0});
                    emit('message_delta', {delta: {stop_reason: 'end_turn', stop_sequence: null}, usage: {output_tokens: 2}});
                    emit('message_stop', {});
                    res.end();
                    return;
                }
                emit('content_block_delta', {index: 0, delta: {type: 'text_delta', text: chunks[index++]}});
                if (delayMs > 0) setTimeout(next, delayMs);
                else next();
            };
            next();
        };
        if (wantsWrite) {
            const toolMsg = {id: 'msg_fixture_tool', type: 'message', role: 'assistant', model, content: [{type: 'tool_use', id: 'toolu_fixture_1', name: 'Write', input: {file_path: fixtureTool.filePath, content: fixtureTool.content}}], stop_reason: 'tool_use', stop_sequence: null, usage: {input_tokens: 8, output_tokens: 2}};
            if (!json.stream) {
                res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(toolMsg));
                return;
            }
            res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
            const emit = (type, value) => { if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify({type, ...value})}\n\n`); };
            emit('message_start', {message: {...toolMsg, content: [], stop_reason: null}});
            emit('content_block_start', {index: 0, content_block: {type: 'tool_use', id: 'toolu_fixture_1', name: 'Write', input: {}}});
            emit('content_block_delta', {index: 0, delta: {type: 'input_json_delta', partial_json: JSON.stringify({file_path: fixtureTool.filePath, content: fixtureTool.content})}});
            emit('content_block_stop', {index: 0});
            emit('message_delta', {delta: {stop_reason: 'tool_use', stop_sequence: null}});
            emit('message_stop', {});
            res.end();
            return;
        }
        if (wantsSlow) {
            const chunks = Array.from({length: 40}, (_, i) => `slow-chunk-${i} `);
            sse(chunks, 300);
            return;
        }
        if (!json.stream) {
            res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [{type: 'text', text}], stop_reason: 'end_turn', stop_sequence: null, usage: {input_tokens: 8, output_tokens: 2}}));
            return;
        }
        sse([text.slice(0, 12), text.slice(12)].filter(Boolean));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({server, url: `http://127.0.0.1:${server.address().port}`})));
}

async function startAdapterFor(profile, {ctx, inheritedContext = null, nativeSessionRef = null} = {}) {
    const runRoot = ensureRunRoot();
    const child = ctx.kind === 'child';
    const prefix = child ? `child-${ctx.childId}-` : '';
    const segmentId = `seg-${randomUUID()}`;
    const baseUrl = providerBaseUrl(profile);
    const token = providerToken(profile);
    const onEvent = (event) => handleEvent(ctx, event);
    if (profile.engine === 'claude') {
        const configDir = path.join(runRoot, `${prefix}claude-home`);
        const cwd = path.join(runRoot, `${prefix}claude-cwd`);
        mkdirSync(configDir, {recursive: true});
        mkdirSync(cwd, {recursive: true});
        const settingsPath = path.join(configDir, 'settings.json');
        const mcpPath = path.join(configDir, 'mcp.json');
        if (!existsSync(settingsPath)) writeFileSync(settingsPath, JSON.stringify({disableAllHooks: true, disableClaudeAiConnectors: true, autoMemoryEnabled: false}), {flag: 'wx'});
        if (!existsSync(mcpPath)) writeFileSync(mcpPath, '{"mcpServers":{}}', {flag: 'wx'});
        const profileEnv = profile.env && typeof profile.env === 'object' ? Object.fromEntries(Object.entries(profile.env).filter(([key, value]) => typeof value === 'string' && value)) : {};
        const env = {
            ...profileEnv,
            ...(baseUrl ? {ANTHROPIC_BASE_URL: baseUrl} : {}),
            ...(token ? {ANTHROPIC_AUTH_TOKEN: token} : {}),
            NO_PROXY: profileEnv.NO_PROXY || '127.0.0.1,localhost',
            no_proxy: profileEnv.no_proxy || profileEnv.NO_PROXY || '127.0.0.1,127.0.0.1,localhost',
            NODE_USE_ENV_PROXY: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: profileEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || '1',
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        };
        const commonArgs = ['--strict-mcp-config', '--mcp-config', mcpPath, '--setting-sources', 'user', '--settings', settingsPath];
        let restrictedWrite = null;
        if (profile.tool === 'write') {
            const target = path.join(cwd, 'panel-write-target.txt');
            restrictedWrite = {toolName: 'Write', engineId: CLAUDE_ENGINE_ID, input: {file_path: target, content: 'panel-allowed-content'}};
            ctx.writeTarget = target;
            fixtureTool = {filePath: target, content: 'panel-allowed-content'};
        }
        const adapter = createClaudeAdapter({
            cliPath: cliFor(profile),
            configDir,
            env,
            persistSessions: true,
            closeGraceMs: 500,
            restrictedWrite,
            extraArgs: profile.tool === 'write' ? commonArgs : profile.fixture ? ['--tools', '', '--max-turns', '1', ...commonArgs] : ['--max-turns', '20', ...commonArgs],
        });
        const handle = await adapter.start({logicalSessionId: session.logicalSessionId, segmentId, cwd, selection: {providerProfileId: profile.providerProfileId || 'synthetic-profile', modelId: profile.modelId}, nativeSessionRef: nativeSessionRef || null, inheritedContext, onEvent});
        ctx.adapter = adapter;
        ctx.handle = handle;
        ctx.engineId = CLAUDE_ENGINE_ID;
    } else {
        const home = path.join(runRoot, `${prefix}pi-home`);
        const sessionsDir = path.join(runRoot, `${prefix}pi-sessions`);
        const cwd = path.join(runRoot, `${prefix}pi-cwd`);
        for (const dir of [home, sessionsDir, cwd]) mkdirSync(dir, {recursive: true});
        const modelsPath = path.join(home, 'models.json');
        if (profile.fixture) {
            const providerConfig = {api: 'anthropic-messages', baseUrl, headers: {Authorization: 'Bearer ${SMOKE_SYNTHETIC_TOKEN}'}, authHeader: false, models: [{id: profile.modelId, maxTokens: 512}]};
            writeFileSync(modelsPath, JSON.stringify({providers: {anthropic: providerConfig}}), 'utf8');
        } else {
            const realAgent = piAgentHomeDir();
            for (const name of ['auth.json', 'models.json', 'models-store.json', 'settings.json']) {
                const src = path.join(realAgent, name);
                const dst = path.join(home, name);
                if (existsSync(src)) { copyFileSync(src, dst); if (name === 'auth.json') copiedSecretFiles.push(dst); }
                else if (name === 'models.json' && existsSync(dst)) unlinkSync(dst);
            }
        }
        const handle = await piAdapter.start({
            logicalSessionId: session.logicalSessionId,
            segmentId,
            cwd,
            selection: {providerProfileId: profile.providerProfileId || 'anthropic', modelId: profile.modelId},
            nativeSessionRef: nativeSessionRef || null,
            inheritedContext,
            agentDir: home,
            sessionDir: sessionsDir,
            cliPath: cliFor(profile),
            runtimePath: resolveNodeRuntime(),
            env: {SMOKE_SYNTHETIC_TOKEN: token, ANTHROPIC_AUTH_TOKEN: token, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1'},
            textOnlySession: profile.fixture === true,
            onEvent,
        });
        ctx.adapter = piAdapter;
        ctx.handle = handle;
        ctx.engineId = PI_ENGINE_ID;
    }
    return ctx;
}

function handleEvent(ctx, event) {
    const payload = event.payload || {};
    if (ctx === active) post({type: 'event', event: {type: event.type, payload}});
    if (ctx === activeChild) post({type: 'child-event', childId: ctx.childId, event: {type: event.type, payload}});
    if (event.type === 'session_bound' && payload.nativeSessionRef) {
        session.nativeRefs[ctx.profile.engine] = payload.nativeSessionRef;
        saveSession();
    }
    if (event.type === 'text_delta') {
        ctx.currentText += payload.text || '';
        if (ctx === active) post({type: 'delta', text: payload.text || ''});
        if (ctx === activeChild) post({type: 'child-delta', childId: ctx.childId, text: payload.text || ''});
    }
    if (event.type === 'text_done' && typeof payload.text === 'string') ctx.finalText = payload.text;
    if (event.type === 'permission_request') {
        pendingPermissions.set(payload.requestId, ctx);
        post({type: 'permission', requestId: payload.requestId, toolName: payload.toolName, inputPreview: payload.inputPreview, digest: payload.digest, operationId: payload.operationId, engineId: ctx.engineId, profileId: ctx.profile.id, childId: ctx.childId || null});
    }
    if (event.type === 'permission_resolved') {
        post({type: 'permission-resolved', requestId: payload.requestId, decision: payload.decision, reason: payload.reason || null});
    }
    if (event.type === 'error') {
        if (ctx === active) post({type: 'error', error: payload});
        if (ctx === activeChild) post({type: 'child-error', childId: ctx.childId, error: payload});
    }
    if (event.type === 'run_finished') finishRun(ctx, payload);
}

function finishRun(ctx, payload) {
    if (ctx.finished) return;
    ctx.finished = true;
    const text = ctx.finalText ?? ctx.currentText ?? '';
    if (ctx === active) {
        const stopped = ctx.stopped === true || ctx.forceClosed === true;
        const message = {id: randomUUID(), role: 'assistant', text, engineId: ctx.profile.engine, profileId: ctx.profile.id, modelId: ctx.profile.modelId, stopped, ok: payload?.ok === true, ts: new Date().toISOString()};
        if (text || stopped) {
            session.history.push(message);
            saveSession();
        }
        post({type: 'assistant', message, stopped, ok: payload?.ok === true});
        post({type: 'run-finished', stopped, ok: payload?.ok === true});
    } else if (ctx === activeChild) {
        const stopped = ctx.stopped === true || ctx.forceClosed === true;
        const record = {childId: ctx.childId, engineId: ctx.profile.engine, profileId: ctx.profile.id, modelId: ctx.profile.modelId, task: ctx.task, result: text, status: stopped ? 'stopped' : (payload?.ok === false ? 'failed' : 'completed'), ts: new Date().toISOString()};
        session.children.push(record);
        saveSession();
        if (activeChild === ctx) activeChild = null;
        post({type: 'child-result', childId: ctx.childId, record});
        closeContext(ctx).catch(() => {});
    }
}

async function closeContext(ctx) {
    if (!ctx) return;
    try {
        if (ctx.adapter && ctx.handle) await ctx.adapter.close(ctx.handle);
    } catch {}
    ctx.handle = null;
}

async function ensureActive() {
    const profileId = session.selectedProfileId;
    const profile = profiles.get(profileId);
    if (!profile) throw new Error('NO_PROFILE_SELECTED');
    if (active && active.profile.id === profile.id && active.handle) return active;
    if (active) {
        await closeContext(active);
        active = null;
    }
    const ctx = {kind: 'active', profile, currentText: '', finalText: null, finished: false, stopped: false, childId: null};
    active = ctx;
    const nativeRef = profile.engine === 'claude' && profile.tool !== 'write' ? (session.nativeRefs.claude || null) : null;
    try {
        await startAdapterFor(profile, {ctx, inheritedContext: renderContext(), nativeSessionRef: nativeRef});
    } catch (error) {
        if (nativeRef) {
            try {
                await startAdapterFor(profile, {ctx, inheritedContext: renderContext(), nativeSessionRef: null});
            } catch (second) {
                active = null;
                throw second;
            }
        } else {
            active = null;
            throw error;
        }
    }
    post({type: 'engine-state', engine: profile.engine, profileId: profile.id, modelId: profile.modelId, ready: true, writeTarget: ctx.writeTarget || null});
    return ctx;
}

async function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'init') {
        settings = message.settings || {};
        profiles = new Map();
        if (settings.allowFixtureProvider) {
            const serverInfo = await startFixtureServer();
            fixtureServer = serverInfo.server;
            fixtureUrl = serverInfo.url;
            const fixtureProfiles = [
                {id: 'fixture-claude', label: 'Claude · synthetic-profile · GLM-5.3-Flash[1m] (fixture)', engine: 'claude', providerProfileId: 'synthetic-profile', modelId: 'GLM-5.3-Flash[1m]', fixture: true},
                {id: 'fixture-pi', label: 'Pi · anthropic · GLM-5.3-Flash (fixture)', engine: 'pi', providerProfileId: 'anthropic', modelId: 'GLM-5.3-Flash', fixture: true},
                {id: 'fixture-claude-write', label: 'Claude tool · synthetic-profile · GLM-5.3-Flash[1m] (fixture)', engine: 'claude', providerProfileId: 'synthetic-profile', modelId: 'GLM-5.3-Flash[1m]', fixture: true, tool: 'write'},
            ];
            for (const p of fixtureProfiles) profiles.set(p.id, p);
        }
        const configured = settings.profiles || {};
        if (settings.useCliProfiles !== false) {
            for (const p of discoverClaudeProfiles()) profiles.set(p.id, p);
            for (const p of discoverPiProfiles()) profiles.set(p.id, p);
        }
        const list = Array.isArray(configured) ? configured : Object.values(configured);
        for (const p of list) {
            if (!p || typeof p !== 'object') continue;
            const id = p.id || `${p.engine || 'profile'}-${p.providerProfileId || 'default'}-${p.modelId || 'default'}`;
            profiles.set(id, {id, label: p.label || `${p.engine || 'claude'} · ${p.providerProfileId || 'default'} · ${p.modelId || 'default'}`, engine: p.engine === 'pi' ? 'pi' : 'claude', providerProfileId: p.providerProfileId || (p.engine === 'pi' ? 'anthropic' : 'default'), modelId: p.modelId || 'default', baseUrl: p.baseUrl || null, token: p.token || null, cliPath: p.cliPath || null, tool: p.tool || null});
        }
        loadSession();
        if (!profiles.has(session.selectedProfileId)) session.selectedProfileId = [...profiles.keys()][0] || null;
        saveSession();
        post({type: 'state', state: publicState()});
        return;
    }
    if (message.type === 'request-state') {
        post({type: 'state', state: publicState()});
        return;
    }
    if (message.type === 'select-profile') {
        if (!profiles.has(message.profileId)) {
            post({type: 'error', error: {message: 'Unknown profile'}});
            return;
        }
        session.selectedProfileId = message.profileId;
        saveSession();
        if (active && active.profile.id !== message.profileId) {
            const old = active;
            active = null;
            await closeContext(old);
        }
        post({type: 'state', state: publicState()});
        return;
    }
    if (message.type === 'send') {
        const text = String(message.text || '').trim();
        if (!text) return;
        try {
            const ctx = await ensureActive();
            if (!ctx.handle) throw new Error('ENGINE_NOT_STARTED');
            ctx.currentText = '';
            ctx.finalText = null;
            ctx.finished = false;
            ctx.stopped = false;
            const userMessage = {id: randomUUID(), role: 'user', text, engineId: ctx.profile.engine, profileId: ctx.profile.id, modelId: ctx.profile.modelId, ts: new Date().toISOString()};
            session.history.push(userMessage);
            saveSession();
            post({type: 'user', message: userMessage});
            await ctx.adapter.prompt(ctx.handle, text);
        } catch (error) {
            post({type: 'error', error: {message: String(error?.message || error)}});
        }
        return;
    }
    if (message.type === 'stop') {
        if (!active || !active.handle) return;
        const ctx = active;
        ctx.stopped = true;
        try { await ctx.adapter.interrupt(ctx.handle); } catch {}
        setTimeout(async () => {
            if (ctx.finished) return;
            ctx.forceClosed = true;
            await closeContext(ctx);
            if (active === ctx) active = null;
            finishRun(ctx, {ok: false, reason: 'stopped'});
        }, 1500);
        post({type: 'stopped', engineId: ctx.profile.engine});
        return;
    }
    if (message.type === 'permission-decision') {
        const ctx = pendingPermissions.get(message.requestId);
        if (!ctx) {
            post({type: 'permission-resolved', requestId: message.requestId, decision: 'deny', reason: 'unknown_request'});
            return;
        }
        pendingPermissions.delete(message.requestId);
        try {
            const result = await ctx.adapter.resolvePermission(ctx.handle, message.requestId, message.decision === 'allow' ? 'allow' : 'deny');
            post({type: 'permission-resolved', requestId: message.requestId, decision: result.decision || (message.decision === 'allow' ? 'allow' : 'deny'), reason: result.reason || null});
        } catch (error) {
            post({type: 'error', error: {message: String(error?.message || error)}});
        }
        return;
    }
    if (message.type === 'child-run') {
        const profile = profiles.get(message.profileId);
        if (!profile) {
            post({type: 'child-error', error: {message: 'Unknown child profile'}});
            return;
        }
        if (activeChild && activeChild.handle) {
            post({type: 'child-error', error: {message: 'A child run is already active'}});
            return;
        }
        const childId = `child-${++childCounter}`;
        const ctx = {kind: 'child', childId, profile, task: String(message.task || '').trim(), currentText: '', finalText: null, finished: false, stopped: false};
        activeChild = ctx;
        post({type: 'child-started', childId, profileId: profile.id, engineId: profile.engine});
        try {
            await startAdapterFor(profile, {ctx, inheritedContext: null, nativeSessionRef: null});
            await ctx.adapter.prompt(ctx.handle, ctx.task);
        } catch (error) {
            activeChild = null;
            post({type: 'child-error', childId, error: {message: String(error?.message || error)}});
        }
        return;
    }
    if (message.type === 'child-stop') {
        if (!activeChild || !activeChild.handle) return;
        const ctx = activeChild;
        ctx.stopped = true;
        try { await ctx.adapter.interrupt(ctx.handle); } catch {}
        setTimeout(async () => {
            if (ctx.finished) return;
            ctx.forceClosed = true;
            await closeContext(ctx);
            if (activeChild === ctx) activeChild = null;
            finishRun(ctx, {ok: false, reason: 'stopped'});
        }, 1500);
        post({type: 'child-stopped', childId: ctx.childId});
    }
}

const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
let messageQueue = Promise.resolve();
rl.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    messageQueue = messageQueue.then(() => handleMessage(message)).catch((error) => post({type: 'error', error: {message: String(error?.message || error)}}));
});
rl.on('close', async () => {
    try { await closeContext(active); } catch {}
    try { await closeContext(activeChild); } catch {}
    try { if (fixtureServer) fixtureServer.closeAllConnections?.(); fixtureServer?.close?.(); } catch {}
    cleanupCopiedSecrets();
    process.exit(0);
});
process.on('exit', () => {
    try { if (fixtureServer) fixtureServer.close(); } catch {}
    cleanupCopiedSecrets();
});
