import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bridge-'));
const fakePi = path.join(tmp, 'fake-pi.cjs');
fs.writeFileSync(fakePi, `'use strict';
const {createInterface} = require('node:readline');
const rl = createInterface({input: process.stdin});
let uiSeq = 0;
const uiWaiters = new Map();
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'get_state') return send({type:'response', id:m.id, command:'get_state', success:true, data:{model:{id:'fake-model'}, thinkingLevel:'low', isStreaming:false}});
  if (m.type === 'get_available_thinking_levels') return send({type:'response', id:m.id, command:'get_available_thinking_levels', success:true, data:{levels:['low','high']}});
  if (m.type === 'abort') return send({type:'response', command:'abort', success:true});
  if (m.type === 'set_thinking_level') return send({type:'response', id:m.id, command:'set_thinking_level', success:true});
  if (m.type === 'extension_ui_response') { const w = uiWaiters.get(m.id); if (w) { uiWaiters.delete(m.id); w(m); } return; }
  if (m.type !== 'prompt') return;
  const text = String(m.message || '');
  send({type:'response', command:'prompt', success:true, data:{disposition:'started'}});
  send({type:'agent_start'});
  const ask = req => new Promise(resolve => { const id = 'ui' + (++uiSeq); uiWaiters.set(id, resolve); send({...req, type:'extension_ui_request', id}); });
  (async () => {
    await new Promise(r => setTimeout(r, 20));
    if (text.includes('need tool') || text.includes('need risky') || text.includes('need chain tool')) {
      const command = text.includes('need risky') ? 'rm -rf /tmp/x' : text.includes('need chain') ? 'cd . && git status --short | wc -l && git ls-files "*.vsix" | wc -l && ls *.vsix | wc -l' : 'echo hi';
      const payload = JSON.stringify({requestId:'r', toolName:'bash', toolCallId:'c1', digest:'d', preview:command, input:{command}, cwd:'/x', seq:1});
      const ans = await ask({method:'confirm', title:'pi-gate:bash', message:'echo hi\\n\\nPI-GATE-V1 ' + payload});
      if (ans.confirmed) {
        send({type:'message_start', message:{role:'assistant'}});
        send({type:'message_end', message:{role:'assistant', model:'fake-model', stopReason:'toolUse', content:[{type:'toolCall', id:'c1', name:'bash', arguments:{command:'echo hi'}}], usage:{input:5, output:2}}});
        send({type:'message_start', message:{role:'toolResult'}});
        send({type:'message_end', message:{role:'toolResult', toolCallId:'c1', toolName:'bash', content:[{type:'text', text:'hi\\n'}], isError:false}});
        send({type:'message_start', message:{role:'assistant'}});
        send({type:'message_end', message:{role:'assistant', model:'fake-model', stopReason:'stop', content:[{type:'text', text:'tool allowed and ran'}], usage:{input:7, output:3}}});
      } else {
        send({type:'message_start', message:{role:'assistant'}});
        send({type:'message_end', message:{role:'assistant', model:'fake-model', stopReason:'stop', content:[{type:'text', text:'tool denied'}], usage:{input:3, output:1}}});
      }
    } else if (text.includes('need mcp')) {
      const ans = await ask({method:'editor', title:'VANN_MCP_CALL', prefill:'VANN_MCP_CALL:' + JSON.stringify({name:'mcp__demo__ping', args:{x:5}})});
      send({type:'message_start', message:{role:'assistant'}});
      send({type:'message_end', message:{role:'assistant', model:'fake-model', stopReason:'stop', content:[{type:'text', text:'mcp:' + String(ans.value)}], usage:{input:4, output:1}}});
    } else {
      send({type:'message_start', message:{role:'assistant'}});
      send({type:'message_end', message:{role:'assistant', model:'fake-model', stopReason:'stop', content:[{type:'text', text:'echo:' + text}], usage:{input:2, output:2}}});
    }
    send({type:'agent_settled'});
  })();
});
`);
const fakeClassifier = path.join(tmp, 'fake-classifier.cjs');
fs.writeFileSync(fakeClassifier, `'use strict';
const prompt = process.argv.slice(2).join(' ');
const action = prompt.slice(prompt.indexOf('PROPOSED_ACTION:'));
process.stdout.write(/rm -rf|danger|install/i.test(action) ? 'ASK\\n' : 'ALLOW\\n');
`);
const fakeMcp = path.join(tmp, 'fake-mcp.cjs');
fs.writeFileSync(fakeMcp, `'use strict';
const {createInterface} = require('node:readline');
createInterface({input: process.stdin}).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  const reply = result => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:m.id, result}) + '\\n');
  if (m.method === 'initialize') return reply({protocolVersion:'2025-03-26', capabilities:{tools:{}}, serverInfo:{name:'demo',version:'1'}});
  if (m.method === 'tools/list') return reply({tools:[{name:'ping', description:'Ping tool', inputSchema:{type:'object',properties:{x:{type:'number'}}}}]});
  if (m.method === 'tools/call') return reply({content:[{type:'text', text:'pong-' + (m.params.arguments?.x ?? 0)}], isError:false});
});
`);

