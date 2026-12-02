// A session that ran on native Anthropic with MCP tools carries `mcp_tool_use` content blocks,
// an Anthropic-only type. A profile that routes straight to an Anthropic-compatible upstream
// (no local proxy in between) gets those blocks forwarded as-is and answers every turn with
//   400 messages[N].content[M].type: content type mcp_tool_use requires a native Anthropic
//       Messages target
// envFor is the last hop before the spawn: on the spawn that leaves Anthropic it strips the
// blocks from the transcript, and — since transcripts reach hundreds of megabytes — it must do
// so through a chunked marker scan and a clean-file memo, never a blind full rewrite.
//   node test/mcp-tool-use-strip.test.mjs
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';

const home = join(tmpdir(), `ccx-mcpstrip-${process.pid}`);
const projects = join(home, '.claude', 'projects', 'c--some-workspace');
const profiles = join(home, '.claude', 'profiles');
const state = join(home, '.claude', 'vannevar');
mkdirSync(projects, { recursive: true });
mkdirSync(profiles, { recursive: true });
mkdirSync(state, { recursive: true });
writeFileSync(join(profiles, 'claude.json'), JSON.stringify({ env: {} }));
writeFileSync(
    join(profiles, 'openrouter.json'),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: 'sk-or-x' } }),
);
process.env.HOME = home;
process.env.USERPROFILE = home;

const require = createRequire(import.meta.url);
const Module = require('node:module');
const load = Module._load;
Module._load = (request, ...rest) =>
    request === 'vscode'
        ? { Uri: { file: (p) => ({ fsPath: p }) }, window: { showWarningMessage() {}, showErrorMessage() {} } }
        : load(request, ...rest);
const copy = join(tmpdir(), `ccx-host-mcpstrip-${process.pid}.cjs`);
writeFileSync(copy, readFileSync(new URL('../runtime/host.js', import.meta.url)));
writeFileSync(join(state, 'progress-broker.js'), readFileSync(new URL('../runtime/progress-broker.js', import.meta.url)));
let envFor;
try {
    ({ envFor } = require(copy));
} finally {
    rmSync(copy, { force: true });
}

const SESSION = 'eeeeeeee-1111-4222-8333-444444444444';
const file = join(projects, `${SESSION}.jsonl`);
const S = globalThis.__ccxState;

const USER = '{"type":"user","uuid":"u0","message":{"role":"user","content":"тест"}}';
const MCP_ONLY =
    '{"type":"assistant","uuid":"u1","message":{"role":"assistant","id":"msg_01A","content":[{"type":"mcp_tool_use","name":"mcp__fs__read","input":{}}]}}';
const MIXED =
    '{"type":"assistant","uuid":"u2","message":{"role":"assistant","id":"msg_01B","content":[{"type":"text","text":"hi"},{"type":"mcp_tool_use","name":"mcp__fs__read","input":{}},{"type":"tool_use","name":"grep","input":{}}]}}';
const PLAIN = '{"type":"assistant","uuid":"u3","message":{"role":"assistant","id":"msg_01C","content":[{"type":"text","text":"done"}]}}';
const HALF = '{"type":"assistant","uuid":"u4","message":{"role":"assist';
const SIDECAR = '{"type":"last-prompt","lastPrompt":"тест"}';
const original = [USER, MCP_ONLY, MIXED, PLAIN, SIDECAR, HALF].join('\n');

const reset = () => writeFileSync(file, original, 'utf8');
const bind = (name) => writeFileSync(join(state, 'bindings.json'), JSON.stringify({ [SESSION]: name }));

