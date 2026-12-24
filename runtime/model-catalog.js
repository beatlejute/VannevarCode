'use strict';

const DEFAULTS = {
    openai: { baseUrl: 'https://api.openai.com/v1', protocol: 'chat' },
    openrouter: { baseUrl: 'https://openrouter.ai/api/v1', protocol: 'chat' },
    groq: { baseUrl: 'https://api.groq.com/openai/v1', protocol: 'chat' },
    together: { baseUrl: 'https://api.together.xyz/v1', protocol: 'chat' },
    ollama: { baseUrl: 'http://127.0.0.1:11434/v1', protocol: 'chat' },
    'openai-responses': { baseUrl: 'https://api.openai.com/v1', protocol: 'responses' },
    gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini' },
    codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', protocol: 'responses', auth: 'chatgpt-oauth', codexBackend: true },
};
const MAX_PAGES = 50;
const TIMEOUT_MS = 10000;

function unavailable() { return { models: [], available: false }; }
function number(value) {
    if (value === 0 || value === '0') return 0;
    if (value === undefined || value === null || value === '') return undefined;
    const result = Number(value);
    return Number.isFinite(result) ? result : undefined;
}
function pricing(input, output, cacheRead, cacheWrite, currency = 'USD') {
    const p = {};
    for (const [key, value] of Object.entries({ input, output, cacheRead, cacheWrite })) {
        const n = number(value);
        if (n !== undefined && n >= 0) p[key] = n;
    }
    if (!Object.keys(p).length) return undefined;
    if (currency) p.currency = currency;
    p.unit = '1M tokens';
    return p;
}
function effortMetadata(item) {
    const capability = item.capabilities?.effort;
    const listed = item.supported_reasoning_levels ?? item.supportedEffortLevels;
    if (capability?.supported === false || item.supportsEffort === false) return {effortLevels:[]};
    const order = ['low','medium','high','xhigh','max'];
    if (Array.isArray(listed)) return {effortLevels:order.filter(level => listed.some(v => (v?.effort ?? v) === level))};
    if (capability && order.some(level => level in Object(capability)))
        return {effortLevels:order.filter(level => capability[level]?.supported === true || capability[level] === true)};
    return {};
}
function normalizeAnthropic(item) {
    if (!item || typeof item.id !== 'string') return null;
    const raw = item.pricing;
    let price;
    if (raw && raw.unit === '1M tokens' && typeof raw.currency === 'string') {
        price = pricing(raw.input, raw.output, raw.cache_read ?? raw.cacheRead,
            raw.cache_creation ?? raw.cache_write ?? raw.cacheWrite, raw.currency);
    } else if (raw && (raw.prompt !== undefined || raw.completion !== undefined)) {
        price = perTokenPricing(raw);
    } else if (raw && (raw.input_usd_per_1m !== undefined || raw.output_usd_per_1m !== undefined)) {
        price = pricing(raw.input_usd_per_1m, raw.output_usd_per_1m,
            raw.cache_read_usd_per_1m, raw.cache_write_usd_per_1m, 'USD');
    }
    return { ...effortMetadata(item), id: item.id, name: item.display_name || item.label || item.name || item.id, ...(price ? { pricing: price } : {}) };
}
function perTokenPricing(raw) {
    return pricing(scale(raw.prompt), scale(raw.completion),
        scale(raw.input_cache_read ?? raw.cache_read), scale(raw.input_cache_write ?? raw.cache_write));
}
function normalizeOpenAI(item, openRouter) {
    if (!item || typeof item.id !== 'string') return null;
    let price;
    if (openRouter && item.pricing) price = perTokenPricing(item.pricing);
    return { ...effortMetadata(item), id: item.id, name: item.name || item.id, ...(price ? { pricing: price } : {}) };
}
function normalizeCatalogResponse(kind, body, options = {}) {
    const models = [];
    const seen = new Set();
    const add = (model) => {
        if (model && typeof model.id === 'string' && model.id && !seen.has(model.id)) {
            seen.add(model.id);
            models.push(model);
        }
    };
    if (kind === 'gemini') {
        if (!Array.isArray(body?.models)) throw new Error('Model discovery returned an invalid response.');
        for (const item of body.models) {
            if (!item?.supportedGenerationMethods?.includes('generateContent') || typeof item.name !== 'string') continue;
            const id = item.name.replace(/^models\//, '');
            add({ id, name: item.displayName || id });
        }
        return models;
    }
    if (kind === 'codex') {
        if (!Array.isArray(body?.models)) throw new Error('Model discovery returned an invalid response.');
        const listed = body.models
            .filter((item) => typeof item?.slug === 'string' && item.slug && item.visibility !== 'hide')
            .sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER));
        for (const item of listed) add({ ...effortMetadata(item), id: item.slug, name: item.display_name || item.slug });
        return models;
    }
    const list = body?.data;
    if (!Array.isArray(list)) throw new Error('Model discovery returned an invalid response.');
    for (const item of list) {
        add(kind === 'anthropic' ? normalizeAnthropic(item) : normalizeOpenAI(item, options.openRouter === true));
    }
    return models;
}
function scale(v) { const n = number(v); return n === undefined ? undefined : Number((n * 1e6).toPrecision(12)); }

