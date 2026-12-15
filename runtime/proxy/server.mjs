// Local adapter: accepts the Anthropic Messages API from Claude Code
// and talks to an OpenAI-compatible /chat/completions endpoint, the Responses API,
// or the Gemini API's own generateContent.
//
//   node src/proxy/server.mjs [--port 8787] [--config <path>]
//
// Config (~/.claude/vannevar/proxy.json):
//   { "port": 8787, "upstreams": { "openai": { "baseUrl": "https://api.openai.com/v1" } } }
// A Claude Code profile points ANTHROPIC_BASE_URL at http://127.0.0.1:8787/openai
// The key comes from the profile's ANTHROPIC_AUTH_TOKEN (sent as a header) or from upstream.apiKey.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { anthropicToOpenAI, openAIToAnthropic, createStreamTranslator, estimateTokens } from './translate.mjs';
import {
    anthropicToResponses,
    toolNamesForResponses,
    responsesToAnthropic,
    createResponsesStreamTranslator,
    createResponsesCollector,
    createReasoningStore,
} from './translate-responses.mjs';
import {
    anthropicToGemini,
    geminiToAnthropic,
    createGeminiStreamTranslator,
    createSignatureStore,
    SKIP_SIGNATURE,
} from './translate-gemini.mjs';
import { getAuth } from './auth-chatgpt.mjs';

const catalog = createRequire(import.meta.url)('../model-catalog.js');

const RUNTIME = path.join(os.homedir(), '.claude', 'vannevar');
const DEFAULT_CONFIG = path.join(RUNTIME, 'proxy.json');
const LOG_FILE = path.join(RUNTIME, 'proxy.log');
const PROFILES_DIR = path.join(os.homedir(), '.claude', 'profiles');

// protocol: 'chat' = /chat/completions with an API key; 'responses' = /responses (Responses API);
// 'gemini' = models/<model>:generateContent (Gemini API, key in x-goog-api-key).
// auth: 'key' = key from header/config; 'chatgpt-oauth' = ChatGPT subscription token.
const DEFAULTS = {
    port: 8787,
    upstreams: {
        openai: { baseUrl: 'https://api.openai.com/v1', protocol: 'chat' },
        openrouter: { baseUrl: 'https://openrouter.ai/api/v1', protocol: 'chat' },
        groq: { baseUrl: 'https://api.groq.com/openai/v1', protocol: 'chat' },
        together: { baseUrl: 'https://api.together.xyz/v1', protocol: 'chat' },
        ollama: { baseUrl: 'http://127.0.0.1:11434/v1', protocol: 'chat' },
        'openai-responses': { baseUrl: 'https://api.openai.com/v1', protocol: 'responses' },
        gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini' },
        codex: {
            baseUrl: 'https://chatgpt.com/backend-api/codex',
            protocol: 'responses',
            auth: 'chatgpt-oauth',
            codexBackend: true,
        },
    },
};

function arg(name, fallback) {
    const i = process.argv.indexOf(`--${name}`);
    return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function loadConfig() {
    const file = arg('config', DEFAULT_CONFIG);
    let config = { ...DEFAULTS };
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        config = { ...config, ...raw, upstreams: { ...DEFAULTS.upstreams, ...(raw.upstreams || {}) } };
    } catch {}
    config.port = Number(arg('port', process.env.CCX_PROXY_PORT || config.port));
    config.profilesDir = arg('profiles-dir', config.profilesDir || PROFILES_DIR);
    return config;
}

const FAMILY_ENV = {
    fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
    opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
};