const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });
// Bridge-dir sweep: dirs owned by a dead pid are removed at startup, a live owner's dir and
// a legacy (pid-less) dir survive regardless of age.
const bridgeRoot = path.join(tmp, 'bridge-root');
fs.mkdirSync(bridgeRoot, { recursive: true });
const deadPid = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)']).pid;
await new Promise(resolve => setTimeout(resolve, 300));
try { process.kill(deadPid); } catch {}
await new Promise(resolve => setTimeout(resolve, 300));
fs.mkdirSync(path.join(bridgeRoot, `p${deadPid}-dead`));
fs.mkdirSync(path.join(bridgeRoot, `p${process.pid}-alive`));
fs.mkdirSync(path.join(bridgeRoot, 'legacy-no-pid'));
const config = {
    mode: 'host',
    sessionId: '11111111-2222-4333-8444-555555555555',
    resume: false,
    cwd: tmp,
    hostCwd: tmp,
    model: 'fake-model',
    provider: 'fake',
    permissionMode: 'default',
    progress: true,
    mcpServers: {},
    gateSource: path.join(root, 'runtime', 'unified', 'adapters', 'pi-ext', 'gate.js'),
    transcript: true,
    bridgeDir: bridgeRoot,
    piCommand: { file: process.execPath, args: [fakePi], env: {} },
    classifierCommand: { file: process.execPath, args: [fakeClassifier], env: {} },
};
const child = spawn(process.execPath, [path.join(root, 'runtime', 'pi-session-bridge.mjs')], {
    cwd: tmp,
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_BRIDGE_CONFIG: Buffer.from(JSON.stringify(config)).toString('base64') },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
});
let buffer = '', stderr = '';
const messages = [], waiters = [];
child.stderr.on('data', d => { stderr += d.toString(); });
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, at).replace(/\r$/, '');
        buffer = buffer.slice(at + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        messages.push(message);
        for (const fn of [...waiters]) fn(message);
    }
});
const waitFor = (predicate, timeout = 8000) => new Promise((resolve, reject) => {
    const existing = messages.find(predicate);
    if (existing) return resolve(existing);
    const timer = setTimeout(() => reject(new Error('timeout; got ' + messages.map(m => m.type + ':' + (m.subtype || '')).join(',') + ' stderr=' + stderr)), timeout);
    const fn = (m) => { if (predicate(m)) { clearTimeout(timer); waiters.splice(waiters.indexOf(fn), 1); resolve(m); } };
    waiters.push(fn);
});
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize',
    mcpServers: { demo: { type: 'stdio', command: process.execPath, args: [fakeMcp], env: {} } } } });
