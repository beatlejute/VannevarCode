import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { discoverModels, normalizeCatalogResponse } = require('../runtime/model-catalog.js');
const response = (payload, ok = true, status = 200) => ({ ok, status, json: async () => payload });
const fetchQueue = (items) => async (url, options) => {
    const item = items.shift();
    assert.ok(item, `unexpected request ${url}`);
    item.check?.(String(url), options);
    return item.result;
};

// Native Anthropic picker remains authoritative and must not trigger network calls.
assert.deepEqual(await discoverModels({ env: {} }), { models: [], available: false });
assert.deepEqual(await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }), { models: [], available: false });

// Anthropic custom endpoints paginate and normalize names and supported prices.
{
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url: String(url), options });
        const page = calls.length === 1
            ? { data: [{ id: 'a', display_name: 'Alpha', pricing: { input: '2', output: 4, currency: 'USD', unit: '1M tokens' } }], has_more: true, last_id: 'a' }
            : { data: [{ id: 'b', name: 'Beta', pricing: { input: 0, cache_read: 1, currency: 'USD', unit: '1M tokens' } }], has_more: false };
        return response(page);
    };
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example/v1', ANTHROPIC_API_KEY: 'secret' }, fetchImpl });
    assert.deepEqual(result, { available: true, models: [
        { id: 'a', name: 'Alpha', pricing: { input: 2, output: 4, currency: 'USD', unit: '1M tokens' } },
        { id: 'b', name: 'Beta', pricing: { input: 0, cacheRead: 1, currency: 'USD', unit: '1M tokens' } },
    ] });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.headers['x-api-key'], 'secret');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[1].url, 'https://gateway.example/v1/models?after_id=a');
}

// Anthropic-compatible base URLs use the versioned models route.
{
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic' },
        fetchImpl: async (url) => {
            assert.equal(String(url), 'https://gateway.example/anthropic/v1/models');
            return response({ data: [] });
        } });
    assert.equal(result.available, true);
}

// Anthropic-compatible gateways that mount /anthropic fall back to the service-root /models.
{
    const urls = [];
    const result = await discoverModels({
        env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'token' },
        fetchImpl: async (url, options) => {
            urls.push(String(url));
            assert.equal(options.headers.authorization, 'Bearer token');
            if (urls.length === 1) return response({}, false, 404);
            return response({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] });
        },
    });
    assert.deepEqual(urls, ['https://api.deepseek.com/anthropic/v1/models', 'https://api.deepseek.com/models']);
    assert.equal(result.available, true);
    assert.deepEqual(result.models.map(model => model.id), ['deepseek-flash', 'deepseek-v4-pro']);
}

// Auth tokens retain bearer authentication instead of being reinterpreted as API keys.
{
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example/v1', ANTHROPIC_AUTH_TOKEN: 'token' },
        fetchImpl: async (_url, options) => {
            assert.equal(options.headers.authorization, 'Bearer token');
            assert.equal(options.headers['x-api-key'], undefined);
            return response({ data: [] });
        } });
    assert.equal(result.available, true);
}

// Local proxy routes resolve configured upstream protocol and authentication.
{
    const result = await discoverModels({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787/openai', ANTHROPIC_AUTH_TOKEN: 'session-key' },
        proxyConfig: { upstreams: { openai: { baseUrl: 'https://models.example/v1', protocol: 'chat', apiKey: 'upstream-key' } } },
        fetchImpl: fetchQueue([{ result: response({ data: [{ id: 'm', name: 'Model' }] }), check(url, opts) {
            assert.equal(url, 'https://models.example/v1/models');
            assert.equal(opts.headers.authorization, 'Bearer upstream-key');
        } }]),
    });
    assert.deepEqual(result, { available: true, models: [{ id: 'm', name: 'Model' }] });
}

// Gemini filters non-generation models and converts USD per-token OpenRouter rates to per-million.
{
    let call = 0;
    const result = await discoverModels({
        env: { ANTHROPIC_BASE_URL: 'http://localhost:8787/gemini', ANTHROPIC_API_KEY: 'gem-key' },
        proxyConfig: { upstreams: { gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini' } } },
        fetchImpl: async (url, options) => {
            call++;
            assert.equal(options.headers['x-goog-api-key'], 'gem-key');
            return response(call === 1 ? { models: [{ name: 'models/gem', displayName: 'Gem', supportedGenerationMethods: ['generateContent'] }] , nextPageToken: 'next' }
                : { models: [{ name: 'models/embed', supportedGenerationMethods: ['embedContent'] }], nextPageToken: '' });
        },
    });
    assert.equal(call, 2);
    assert.deepEqual(result.models, [{ id: 'gem', name: 'Gem' }]);
}

{
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api/v1' },
        fetchImpl: async () => response({ data: [{ id: 'router/model', name: 'Router', pricing: { prompt: '0.000002', completion: '0.000004', currency: 'USD' } }] }) });
    assert.deepEqual(result.models[0].pricing, { input: 2, output: 4, currency: 'USD', unit: '1M tokens' });
}