// The CLI applies ANTHROPIC_DEFAULT_<FAMILY>_MODEL only to family aliases ("fable", "opus");
// a literal id like "claude-fable-5" — the built-in picker entry, a subagent's `model:`, a
// stale settings.json value — passes through untouched and 400s on a non-Anthropic upstream.
// The proxy closes that gap with the same env block: any claude-<family>-* id is remapped to
// the profile's model for that family. A profile applies to the upstream named by the first
// path segment of its ANTHROPIC_BASE_URL, when that URL routes to this proxy. An optional
// modelOverrides block in the profile still wins for exact ids.
function profileModelRules(port, profilesDir) {
    const byUpstream = {};
    let files = [];
    try {
        files = fs.readdirSync(profilesDir).filter((f) => f.endsWith('.json'));
    } catch {
        return byUpstream;
    }
    for (const file of files) {
        let profile;
        try {
            profile = JSON.parse(fs.readFileSync(path.join(profilesDir, file), 'utf8'));
        } catch {
            continue;
        }
        const env = profile.env || {};
        const base = env.ANTHROPIC_BASE_URL;
        if (!base) continue;
        let url;
        try {
            url = new URL(base);
        } catch {
            continue;
        }
        if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) continue;
        const defaultPort = url.protocol === 'https:' ? 443 : 80;
        if (Number(url.port || defaultPort) !== port) continue;
        const name = url.pathname.split('/').filter(Boolean)[0];
        if (!name) continue;

        const families = {};
        for (const [family, envVar] of Object.entries(FAMILY_ENV)) if (env[envVar]) families[family] = env[envVar];
        const exact = profile.modelOverrides && typeof profile.modelOverrides === 'object' ? profile.modelOverrides : {};
        if (!Object.keys(families).length && !Object.keys(exact).length) continue;

        const prev = byUpstream[name] || { exact: {}, families: {} };
        byUpstream[name] = {
            exact: { ...prev.exact, ...exact },
            families: { ...prev.families, ...families },
        };
    }
    return byUpstream;
}

// Profiles are read per request, cached by mtime/size: editing a profile applies on the next
// request, no proxy restart. The stat pass is a handful of tiny files — noise next to the call.
function createModelRulesLoader(config) {
    const dir = config.profilesDir || PROFILES_DIR;
    let signature = null;
    let rules = {};
    return (name) => {
        let sig = '';
        try {
            for (const f of fs.readdirSync(dir)) {
                if (!f.endsWith('.json')) continue;
                const st = fs.statSync(path.join(dir, f));
                sig += `${f}:${st.mtimeMs}:${st.size};`;
            }
        } catch {
            sig = '';
        }
        if (sig !== signature) {
            signature = sig;
            rules = profileModelRules(config.port, dir);
        }
        return rules[name];
    };
}

// Remaps the model the caller sent to what the upstream should get. Exact ids (a profile's
// optional modelOverrides block) win; otherwise a claude-* id is resolved by family.
// A trailing [1m]/[2m] context marker is stripped before lookup so "claude-fable-5[1m]" matches.
function resolveUpstreamModel(model, rules) {
    if (!rules || !model) return model;
    const stripped = model.replace(/\[[12]m\]$/i, '');
    const exact = rules.exact?.[model] ?? rules.exact?.[stripped];
    if (exact) return exact;
    if (!/^claude-/i.test(stripped)) return model;
    const family = Object.keys(FAMILY_ENV).find((f) => stripped.includes(f));
    return (family && rules.families?.[family]) || model;
}

// A subagent's `model:` can carry a routing marker — `@<upstream>` or `@<upstream>:<model>` — to
// send the request to a *different* proxied upstream than the one the session's base URL names.
// The bare form defaults to the sonnet family, which the target's own rules then remap (or pass
// through unchanged when no family rule matches). A literal id like "@codex" never reaches an
// upstream: it is consumed here and replaced with the inner model before the call is built.
const ROUTE_MARKER = /^@([A-Za-z0-9_.-]+)(?::(.*))?$/;
const ROUTED_DEFAULT_MODEL = 'claude-sonnet-5';

function routeByModel(model) {
    if (typeof model !== 'string') return null;
    const m = ROUTE_MARKER.exec(model.trim());
    if (!m) return null;
    const inner = m[2]?.trim();
    return { name: m[1], model: inner || ROUTED_DEFAULT_MODEL };
}