const initResponse = await waitFor(m => m.type === 'control_response' && m.response?.request_id === 'init-1');
assert.equal(initResponse.response.subtype, 'success');
assert.equal(initResponse.response.response.mcp_servers_applied, true, 'initialize confirms MCP delivery over stdin');
const init = await waitFor(m => m.type === 'system' && m.subtype === 'init');
assert.equal(init.session_id, config.sessionId);
const idle = await waitFor(m => m.type === 'result' && m.num_turns === 0);
assert.equal(idle.subtype, 'success', 'startup result clears the editor busy state until a prompt arrives');
// The sweep runs inside startPi (after MCP servers are up), which races the init message; poll for it.
const sweepDone = await (async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        if (!fs.existsSync(path.join(bridgeRoot, `p${deadPid}-dead`))) return true;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
})();
assert.equal(sweepDone, true, 'bridge dir of a dead pid is swept at startup');
assert.equal(fs.existsSync(path.join(bridgeRoot, `p${process.pid}-alive`)), true,
    'bridge dir of a live pid survives the sweep');
assert.equal(fs.existsSync(path.join(bridgeRoot, 'legacy-no-pid')), true,
    'legacy pid-less dir survives the sweep until the age fallback');
assert.ok(fs.readdirSync(bridgeRoot).some(name => new RegExp(`^p${child.pid}-`).test(name)),
    'the bridge tags its own staged dir with its pid');
assert.ok(init.tools.includes('mcp__demo__ping'));
send({ type: 'control_request', request_id: 'settings-1', request: { subtype: 'get_settings' } });
const settingsReply = await waitFor(m => m.type === 'control_response' && m.response?.request_id === 'settings-1');
assert.ok(settingsReply.response.response.effective && settingsReply.response.response.effective.permissions,
    'get_settings returns an effective settings object the editor can read');
assert.equal(settingsReply.response.response.applied.model, 'fake-model',
    'get_settings reports the applied Pi model so the page send guard can confirm it');
await new Promise(r => setTimeout(r, 150));
const effortReply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no effort confirmation over IPC')), 3000);
    child.once('message', (m) => { if (m && m.type === 'effort' && m.key === 'effort-key-1') { clearTimeout(timer); resolve(m); } });
    child.send({ type: 'effort', key: 'effort-key-1', seq: 7, level: 'high' });
});
assert.equal(effortReply.level, 'high');
assert.equal(effortReply.seq, 7);
assert.deepEqual(effortReply.levels, ['low', 'high']);
assert.equal(effortReply.error, undefined);

// Plain text turn
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } });
const a1 = await waitFor(m => m.type === 'assistant' && m.message?.content?.some(b => b.text?.startsWith('echo:hello')));
assert.ok(a1);
const r1 = await waitFor(m => m.type === 'result' && m.num_turns === 1);
assert.equal(r1.is_error, false);
assert.match(r1.result, /echo:hello/);
assert.match(r1.result, /\[Task stage reporting\]/, 'the first Pi prompt receives the progress reporting brief');

// Permission: bridge forwards can_use_tool to the editor and maps the answer back
messages.length = 0;
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'need tool' }] } });
const perm = await waitFor(m => m.type === 'control_request' && m.request?.subtype === 'can_use_tool');
assert.equal(perm.request.tool_name, 'Bash');
assert.equal(perm.request.input.command, 'echo hi');
send({ type: 'control_response', response: { subtype: 'success', request_id: perm.request_id, response: { behavior: 'allow', updatedInput: perm.request.input } } });
const toolUse = await waitFor(m => m.type === 'assistant' && m.message?.content?.some(b => b.type === 'tool_use'));
assert.equal(toolUse.message.content.find(b => b.type === 'tool_use').name, 'bash');
const toolResult = await waitFor(m => m.type === 'user' && m.message?.content?.[0]?.type === 'tool_result');
assert.equal(toolResult.message.content[0].tool_use_id, 'c1');
const r2 = await waitFor(m => m.type === 'result' && m.num_turns === 2);
assert.match(r2.result, /tool allowed and ran/);