// OAuth Codex is not enumerable; pagination failures are explicit and secrets never leak.
assert.deepEqual(await discoverModels({ env: { ANTHROPIC_BASE_URL: 'http://localhost:8787/codex' }, proxyConfig: { upstreams: { codex: { auth: 'chatgpt-oauth', protocol: 'responses' } } } }), { models: [], available: false });
{
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example/v1', ANTHROPIC_API_KEY: 'never-show-this' }, fetchImpl: async () => response({}, false, 401) });
    assert.equal(result.available, false);
    assert.ok(result.error);
    assert.ok(!result.error.includes('never-show-this'));
}

// TokenHarbor exposes USD per-million pricing directly; OpenRouter's /api base uses /api/v1/models.
{
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://tokenharbor.ai' },
        fetchImpl: async () => response({ data: [{ id: 'claude-sonnet-4.6', label: 'Claude Sonnet 4.6', pricing: {
            input_usd_per_1m: 3, output_usd_per_1m: 15, cache_read_usd_per_1m: 0.3, cache_write_usd_per_1m: 3.75 } }] }) });
    assert.equal(result.models[0].name, 'Claude Sonnet 4.6');
    assert.deepEqual(result.models[0].pricing, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD', unit: '1M tokens' });
}
{
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api' },
        fetchImpl: async (url) => {
            assert.equal(String(url), 'https://openrouter.ai/api/v1/models');
            return response({ data: [{ id: 'router/model', name: 'Router', pricing: { prompt: '0.000002', completion: '0.000004' } }] });
        } });
    assert.deepEqual(result.models[0].pricing, { input: 2, output: 4, currency: 'USD', unit: '1M tokens' });
}

// OpenRouter-style per-token pricing is also returned by Anthropic-compatible gateways.
{
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://api.kilo.ai/api/gateway', ANTHROPIC_AUTH_TOKEN: 'token' },
        fetchImpl: async (url, options) => {
            assert.equal(String(url), 'https://api.kilo.ai/api/gateway/v1/models');
            assert.equal(options.headers.authorization, 'Bearer token');
            return response({ data: [
                { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek: DeepSeek V4.1 Flash', pricing: { prompt: '0.00000005', completion: '0.00000048', input_cache_read: '0.000000018' } },
                { id: 'kilo-auto/efficient', name: 'Auto Efficient', pricing: { prompt: '-1', completion: '-1' } },
            ] });
        } });
    assert.deepEqual(result.models[0].pricing, { input: 0.05, output: 0.48, cacheRead: 0.018, currency: 'USD', unit: '1M tokens' });
    assert.equal(result.models[1].pricing, undefined);
}

// A generic gateway's pricing fields do not establish currency or token units.
{
    const result = await discoverModels({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example/v1' },
        fetchImpl: async () => response({ data: [{ id: 'unknown-unit', pricing: { input_price_per_token: 0.002 } }] }) });
    assert.equal(result.models[0].pricing, undefined);
}
// Codex OAuth catalog lists visible slugs in priority order and hides internal entries.
assert.deepEqual(normalizeCatalogResponse('codex', { models: [
    { slug: 'internal-review', display_name: 'Review', visibility: 'hide', priority: 1 },
    { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', visibility: 'list', priority: 3 },
    { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', visibility: 'list', priority: 2 },
] }), [
    { id: 'gpt-6-astra', name: 'GPT-6-Astra' },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' },
]);
assert.deepEqual(normalizeCatalogResponse('gemini', { models: [
    { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/gem', displayName: 'Gem', supportedGenerationMethods: ['generateContent'] },
] }), [{ id: 'gem', name: 'Gem' }]);
console.log('model-catalog tests passed');

assert.deepEqual(normalizeCatalogResponse('codex',{models:[{slug:'a',supported_reasoning_levels:[{effort:'low'},{effort:'high'}]}]})[0].effortLevels,['low','high']);
assert.deepEqual(normalizeCatalogResponse('anthropic',{data:[{id:'a',capabilities:{effort:{supported:true,low:{supported:true},high:{supported:true},max:{supported:false}}}}]})[0].effortLevels,['low','high']);