function log(...parts) {
    const line = `${new Date().toISOString()} ${parts
        .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
        .join(' ')}\n`;
    process.stdout.write(line);
    try {
        fs.mkdirSync(RUNTIME, { recursive: true });
        fs.appendFileSync(LOG_FILE, line, 'utf8');
    } catch {}
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
}

function sendError(res, status, message, type = 'api_error') {
    log('error', status, message);
    if (!res.headersSent) return sendJson(res, status, { type: 'error', error: { type, message } });
    res.end();
}

// The backend reads this header as "which conversation is this". A fresh uuid per request tells it
// every turn is a new one, which is also what invalidates a replayed reasoning item. Derived from
// the opening messages it stays put for the life of a session and differs between sessions.
function conversationId(input) {
    const opening = (input || []).filter((i) => i.type === 'message').slice(0, 2);
    const hex = createHash('sha256').update(JSON.stringify(opening) || 'vannevar').digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function upstreamKey(req, upstream) {
    const header = req.headers['x-api-key'] || '';
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    return upstream.apiKey || process.env.CCX_UPSTREAM_API_KEY || header || bearer || '';
}

function writeEvent(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function buildUpstreamCall(req, anthropic, upstream, name, { upstreamModel, reasoning, signatures } = {}) {
    const protocol = upstream.protocol || 'chat';
    const base = upstream.baseUrl.replace(/\/$/, '');
    // What the caller asked for, which is not always what the upstream is asked for: the codex
    // backend only streams, so `request.stream` can be true while the caller wants one JSON body.
    const clientStream = !!anthropic.stream;
    // modelOverrides remap the model the caller asked for before the upstream ever sees it
    const request = upstreamModel ? { ...anthropic, model: upstreamModel } : anthropic;

    if (protocol === 'gemini') {
        const { model, request: translated } = anthropicToGemini(request, {
            signatures,
            thinkingLevel: upstream.thinkingLevel,
        });
        const key = upstreamKey(req, upstream);
        const method = clientStream ? 'streamGenerateContent?alt=sse' : 'generateContent';
        return {
            protocol,
            model,
            url: `${base}/models/${encodeURIComponent(model)}:${method}`,
            headers: {
                'content-type': 'application/json',
                ...(key ? { 'x-goog-api-key': key } : {}),
                ...(upstream.headers || {}),
            },
            request: translated,
            stream: clientStream,
        };
    }

    if (protocol === 'responses') {
        const translated = anthropicToResponses(request, {
            codexBackend: !!upstream.codexBackend,
            reasoningEffort: upstream.reasoningEffort,
            reasoning,
        });
        const headers = { 'content-type': 'application/json', ...(upstream.headers || {}) };

        // Caching the prompt prefix is implicit on this API; which cache a request is routed to is
        // not. The conversation id is the grouping asked for, and on the codex backend it is also
        // the grouping actually used: measured there, two runs sharing a 16.9k-token system prefix
        // but opening on different questions hit nothing, while two on the same question shared
        // 16,896 tokens — that backend keys its cache on session_id, and prompt_cache_key follows it
        // rather than fighting it. An upstream that rejects the field opts out with
        // "promptCacheKey": false in proxy.json.
        const conversation = conversationId(translated.input);
        if (upstream.promptCacheKey !== false) translated.prompt_cache_key = conversation;

        if (upstream.auth === 'chatgpt-oauth') {
            const { accessToken, accountId } = await getAuth();
            headers.authorization = `Bearer ${accessToken}`;
            if (accountId) headers['chatgpt-account-id'] = accountId;
            headers.originator = 'codex_cli_rs';
            headers.session_id = conversation;
        } else {
            const key = upstreamKey(req, upstream);
            if (key) headers.authorization = `Bearer ${key}`;
        }
        return { protocol, url: `${base}/responses`, headers, request: translated, stream: clientStream };
    }

    const translated = anthropicToOpenAI(request);
    const key = upstreamKey(req, upstream);
    return {
        protocol,
        url: `${base}/chat/completions`,
        headers: {
            'content-type': 'application/json',
            ...(key ? { authorization: `Bearer ${key}` } : {}),
            ...(upstream.headers || {}),
        },
        request: translated,
        stream: clientStream,
    };
}

async function handleMessages(req, res, body, upstream, name, modelRules, reasoning, signatures) {
    let anthropic;
    try {
        anthropic = JSON.parse(body);
    } catch {
        return sendError(res, 400, 'invalid JSON body', 'invalid_request_error');
    }

    // Remap the model the caller asked for (e.g. a literal "claude-fable-5" from the
    // built-in picker) to what the profile's env block says this upstream should get
    const requestedModel = anthropic.model;
    const upstreamModel = resolveUpstreamModel(requestedModel, modelRules);

    let call;
    try {
        call = await buildUpstreamCall(req, anthropic, upstream, name, { upstreamModel, reasoning, signatures });
    } catch (e) {
        return sendError(res, 401, e.message, 'authentication_error');
    }
    const { protocol, url, headers, request } = call;
    const model = call.model || request.model;

    log('request', {
        upstream: name,
        protocol,
        model,
        ...(requestedModel !== upstreamModel ? { requested: requestedModel } : {}),
        stream: !!call.stream,
        items: (request.input || request.messages || request.contents).length,
        tools: (protocol === 'gemini' ? request.tools?.[0]?.functionDeclarations : request.tools)?.length || 0,
    });

    let upstreamResponse;
    try {
        upstreamResponse = await fetch(url, { method: 'POST', headers, body: JSON.stringify(request) });
    } catch (e) {
        return sendError(res, 502, `upstream unreachable: ${e.message}`);
    }

    if (!upstreamResponse.ok) {
        const text = await upstreamResponse.text().catch(() => '');
        // Replayed reasoning is the one thing in this request the backend can reject outright, and a
        // rejected turn would keep being rejected for the rest of the session. Drop the cache and go
        // again without it: the fallback is exactly the behaviour of a proxy that never cached.
        if (upstreamResponse.status === 400 && request.include && reasoning?.size) {
            log('reasoning replay rejected, retrying without it', text.slice(0, 300));
            reasoning.clear();
            return handleMessages(req, res, body, upstream, name, modelRules);
        }
        // The same trap on Gemini: a signature it no longer accepts (the step was answered by another
        // model of the profile, say) would fail every later request of the turn. Placeholders pass.
        const signatureRejected = upstreamResponse.status === 400 && protocol === 'gemini' && /signature/i.test(text);
        if (signatureRejected && signatures && replaysSignatures(request)) {
            log('thought signature rejected, retrying with placeholders', text.slice(0, 300));
            return handleMessages(req, res, body, upstream, name, modelRules, reasoning, signatures.blind());
        }
        return sendError(res, upstreamResponse.status, `upstream ${upstreamResponse.status}: ${text.slice(0, 500)}`);
    }

    if (protocol === 'gemini') {
        const onSignature = (id, signature) => signatures?.remember(id, signature);
        if (call.stream) {
            const translator = createGeminiStreamTranslator(model, { onSignature, inputTokens: estimateTokens(anthropic) });
            return streamTranslated(req, res, upstreamResponse, translator);
        }
        const { message, failure } = geminiToAnthropic(await upstreamResponse.json(), model, { onSignature });
        return failure ? sendFailure(res, failure) : sendJson(res, 200, message);
    }

    if (!call.stream) {
        // The codex backend only streams, so an upstream stream can sit behind a caller that wants
        // one JSON body — answering it with SSE gives the SDK a string where a message should be
        if (protocol === 'responses' && request.stream)
            return collectResponses(req, res, upstreamResponse, request, reasoning);

        const payload = await upstreamResponse.json();
        return sendJson(
            res,
            200,
            protocol === 'responses'
                ? responsesToAnthropic(payload, request.model, toolNamesForResponses(request))
                : openAIToAnthropic(payload, request.model)
        );
    }

    if (protocol === 'responses') {
        const translator = createResponsesStreamTranslator(request.model, {
            inputTokens: estimateTokens(anthropic),
            toolNames: toolNamesForResponses(request),
        });
        return streamTranslated(req, res, upstreamResponse, translator, () => reasoning?.remember(translator.output));
    }

    res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
    });

    const translator = createStreamTranslator(request.model);
    const emit = (events) => {
        for (const { event, data } of events) writeEvent(res, event, data);
    };

    const reader = upstreamResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let closed = false;

    req.on('close', () => {
        closed = true;
        reader.cancel().catch(() => {});
    });

    try {
        while (!closed) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let sep;
            while ((sep = buffer.indexOf('\n\n')) !== -1) {
                const raw = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                for (const line of raw.split('\n')) {
                    if (!line.startsWith('data:')) continue;
                    const payload = line.slice(5).trim();
                    if (!payload || payload === '[DONE]') continue;
                    try {
                        emit(translator.chunk(JSON.parse(payload)));
                    } catch (e) {
                        log('chunk parse failed', e.message);
                    }
                }
            }
        }
        emit(translator.finish());
    } catch (e) {
        log('stream failed', e.message);
        emit(translator.finish());
    }
    res.end();
}