// 1. The spawn leaves Anthropic for a direct upstream: the blocks go, everything else is byte-stable.
reset();
bind('openrouter');
let env = envFor({ PATH: 'x' }, SESSION, { resume: SESSION });
assert.equal(env.ANTHROPIC_BASE_URL, 'https://openrouter.ai/api', 'the binding must still route the spawn');
const out = readFileSync(file, 'utf8').split('\n');
assert.equal(out.length, 6, 'the line count must survive the rewrite');
assert.equal(out[0], USER, 'a user turn is left byte for byte');
assert.equal(JSON.parse(out[1]).message.content[0].type, 'text', 'a message emptied by the strip keeps a placeholder');
assert.equal(JSON.parse(out[1]).message.content[0].text, '[MCP tool call]');
assert.equal(JSON.parse(out[1]).uuid, 'u1', 'the uuid the page keys on must survive');
const mixed = JSON.parse(out[2]).message.content;
assert.equal(mixed.length, 2, 'the mcp block goes from a mixed message');
assert.equal(mixed[0].type, 'text', 'the text half survives');
assert.equal(mixed[1].type, 'tool_use', 'the stock tool_use half survives');
assert.equal(out[3], PLAIN, 'a message without the block type is left byte for byte');
assert.equal(out[4], SIDECAR, 'a record that is not a turn is left byte for byte');
assert.equal(out[5], HALF, 'a half-written trailing line must survive verbatim');
assert.ok(!readFileSync(file, 'utf8').includes('mcp_tool_use'), 'no block type remains');

// 2. Idempotent: the second pass finds nothing and rewrites nothing.
const afterFirst = readFileSync(file, 'utf8');
envFor({ PATH: 'x' }, SESSION, { resume: SESSION });
assert.equal(readFileSync(file, 'utf8'), afterFirst, 'the strip must be idempotent');

// 3. A transcript without the block type is not touched at all — the marker scan answers first.
const clean = [USER, PLAIN, SIDECAR].join('\n');
writeFileSync(file, clean, 'utf8');
envFor({ PATH: 'x' }, SESSION, { resume: SESSION });
assert.equal(readFileSync(file, 'utf8'), clean, 'a clean transcript must stay byte for byte');

// 4. New mcp blocks after a clean scan (a switch back to Anthropic) are picked up: the memo keys
//    on size+mtime, so rewritten content forces a fresh pass.
writeFileSync(file, [USER, MCP_ONLY].join('\n'), 'utf8');
envFor({ PATH: 'x' }, SESSION, { resume: SESSION });
assert.ok(!readFileSync(file, 'utf8').includes('mcp_tool_use'), 'blocks added after a clean scan are still stripped');

// 5. A marker split across the scanner's chunk boundary is still found: pad the first line so the
//    block type lands just past the 1 MB mark, where the first read alone cannot see all of it.
const NEEDLE_AT = (1 << 20) + 5;
const PREFIX = '{"type":"user","uuid":"p0","message":{"content":[{"type":"text","text":"';
const SUFFIX = '"}]}}';
const bigLine2 = '{"type":"assistant","uuid":"p1","message":{"content":[{"type":"mcp_tool_use","name":"m","input":{}}]}}';
const idx = bigLine2.indexOf('mcp_tool_use');
// line1 = PREFIX + N*pad + SUFFIX + '\n'; the needle then sits at (PREFIX + N + SUFFIX + 1) + idx
const pad = NEEDLE_AT - idx - PREFIX.length - SUFFIX.length - 1;
const padLine = PREFIX + 'x'.repeat(pad) + SUFFIX + '\n';
assert.equal(padLine.length + idx, NEEDLE_AT, 'the fixture must place the marker across the boundary');
writeFileSync(file, padLine + bigLine2, 'utf8');
envFor({ PATH: 'x' }, SESSION, { resume: SESSION });
assert.ok(!readFileSync(file, 'utf8').includes('mcp_tool_use'), 'a boundary-split marker is found and stripped');
assert.ok(readFileSync(file, 'utf8').includes('x'.repeat(1000)), 'the megabyte line itself is untouched');

// 6. The spawn going back to Anthropic never strips: foreign ids are that path's business.
reset();
S.pendingProfile = 'claude';
envFor({ PATH: 'x' }, SESSION, { resume: SESSION });
assert.equal(readFileSync(file, 'utf8'), original, 'an Anthropic-bound spawn must not touch the transcript');

rmSync(home, { recursive: true, force: true });
console.log('\nOK — mcp_tool_use blocks are stripped on the non-Anthropic spawn, cheaply and surgically');
process.exit(0);