// Denied permission blocks the tool
messages.length = 0;
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'need tool 2' }] } });
const perm2 = await waitFor(m => m.type === 'control_request' && m.request?.subtype === 'can_use_tool');
send({ type: 'control_response', response: { subtype: 'success', request_id: perm2.request_id, response: { behavior: 'deny', message: 'no' } } });
const r3 = await waitFor(m => m.type === 'result' && m.num_turns === 3);
assert.match(r3.result, /tool denied/);

// Host MCP tool runs through the bridge and comes back to Pi as the custom tool result
messages.length = 0;
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'need mcp' }] } });
const r4 = await waitFor(m => m.type === 'result' && m.num_turns === 4);
assert.match(r4.result, /mcp:pong-5/);

// Auto-mode analogue: a safe shell command runs without a permission question; a risky one asks.
const modeReply = new Promise(r => waiters.push(m => { if (m.type === 'control_response' && m.response?.request_id === 'mode-auto') r(m); }));
send({ type: 'control_request', request_id: 'mode-auto', request: { subtype: 'set_permission_mode', mode: 'auto' } });
const modeResponse = await modeReply;
assert.equal(modeResponse.response.response.mode, 'auto');
messages.length = 0;
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'need tool auto' }] } });
const r5 = await waitFor(m => m.type === 'result' && m.num_turns === 5);
assert.match(r5.result, /tool allowed and ran/);
assert.equal(messages.some(m => m.type === 'control_request' && m.request?.subtype === 'can_use_tool'), false, 'auto mode allows a safe command without asking');
messages.length = 0;
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'need chain tool' }] } });
const r5b = await waitFor(m => m.type === 'result' && m.num_turns === 6);
assert.match(r5b.result, /tool allowed and ran/);
assert.equal(messages.some(m => m.type === 'control_request' && m.request?.subtype === 'can_use_tool'), false, 'auto mode allows a safe chained/read-only shell pipeline');
messages.length = 0;
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'need risky' }] } });
const permAuto = await waitFor(m => m.type === 'control_request' && m.request?.subtype === 'can_use_tool');
assert.equal(permAuto.request.input.command, 'rm -rf /tmp/x');
send({ type: 'control_response', response: { subtype: 'success', request_id: permAuto.request_id, response: { behavior: 'deny', message: 'no' } } });
const r6 = await waitFor(m => m.type === 'result' && m.num_turns === 7);
assert.match(r6.result, /tool denied/);

// Bypass permissions selected through the SDK control request accepts every tool without asking.
const bypassReply = new Promise(r => waiters.push(m => { if (m.type === 'control_response' && m.response?.request_id === 'mode-bypass') r(m); }));
send({ type: 'control_request', request_id: 'mode-bypass', request: { subtype: 'set_permission_mode', mode: 'bypassPermissions' } });
const bypassResponse = await bypassReply;
assert.equal(bypassResponse.response.response.mode, 'bypassPermissions');
messages.length = 0;
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'need risky' }] } });
const r7 = await waitFor(m => m.type === 'result' && m.num_turns === 8);
assert.match(r7.result, /tool allowed and ran/);
assert.equal(messages.some(m => m.type === 'control_request' && m.request?.subtype === 'can_use_tool'), false,
    'bypassPermissions runs a risky command without a permission question');