// Splits an SSE body into (event name, payload) pairs. Shared by the Responses and Gemini paths so
// the streamed and the collected answer are built from exactly the same framing. Line endings are
// normalised first: Google's SDKs split its streams on \r\n\r\n as well as \n\n. A \r at the very
// end of the buffer waits for the next read, which may bring its \n.
async function readSse(req, upstreamResponse, onEvent) {
    const reader = upstreamResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let closed = false;

    req.on('close', () => {
        closed = true;
        reader.cancel().catch(() => {});
    });

    const dispatch = (block) => {
        let eventName = null;
        let dataLine = '';
        for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine || dataLine === '[DONE]') return;

        let payload;
        try {
            payload = JSON.parse(dataLine);
        } catch (e) {
            log('sse chunk parse failed', e.message);
            return;
        }
        onEvent(eventName || payload.type, payload);
    };

    while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n').replace(/\r(?!$)/g, '\n');

        let sep;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            dispatch(block);
        }
    }
    // A body that ends without the blank line after its last event still delivered that event
    if (!closed && buffer.trim()) dispatch(buffer.replace(/\r/g, '\n'));
}

// An overloaded upstream is retryable, so it keeps the status the CLI backs off on
const failureStatus = (message) => (/overload|try again|temporarily/i.test(message) ? 529 : 502);