async function discoverModels({ env = {}, proxyConfig = {}, fetchImpl = fetch } = {}) {
    const baseEnv = env.ANTHROPIC_BASE_URL;
    if (!baseEnv) return unavailable();
    let base;
    try { base = new URL(baseEnv); } catch { return unavailable(); }
    const pathParts = base.pathname.split('/').filter(Boolean);
    const isLocalProxy = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(base.hostname) && pathParts.length > 0;
    let upstreamName = null;
    let upstream;
    if (isLocalProxy) {
        upstreamName = pathParts[0];
        upstream = { ...DEFAULTS[upstreamName], ...(proxyConfig.upstreams?.[upstreamName] || {}) };
        if (!upstream.baseUrl) return unavailable();
        if (upstream.auth === 'chatgpt-oauth' || upstreamName === 'codex') return unavailable();
    } else {
        // The first-party Anthropic host remains owned by Claude Code's native model picker.
        if (/^(api\.anthropic\.com|api\.claude\.com)$/i.test(base.hostname)) return unavailable();
        upstream = { baseUrl: baseEnv, protocol: base.hostname === 'openrouter.ai' ? 'chat' : 'anthropic' };
    }
    const endpoint = new URL(upstream.baseUrl);
    const protocol = upstream.protocol || (isLocalProxy ? 'chat' : 'anthropic');
    const secret = (isLocalProxy && upstream.apiKey) || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || env.API_KEY || upstream.apiKey || '';
    const headers = {};
    if (protocol === 'gemini') {
        if (secret) headers['x-goog-api-key'] = secret;
    } else if (protocol === 'anthropic') {
        if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`;
        else if (secret) headers['x-api-key'] = secret;
        headers['anthropic-version'] = '2023-06-01';
    } else if (secret) headers.authorization = `Bearer ${secret}`;

    const openRouter = endpoint.hostname === 'openrouter.ai';
    const models = [];
    let cursor = null;
    const seen = new Set();
    const cursors = new Set();
    try {
        for (let page = 0; page < MAX_PAGES; page++) {
            let url;
            if (protocol === 'anthropic') {
                const root = new URL(endpoint);
                root.pathname = root.pathname.replace(/\/$/, '') + (/\/v1$/.test(root.pathname.replace(/\/$/, '')) ? '/models' : '/v1/models');
                url = root;
                if (cursor) url.searchParams.set('after_id', cursor);
            } else if (protocol === 'gemini') {
                url = new URL('models', endpoint.href.endsWith('/') ? endpoint : `${endpoint.href.replace(/\/$/, '')}/`);
                if (cursor) url.searchParams.set('pageToken', cursor);
            } else {
                if (upstream.codexBackend) return unavailable();
                const root = new URL(endpoint);
                const pathname = root.pathname.replace(/\/$/, '');
                root.pathname = (openRouter && !/\/v\d+$/.test(pathname) ? `${pathname}/v1` : pathname) + '/models';
                url = root;
            }
            let result = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
            // Anthropic-compatible gateways commonly mount the Messages API under /anthropic
            // while keeping the model list on the service root. When that prefixed path has no
            // catalog, retry once at the unprefixed root before reporting the failure.
            if (result.status === 404 && page === 0 && protocol === 'anthropic' && !isLocalProxy
                && /\/anthropic\/?$/i.test(endpoint.pathname)) {
                const fallback = new URL(endpoint);
                const rootPath = fallback.pathname.replace(/\/anthropic\/?$/i, '').replace(/\/$/, '');
                fallback.pathname = rootPath + '/models';
                const retry = await fetchImpl(fallback, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
                if (retry.ok) { url = fallback; result = retry; }
            }
            if (!result.ok) throw new Error(`Model discovery failed (HTTP ${result.status}).`);
            const body = await result.json();
            const list = protocol === 'anthropic' ? body.data : protocol === 'gemini' ? body.models : body.data;
            if (!Array.isArray(list)) throw new Error('Model discovery returned an invalid response.');
            for (const item of list) {
                let model;
                if (protocol === 'gemini') {
                    if (!item.supportedGenerationMethods?.includes('generateContent') || typeof item.name !== 'string') continue;
                    model = { id: item.name.replace(/^models\//, ''), name: item.displayName || item.name.replace(/^models\//, '') };
                } else if (protocol === 'anthropic') model = normalizeAnthropic(item);
                else model = normalizeOpenAI(item, openRouter);
                if (model && !seen.has(model.id)) { seen.add(model.id); models.push(model); }
            }
            let more = false;
            if (protocol === 'anthropic') { more = body.has_more === true; cursor = body.last_id; }
            if (protocol === 'gemini') { cursor = body.nextPageToken; more = !!cursor; }
            if (!more) return { models, available: true };
            if (!cursor || page === MAX_PAGES - 1 || cursors.has(cursor)) throw new Error('Model discovery pagination was incomplete.');
            cursors.add(cursor);
        }
    } catch (error) {
        const message = String(error?.message || 'Model discovery failed.');
        const safe = [secret, upstream.apiKey].filter(Boolean).reduce((text, value) => text.split(value).join('[redacted]'), message)
            .replace(/\b(?:Bearer\s+|key[=: ]+)[^\s,;]+/gi, '[redacted]');
        return { models: [], available: false, error: safe.slice(0, 180) };
    }
    return { models: [], available: false, error: 'Model discovery pagination was incomplete.' };
}
module.exports = { discoverModels, normalizeAnthropic, normalizeOpenAI, normalizeCatalogResponse, pricing, DEFAULTS };