// Transcript written in the editor's format
const slug = tmp.replace(/[^A-Za-z0-9]/g, '-');
const transcriptFile = path.join(home, '.claude', 'projects', slug, config.sessionId + '.jsonl');
const lines = fs.readFileSync(transcriptFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
assert.ok(lines.some(l => l.type === 'user' && l.message.content[0].text === 'hello'));
assert.ok(lines.some(l => l.type === 'assistant' && l.message.content.some(b => b.type === 'text')));
assert.ok(lines.some(l => l.type === 'user' && Array.isArray(l.message.content)
    && l.message.content.some(b => b.type === 'tool_result' && b.tool_use_id === 'c1')),
    'tool results are persisted to the transcript, not only emitted live');
assert.ok(lines.every(l => l.sessionId === config.sessionId));

// A turn interrupted before its tool results were recorded is repaired on the next bridge start:
// a synthetic tool_result record is inserted so a reopened history does not render the tool as
// still running, and the chain is rewired through it.
fs.appendFileSync(transcriptFile, [
    JSON.stringify({ parentUuid: null, isSidechain: false, ccxPiBridge: true, type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'dangle-1', name: 'bash', input: { command: 'ls' } }] },
        uuid: 'dangle-a', timestamp: '2026-01-01T00:00:00.000Z', sessionId: config.sessionId, cwd: tmp, version: 'test' }),
    JSON.stringify({ parentUuid: 'dangle-a', isSidechain: false, ccxPiBridge: true, type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'after the interrupted turn' }] },
        uuid: 'dangle-u', timestamp: '2026-01-01T00:00:01.000Z', sessionId: config.sessionId, cwd: tmp, version: 'test' }),
].join('\n') + '\n');
const child2 = spawn(process.execPath, [path.join(root, 'runtime', 'pi-session-bridge.mjs')], {
    cwd: tmp,
    env: { ...process.env, HOME: home, USERPROFILE: home,
        PI_BRIDGE_CONFIG: Buffer.from(JSON.stringify({ ...config, mcpServers: {} })).toString('base64') },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
});
await new Promise((resolve, reject) => {
    child2.stderr.on('data', d => { stderr += d.toString(); });
    const timer = setTimeout(() => reject(new Error('second bridge init timeout')), 8000);
    child2.stdout.setEncoding('utf8');
    child2.stdout.on('data', (chunk) => {
        if (String(chunk).includes('"subtype":"init"')) { clearTimeout(timer); resolve(); }
    });
    child2.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'init-2',
        request: { subtype: 'initialize', mcpServers: {} } }) + '\n');
});
const repaired = fs.readFileSync(transcriptFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
const synthetic = repaired.find(l => l.type === 'user' && Array.isArray(l.message?.content)
    && l.message.content.some(b => b.type === 'tool_result' && b.tool_use_id === 'dangle-1'));
assert.ok(synthetic, 'interrupted tool call gets a synthetic tool_result record');
assert.equal(synthetic.message.content[0].is_error, true);
const dangleAssistant = repaired.find(l => l.uuid === 'dangle-a');
assert.ok(dangleAssistant.parentUuid, 'the detached bridge root is reattached to the conversation');
assert.equal(synthetic.parentUuid, 'dangle-a');
const afterUser = repaired.find(l => l.uuid === 'dangle-u');
assert.equal(afterUser.parentUuid, synthetic.uuid,
    'the record after the interrupted turn is rewired through the synthetic result');
child2.kill();
const { repairTranscriptFile } = createRequire(import.meta.url)('../runtime/pi-transcript-repair.cjs');
assert.equal(repairTranscriptFile(transcriptFile, { version: 'test', sessionId: config.sessionId, cwd: tmp }), true,
    'a Pi turn left without a closing assistant reply is completed on repair');
const closed = fs.readFileSync(transcriptFile, 'utf8').trim().split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
const lastMessage = closed.filter(l => l.type === 'user' || l.type === 'assistant').at(-1);
assert.equal(lastMessage.type, 'assistant');
assert.equal(lastMessage.message.stop_reason, 'end_turn');
assert.match(lastMessage.message.content[0].text, /interrupted/i);
assert.equal(repairTranscriptFile(transcriptFile, { version: 'test', sessionId: config.sessionId, cwd: tmp }), false,
    'repair is idempotent once the closing record exists');

child.kill();
assert.ok(stderr.length < 100 || !/uncaught/i.test(stderr));
console.log('PASS — Pi session bridge speaks editor protocol, permissions, MCP tools and transcript');
await new Promise(r => setTimeout(r, 300));
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
process.exit(0);
