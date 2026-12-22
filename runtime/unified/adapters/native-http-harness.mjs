// Local-only native HTTP fixture harness for pinned Claude/Pi CLI runs.
// Starts a loopback Anthropic-compatible fixture server, drives the real
// adapter/CLI with synthetic auth in isolated scratch homes and returns
// canonical events plus explicit proof boundaries.

import {createServer} from 'node:http';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {createScratchRun} from '../core/isolation.mjs';
import {createAdapter as createClaudeAdapter, ADAPTER_VERSION as CLAUDE_ADAPTER_VERSION, ENGINE_ID as CLAUDE_ENGINE_ID} from './claude.mjs';
import piAdapter, {ADAPTER_VERSION as PI_ADAPTER_VERSION, ENGINE_ID as PI_ENGINE_ID} from './pi.mjs';

export const SYNTHETIC_TOKEN = 'synthetic-local-transport-not-a-real-credential';
export const HARNESS_SCHEMA_VERSION = 1;
export const FIXTURE_MODES = Object.freeze(['text', 'sse', 'error', 'tool']);

function eventMessage(model, text) {
    return {
        id: `msg_fixture_${model}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [{type: 'text', text}],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {input_tokens: 8, output_tokens: 2},
    };
}

function writeSseMessage(res, model, chunks) {
    res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
    const emit = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({type, ...value})}\n\n`);
    const msg = eventMessage(model, '');
    emit('message_start', {message: {...msg, content: [], stop_reason: null, usage: {input_tokens: 8, output_tokens: 0}}});
    emit('content_block_start', {index: 0, content_block: {type: 'text', text: ''}});
    for (const chunk of chunks) emit('content_block_delta', {index: 0, delta: {type: 'text_delta', text: chunk}});
    emit('content_block_stop', {index: 0});
    emit('message_delta', {delta: {stop_reason: 'end_turn', stop_sequence: null}, usage: {output_tokens: 2}});
    emit('message_stop', {});
    res.end();
}

