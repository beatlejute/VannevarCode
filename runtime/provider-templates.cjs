'use strict';

// Starting points for a new provider profile. A template only fills the fields of the profile
// file; nothing here contacts a provider or writes credentials.
const TYPES = [
    {
        value: 'openai',
        label: 'OpenAI (via local adapter)',
        template: {
            env: {
                ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787/openai',
                ANTHROPIC_AUTH_TOKEN: 'sk-REPLACE-WITH-YOUR-OPENAI-KEY',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'gpt-5.2',
                ANTHROPIC_DEFAULT_SONNET_MODEL: 'gpt-5.2',
                ANTHROPIC_DEFAULT_HAIKU_MODEL: 'gpt-5.2-mini',
                ANTHROPIC_DEFAULT_FABLE_MODEL: 'gpt-5.2',
                API_TIMEOUT_MS: '3000000',
            },
            cache: { ttlMinutes: 60, source: 'documented' },
        },
    },
    {
        value: 'gemini',
        label: 'Gemini (via local adapter)',
        template: {
            env: {
                ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787/gemini',
                ANTHROPIC_AUTH_TOKEN: 'REPLACE-WITH-YOUR-GEMINI-API-KEY',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'gemini-3.8-flash[1m]',
                ANTHROPIC_DEFAULT_SONNET_MODEL: 'gemini-3.8-flash[1m]',
                ANTHROPIC_DEFAULT_HAIKU_MODEL: 'gemini-3.5-flash-lite[1m]',
                ANTHROPIC_DEFAULT_FABLE_MODEL: 'gemini-3.8-flash[1m]',
                API_TIMEOUT_MS: '3000000',
            },
            cache: { ttlMinutes: 60, source: 'declared' },
        },
    },
    {
        value: 'codex',
        label: 'Codex / ChatGPT (via local adapter)',
        template: {
            env: {
                ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787/codex',
                ANTHROPIC_AUTH_TOKEN: 'ccx-proxy',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'gpt-5.5',
                ANTHROPIC_DEFAULT_SONNET_MODEL: 'gpt-5.5',
                ANTHROPIC_DEFAULT_HAIKU_MODEL: 'gpt-5.5',
                ANTHROPIC_DEFAULT_FABLE_MODEL: 'gpt-5.5',
                API_TIMEOUT_MS: '3000000',
            },
            cache: { ttlMinutes: 60, source: 'declared' },
        },
    },
    adapterTemplate('openai-responses', 'OpenAI Responses API (via local adapter)', 'sk-REPLACE-WITH-YOUR-OPENAI-KEY'),
    adapterTemplate('openrouter', 'OpenRouter (via local adapter)', 'sk-or-REPLACE-WITH-YOUR-OPENROUTER-KEY'),
    adapterTemplate('groq', 'Groq (via local adapter)', 'gsk_REPLACE-WITH-YOUR-GROQ-KEY'),
    adapterTemplate('together', 'Together (via local adapter)', 'REPLACE-WITH-YOUR-TOGETHER-KEY'),
    adapterTemplate('ollama', 'Ollama (via local adapter)', 'ollama', 'model-id'),
    {
        value: 'custom',
        label: 'Anthropic-compatible (own Base URL)',
        template: {
            env: {
                ANTHROPIC_BASE_URL: 'https://api.example.com/anthropic',
                ANTHROPIC_AUTH_TOKEN: 'REPLACE-WITH-YOUR-API-KEY',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'model-id',
                ANTHROPIC_DEFAULT_SONNET_MODEL: 'model-id',
                ANTHROPIC_DEFAULT_HAIKU_MODEL: 'model-id',
                ANTHROPIC_DEFAULT_FABLE_MODEL: 'model-id',
                API_TIMEOUT_MS: '3000000',
            },
        },
    },
];

function adapterTemplate(value, label, token, model = 'model-id') {
    return {
        value,
        label,
        template: {
            env: {
                ANTHROPIC_BASE_URL: `http://127.0.0.1:8787/${value}`,
                ANTHROPIC_AUTH_TOKEN: token,
                ANTHROPIC_DEFAULT_OPUS_MODEL: model,
                ANTHROPIC_DEFAULT_SONNET_MODEL: model,
                ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
                ANTHROPIC_DEFAULT_FABLE_MODEL: model,
                API_TIMEOUT_MS: '3000000',
            },
            cache: { ttlMinutes: 60, source: 'documented' },
        },
    };
}

function listTypes() {
    return TYPES.map(({ value, label }) => ({ value, label }));
}
function templateFor(value) {
    const entry = TYPES.find((type) => type.value === value);
    return entry ? JSON.parse(JSON.stringify(entry.template)) : null;
}
module.exports = { listTypes, templateFor };