// What goes in the log beside a refusal. The English sentence is the same whether the backend is
// overloaded, the plan is being throttled or something broke upstream — the code and type are the
// only part that tells them apart, and a reader chasing a 529 needs exactly that.
const describeFailure = (failure) =>
    [failure.message, failure.code && `code=${failure.code}`, failure.type && `type=${failure.type}`]
        .filter(Boolean)
        .join(' · ');

// A refusal the upstream reported in its body rather than in its status, answered as the status it means
function sendFailure(res, failure) {
    log('upstream reported failure', describeFailure(failure));
    const status = failureStatus(failure.message);
    return sendError(res, status, failure.message, status === 529 ? 'overloaded_error' : 'api_error');
}

// Whether the request replays a signature Gemini itself issued, as opposed to only placeholders
const replaysSignatures = (request) =>
    (request.contents || []).some((c) => c.parts.some((p) => p.thoughtSignature && p.thoughtSignature !== SKIP_SIGNATURE));

// One SSE stream through a translator that has `event(name, payload)`, `finish()`, `failure` and
// `completed` — the Responses and the Gemini ones both do. `onComplete` runs after a normal finish.
async function streamTranslated(req, res, upstreamResponse, translator, onComplete) {
    // Headers are sent lazily: while they are pending, a failure can still be reported with a real HTTP status;
    // otherwise the CLI sees "200 with an empty body" and cannot tell it was an error
    const ensureHeaders = () => {
        if (res.headersSent) return;
        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
        });
    };

    const emit = (events) => {
        if (!events.length) return;
        ensureHeaders();
        for (const { event, data } of events) writeEvent(res, event, data);
    };

    try {
        await readSse(req, upstreamResponse, (name, payload) => emit(translator.event(name, payload)));

        // A failure must not be closed like a normal response: the CLI would treat it as success and never retry
        if (translator.failure) {
            log('upstream reported failure', describeFailure(translator.failure));
            const status = failureStatus(translator.failure.message);
            const type = status === 529 ? 'overloaded_error' : 'api_error';
            if (!res.headersSent) return sendError(res, status, translator.failure.message, type);
            writeEvent(res, 'error', { type: 'error', error: { type, message: translator.failure.message } });
        } else if (!translator.completed) {
            // A stream that just stops — dropped by the corporate proxy, cut short upstream — carries no
            // failure to report. Finishing it normally would hand the CLI a well-formed end_turn: no error,
            // no retry, and an agent that silently gives up mid-task. Only an error gets it another attempt.
            const message = 'upstream stream ended without a terminal event';
            log(message);
            if (!res.headersSent) return sendError(res, 502, message);
            writeEvent(res, 'error', { type: 'error', error: { type: 'api_error', message } });
        } else {
            emit(translator.finish());
            onComplete?.();
        }
    } catch (e) {
        log('stream failed', e.message);
        if (!res.headersSent) return sendError(res, 502, e.message);
        writeEvent(res, 'error', { type: 'error', error: { type: 'api_error', message: e.message } });
    }
    res.end();
}