export async function startFixtureServer({mode = 'text', toolFilePath = '', fixtureText = 'PONG'} = {}) {
    if (!FIXTURE_MODES.includes(mode)) throw new Error(`unsupported fixture mode ${mode}`);
    const requests = [];
    let phase = 0;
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
        try {
            json = JSON.parse(body);
        } catch {}
        const model = json.model ?? 'synthetic-model';
        const record = {
            method: req.method,
            path: req.url,
            stream: json.stream === true,
            requestedModel: model,
            wireModel: json.model ?? null,
            bearerExact: req.headers.authorization === `Bearer ${SYNTHETIC_TOKEN}`,
            tools: Array.isArray(json.tools) ? json.tools.map((t) => t.name).filter(Boolean) : [],
            hasToolResult: Array.isArray(json.messages) && json.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')),
            phase,
        };
        requests.push(record);
        if (mode === 'error') {
            res.writeHead(500, {'content-type': 'application/json'}).end(
                JSON.stringify({type: 'error', error: {type: 'api_error', message: 'synthetic fixture error'}}),
            );
            return;
        }
        if (mode === 'tool' && phase === 0) {
            phase = 1;
            const toolMsg = {
                id: 'msg_fixture_tool',
                type: 'message',
                role: 'assistant',
                model,
                content: [{type: 'tool_use', id: 'toolu_fixture_1', name: 'Read', input: {file_path: toolFilePath}}],
                stop_reason: 'tool_use',
                stop_sequence: null,
                usage: {input_tokens: 8, output_tokens: 2},
            };
            if (!json.stream) {
                res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(toolMsg));
                return;
            }
            res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
            const emit = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({type, ...value})}\n\n`);
            emit('message_start', {message: {...toolMsg, content: [], stop_reason: null}});
            emit('content_block_start', {index: 0, content_block: {type: 'tool_use', id: 'toolu_fixture_1', name: 'Read', input: {}}});
            emit('content_block_delta', {index: 0, delta: {type: 'input_json_delta', partial_json: JSON.stringify({file_path: toolFilePath})}});
            emit('content_block_stop', {index: 0});
            emit('message_delta', {delta: {stop_reason: 'tool_use', stop_sequence: null}});
            emit('message_stop', {});
            res.end();
            return;
        }
        if (mode === 'text' && !json.stream) {
            res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(eventMessage(model, fixtureText)));
            return;
        }
        if (mode === 'sse') {
            writeSseMessage(res, model, [fixtureText.slice(0, 2), fixtureText.slice(2)]);
            return;
        }
        writeSseMessage(res, model, [fixtureText]);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        server,
        port: server.address().port,
        requests,
        url: `http://127.0.0.1:${server.address().port}`,
        async close() {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

function cliVersion(cliPath) {
    if (!cliPath) return null;
    try {
        const isScript = cliPath.endsWith('.js') || cliPath.endsWith('.mjs') || cliPath.endsWith('.cjs');
        const command = isScript ? process.execPath : cliPath;
        const args = isScript ? [cliPath, '--version'] : ['--version'];
        return execFileSync(command, args, {encoding: 'utf8', timeout: 5000, windowsHide: true}).trim().split(/\r?\n/)[0];
    } catch {
        return null;
    }
}

export async function runNativeFixtureCase({
    engine = 'claude',
    fixture = 'text',
    model = 'GLM-5.3-Flash[1m]',
    claudeCliPath,
    piCliPath,
    prompt = 'Reply PONG',
    timeoutMs = 12000,
} = {}) {
    if (!['claude', 'pi'].includes(engine)) throw new Error(`unsupported engine ${engine}`);
    if (!FIXTURE_MODES.includes(fixture)) throw new Error(`unsupported fixture ${fixture}`);
    const root = createScratchRun(`p04-http-${engine}-`);
    const dir = path.join(root, 'arm');
    const home = path.join(dir, 'home');
    const cwd = path.join(dir, 'workspace');
    const sessions = path.join(dir, 'sessions');
    for (const p of [home, cwd, sessions]) mkdirSync(p, {recursive: true});
    const toolFile = path.join(cwd, 'fixture-read.txt');
    writeFileSync(toolFile, 'fixture content');
    const server = await startFixtureServer({mode: fixture, toolFilePath: toolFile});
    const events = [];
    let adapter;
    let handle;
    let child = null;
    let closeKilled = false;
    const errors = [];
    const permissions = [];
    const start = Date.now();
    try {
        if (engine === 'claude') {
            const settings = path.join(dir, 'settings.json');
            const mcp = path.join(dir, 'mcp.json');
            writeFileSync(settings, JSON.stringify({disableAllHooks: true, disableClaudeAiConnectors: true, autoMemoryEnabled: false}), {flag: 'wx'});
            writeFileSync(mcp, '{"mcpServers":{}}', {flag: 'wx'});
            const baseEnv = {
                ANTHROPIC_AUTH_TOKEN: SYNTHETIC_TOKEN,
                ANTHROPIC_BASE_URL: `${server.url}/claude/api/anthropic`,
                NO_PROXY: '127.0.0.1,localhost',
                no_proxy: '127.0.0.1,127.0.0.1,localhost',
                NODE_USE_ENV_PROXY: '1',
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
                CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
            };
            const toolsArgs = fixture === 'tool'
                ? ['--tools', 'Read', '--max-turns', '3']
                : ['--tools', '', '--max-turns', '1'];
            adapter = createClaudeAdapter({
                cliPath: claudeCliPath,
                configDir: home,
                env: {...baseEnv, ANTHROPIC_BASE_URL: `${server.url}/claude/api/anthropic`},
                persistSessions: false,
                closeGraceMs: 500,
                extraArgs: [...toolsArgs, '--strict-mcp-config', '--mcp-config', mcp, '--setting-sources', 'user', '--settings', settings],
            });
        } else {
            writeFileSync(
                path.join(home, 'models.json'),
                JSON.stringify({
                    providers: {
                        anthropic: {
                            api: 'anthropic-messages',
                            baseUrl: `${server.url}/pi/api/anthropic`,
                            headers: {Authorization: 'Bearer ${SMOKE_SYNTHETIC_TOKEN}'},
                            authHeader: false,
                            models: [{id: model, maxTokens: 128}],
                        },
                    },
                }),
                {flag: 'wx'},
            );
            adapter = piAdapter;
        }
        handle = await adapter.start({
            logicalSessionId: `harness-${engine}-${fixture}`,
            segmentId: 'seg-1',
            cwd,
            selection: {providerProfileId: engine === 'pi' ? 'anthropic' : 'synthetic-profile', modelId: model},
            ...(engine === 'pi'
                ? {
                      agentDir: home,
                      sessionDir: sessions,
                      textOnlySmoke: true,
                      cliPath: piCliPath,
                      env: {
                          SMOKE_SYNTHETIC_TOKEN: SYNTHETIC_TOKEN,
                          ANTHROPIC_AUTH_TOKEN: SYNTHETIC_TOKEN,
                          NO_PROXY: '127.0.0.1,localhost',
                          NODE_USE_ENV_PROXY: '1',
                      },
                  }
                : {}),
            onSpawn: (p) => {
                child = p;
            },
            onEvent: (event) => {
                events.push(event);
                if (event.type === 'error') errors.push(event.payload);
                if (event.type === 'permission_request') {
                    permissions.push(event.payload.requestId);
                    Promise.resolve(adapter.resolvePermission?.(handle, event.payload.requestId, 'allow')).catch(() => {});
                }
            },
        });
        await adapter.prompt(handle, prompt);
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline && !events.some((e) => e.type === 'run_finished')) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    } catch (error) {
        errors.push({kind: 'harness_error', message: String(error?.message || error).replaceAll(SYNTHETIC_TOKEN, '[synthetic-token]').slice(0, 300)});
    } finally {
        try {
            if (handle) await Promise.race([adapter.close(handle).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1000))]);
        } catch {}
        try {
            if (child?.pid && child.exitCode === null && child.signalCode === null) {
                execFileSync('C:/Windows/System32/taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {stdio: 'ignore', timeout: 4000});
            }
        } catch {
            try {
                child?.kill?.('SIGKILL');
            } catch {}
        }
        closeKilled = !child?.pid || child.exitCode !== null || child.signalCode !== null;
        await server.close().catch(() => {});
        let cleaned = false;
        try {
            rmSync(root, {recursive: true, force: true});
            cleaned = !existsSync(root);
        } catch {
            cleaned = false;
        }
        const elapsedMs = Date.now() - start;
        const raw = events.map((e) => JSON.stringify(e));
        return {
            schemaVersion: HARNESS_SCHEMA_VERSION,
            ok: events.some((e) => e.type === 'run_finished' && e.payload?.ok === true),
            engine,
            engineId: engine === 'claude' ? CLAUDE_ENGINE_ID : PI_ENGINE_ID,
            fixture,
            model,
            adapterVersion: engine === 'claude' ? CLAUDE_ADAPTER_VERSION : PI_ADAPTER_VERSION,
            cliPath: engine === 'claude' ? claudeCliPath : piCliPath,
            cliVersion: cliVersion(engine === 'claude' ? claudeCliPath : piCliPath),
            buildIdentity: {
                node: process.version,
                platform: `${process.platform}-${process.arch}`,
                engine,
                adapterVersion: engine === 'claude' ? CLAUDE_ADAPTER_VERSION : PI_ADAPTER_VERSION,
                cliVersion: cliVersion(engine === 'claude' ? claudeCliPath : piCliPath),
            },
            exitObserved: closeKilled,
            processExitObserved: closeKilled,
            elapsedMs,
            events,
            eventTypes: events.map((e) => e.type),
            errorFrames: errors,
            permissionRequests: permissions,
            requests: server.requests,
            proofBoundary: {
                loopbackOnly: server.url.startsWith('http://127.0.0.1:'),
                externalUpstreamUsed: false,
                syntheticTokenOnly: true,
                fixtureOnly: true,
                provesRealUpstream: false,
                provesTlsOrProxy: false,
            },
            isolation: {
                root,
                modelHome: home,
                cwd,
                settingsIsolated: engine === 'claude',
                rawCredentialsSaved: false,
                cleanup: cleaned,
                exitObserved: closeKilled,
            },
        };
    }
}

export function defaultCliCandidates(engine) {
    return engine === 'claude'
        ? [process.env.VANNEVAR_CLAUDE_BIN, 'C:/nvm4w/nodejs/node_modules/@anthropic-ai/claude-code/bin/claude.exe'].filter(Boolean)
        : [process.env.VANNEVAR_PI_BIN, 'C:/nvm4w/nodejs/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'].filter(Boolean);
}