// Non-streaming caller in front of a streaming backend: collect the SSE, answer with one message
async function collectResponses(req, res, upstreamResponse, request, reasoning) {
    const collector = createResponsesCollector();

    try {
        await readSse(req, upstreamResponse, (name, payload) => collector.event(name, payload));
    } catch (e) {
        log('stream failed', e.message);
        return sendError(res, 502, e.message);
    }

    if (collector.failure) return sendFailure(res, collector.failure);
    if (!collector.completed) return sendError(res, 502, 'upstream stream ended without a terminal event');

    const payload = collector.result;
    if (!payload) return sendError(res, 502, 'upstream closed without a response');
    reasoning?.remember(payload.output);
    return sendJson(res, 200, responsesToAnthropic(payload, request.model, toolNamesForResponses(request)));
}

async function handleModelCatalog(req, res, upstream, name) {
    const base = String(upstream.baseUrl || '').replace(/\/$/, '');
    const protocol = upstream.protocol || 'chat';
    const headers = { accept: 'application/json', ...(upstream.headers || {}) };
    let url;
    let kind = 'openai';
    let openRouter = false;
    try {
        if (upstream.auth === 'chatgpt-oauth' || upstream.codexBackend) {
            const { accessToken, accountId } = await getAuth();
            url = `${base}/models?client_version=1.0.0`;
            headers.authorization = `Bearer ${accessToken}`;
            if (accountId) headers['chatgpt-account-id'] = accountId;
            headers.originator = 'codex_cli_rs';
            kind = 'codex';
        } else {
            const key = upstreamKey(req, upstream);
            if (protocol === 'gemini') {
                url = `${base}/models`;
                if (key) headers['x-goog-api-key'] = key;
                kind = 'gemini';
            } else if (protocol === 'anthropic') {
                const root = new URL(base);
                const pathname = root.pathname.replace(/\/$/, '');
                root.pathname = pathname + (/\/v1$/.test(pathname) ? '/models' : '/v1/models');
                url = root.href;
                if (key) headers.authorization = `Bearer ${key}`;
                headers['anthropic-version'] = '2023-06-01';
                kind = 'anthropic';
            } else {
                url = `${base}/models`;
                if (key) headers.authorization = `Bearer ${key}`;
                try { openRouter = new URL(base).hostname === 'openrouter.ai'; } catch {}
                kind = 'openai';
            }
        }
        const response = await fetch(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
        if (!response.ok) {
            log('model discovery failed', { upstream: name, status: response.status });
            return sendJson(res, 200, { available: false, models: [], error: `Model discovery failed (HTTP ${response.status}).` });
        }
        const body = await response.json();
        const models = catalog.normalizeCatalogResponse(kind, body, { openRouter });
        return sendJson(res, 200, { available: true, models });
    } catch (e) {
        log('model discovery failed', { upstream: name, error: String(e?.message || 'failed').slice(0, 120) });
        return sendJson(res, 200, { available: false, models: [], error: 'Model discovery failed.' });
    }
}

function createServer(config) {
    const rulesFor = createModelRulesLoader(config);
    // One store for the process: the keys are call_ids, which are unique across upstreams anyway
    const reasoning = createReasoningStore();
    // Keyed by tool_use ids this proxy minted, so no other upstream's call can collide with one
    const signatures = createSignatureStore();
    return http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const segments = url.pathname.split('/').filter(Boolean);

        if (url.pathname === '/health') return sendJson(res, 200, { ok: true, upstreams: Object.keys(config.upstreams) });
        if (req.method === 'GET' && segments.length === 2 && segments[1] === 'models') {
            const catalogUpstream = config.upstreams[segments[0]];
            if (!catalogUpstream) return sendError(res, 404, `unknown upstream "${segments[0]}"`, 'invalid_request_error');
            return handleModelCatalog(req, res, catalogUpstream, segments[0]);
        }
        if (req.method !== 'POST') return sendError(res, 404, `not found: ${req.method} ${url.pathname}`);

        const name = segments[0] && !segments[0].startsWith('v1') ? segments[0] : 'openai';
        const upstream = config.upstreams[name];
        if (!upstream) return sendError(res, 404, `unknown upstream "${name}"`, 'invalid_request_error');

        const body = await readBody(req);

        if (url.pathname.endsWith('/count_tokens')) {
            try {
                return sendJson(res, 200, { input_tokens: estimateTokens(JSON.parse(body)) });
            } catch {
                return sendError(res, 400, 'invalid JSON body', 'invalid_request_error');
            }
        }
        if (url.pathname.endsWith('/v1/messages') || url.pathname.endsWith('/messages')) {
            // A `@<upstream>[:<model>]` marker in the model re-routes the request to another
            // proxied upstream. The default (path-derived) upstream and rules stay put otherwise.
            let targetName = name;
            let targetUpstream = upstream;
            let targetBody = body;
            try {
                const parsed = JSON.parse(body);
                const route = routeByModel(parsed.model);
                if (route) {
                    const routedUpstream = config.upstreams[route.name];
                    if (!routedUpstream)
                        return sendError(res, 404, `unknown upstream "${route.name}"`, 'invalid_request_error');
                    targetName = route.name;
                    targetUpstream = routedUpstream;
                    parsed.model = route.model;
                    targetBody = JSON.stringify(parsed);
                }
            } catch {}
            return handleMessages(req, res, targetBody, targetUpstream, targetName, rulesFor(targetName), reasoning, signatures);
        }

        return sendError(res, 404, `not found: ${url.pathname}`);
    });
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
    const config = loadConfig();
    const server = createServer(config);
    server.listen(config.port, '127.0.0.1', () => {
        log(`proxy listening on http://127.0.0.1:${config.port}`, { upstreams: Object.keys(config.upstreams) });
    });
    server.on('error', (e) => {
        log('listen failed', e.message);
        process.exit(1);
    });
}

export { createServer, loadConfig, DEFAULTS, profileModelRules, routeByModel };
