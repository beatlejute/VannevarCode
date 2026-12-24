// Local Anthropic Messages proxy for the Pi CLI route used by the base Claude Code chat.
// URL: /pi/<encodeURIComponent(provider)>/<encodeURIComponent(model)>/v1/messages
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {appendFileSync, existsSync, writeFileSync, unlinkSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';

const require = createRequire(import.meta.url);
const {piCommand} = require('../pi-cli.cjs');
const portIndex = process.argv.indexOf('--port');
const PORT = Number((portIndex !== -1 && process.argv[portIndex + 1]) || process.env.VANNEVAR_PI_PROXY_PORT || 8798);
const token = process.env.VANNEVAR_PI_TOKEN;
if (!token) throw new Error('Missing local Pi authorization');
delete process.env.VANNEVAR_PI_TOKEN;
const delegateKey=process.env.VANNEVAR_PI_DELEGATE;
delete process.env.VANNEVAR_PI_DELEGATE;
const active = new Set();
// Claude can retry the same turn without its optional trailing context blocks.
const refusals = new Map();
function retryKey(provider,model,request) {
    const messages = Array.isArray(request?.messages) ? request.messages : [];
    const turns = messages.map(m => Array.isArray(m?.content) ? {...m,content:m.content.filter(b =>
        ['text','image','tool_use','tool_result'].includes(b?.type))} : m).filter(m => m?.content?.length);
    return createHash('sha256').update(JSON.stringify([provider,model,request?.metadata,turns])).digest('hex');
}
function providerError(value) {
    if (value instanceof Error && value.status) return value;
    const text = String(value?.message || value);
    const prefix = /^\s*(?:HTTP\s+)?([45]\d\d)\b[:\s-]*/i.exec(text);
    const body = text.slice(prefix?.[0].length || 0).trim();
    function parse(raw) {
        if (typeof raw !== 'string') return raw;
        try { return JSON.parse(raw.split('\n')[0]); } catch { return null; }
    }
    const data = value && typeof value === 'object' && !(value instanceof Error) ? value : parse(body);
    const detail = data?.error || data;
    const raw = detail?.metadata?.raw;
    const nested = parse(raw);
    const code = [prefix?.[1],data?.status,detail?.status,detail?.code,nested?.status].find(n=>/^[45]\d\d$/.test(n));
    const status = Number(code) || 502;
    const reason = [nested?.error?.message,nested?.detail,nested?.message,!nested && raw,detail?.detail,detail?.message,
        typeof detail === 'string' && detail,!data && body].find(v=>typeof v === 'string' && v.trim()) || 'Provider request failed';
    const terminal = status < 500 && ![408,409,429].includes(status);
    const type = ({401:'authentication_error',403:'permission_error',404:'not_found_error',413:'request_too_large',429:'rate_limit_error',529:'overloaded_error'})[status]
        || (terminal ? 'invalid_request_error' : 'api_error');
    return Object.assign(new Error(reason.slice(0,600)),{status,type,terminal});
}

function sendJson(res, status, value) {
    if (res.headersSent) return;
    res.writeHead(status, {'content-type': 'application/json'});
    res.end(JSON.stringify(value));
}
function sendError(res, status, message, type = 'api_error') {
    sendJson(res, status, {type: 'error', error: {type, message}});
}
const LOG_FILE = path.join(os.homedir(), '.claude', 'vannevar', 'pi-proxy.log');
function plog(...parts) {
    try {
        appendFileSync(LOG_FILE, `${new Date().toISOString()} ${parts.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')}
`);
    } catch {}
}
function readBody(req) {
    return new Promise((resolve, reject) => {
        req.setEncoding('utf8');
        let data = '';
        let tooLarge = false;
        req.on('data', (c) => {
            if (tooLarge) return;
            data += c;
            if (data.length > 64 * 1024 * 1024) {
                tooLarge = true;
                reject(new Error('body too large'));
            }
        });
        req.on('end', () => { if (!tooLarge) resolve(data); });
        req.on('error', reject);
    });
}
function buildPrompt(request, options = {}) {
    const images = [];
    const baseTime = Date.now();
    let seq = 0;
    const nextTime = () => baseTime + seq++;
    const zeroUsage = () => ({input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0,
        cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0}});
    // Old proxy versions serialized tool activity as text and some models copied those markers.
    // Hide marker syntax in historical assistant text while keeping the visible record intact.
    const historyText = value => String(value ?? '')
        .replace(/\[tool(?=[\s\]])/gi, '‹tool')
        .replace(/<(\/?)(past_tool_(?:call|result))([^>]*)>/gi, '‹$1$2$3›');
    const image = block => {
        const {type, media_type:mimeType, data} = block.source || {};
        if (type !== 'base64' || !['image/png','image/jpeg','image/gif','image/webp'].includes(mimeType)
            || typeof data !== 'string' || !data || Buffer.from(data,'base64').toString('base64') !== data)
            throw new Error('Pi requires an inline PNG, JPEG, GIF or WebP image.');
        return {type:'image', data, mimeType};
    };
    const blocks = content => typeof content === 'string' ? [{type:'text', text:content}]
        : Array.isArray(content) ? content : [];
    const systemText = system => typeof system === 'string' ? system
        : Array.isArray(system) ? system.map(b => b.type === 'text' ? b.text : '').filter(Boolean).join('\n') : '';
    const toolContent = content => {
        const out = blocks(content).map(b => b.type === 'text' ? {type:'text', text:b.text ?? ''}
            : b.type === 'image' ? image(b) : null).filter(Boolean);
        return out.length ? out : [{type:'text', text:''}];
    };
    const toolNames = new Map();
    for (const m of request.messages || []) if (m.role === 'assistant')
        for (const b of blocks(m.content)) if (b.type === 'tool_use' && typeof b.id === 'string') toolNames.set(b.id, b.name || 'tool');
    const toolResult = b => ({
        role:'toolResult', toolCallId:b.tool_use_id, toolName:toolNames.get(b.tool_use_id) || 'tool',
        content:toolContent(b.content), isError:!!b.is_error, timestamp:nextTime(),
    });
    const convert = m => {
        if (m.role === 'assistant') {
            const content = [];
            for (const b of blocks(m.content)) {
                if (b.type === 'text') content.push({type:'text', text:historyText(b.text)});
                else if (b.type === 'tool_use')
                    content.push({type:'toolCall', id:b.id, name:b.name, arguments:b.input && typeof b.input === 'object' ? b.input : {}});
                else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking)
                    content.push({type:'thinking', thinking:b.thinking});
            }
            return content.length ? [{
                role:'assistant', content, api:'anthropic-messages', provider:options.provider || 'history',
                model:options.model || 'history', usage:zeroUsage(),
                stopReason:content.some(b=>b.type === 'toolCall') ? 'toolUse' : 'stop', timestamp:nextTime(),
            }] : [];
        }
        if (m.role === 'user' || m.role === 'system') {
            const results = [], rest = [];
            for (const b of blocks(m.content)) {
                if (b.type === 'tool_result') results.push(toolResult(b));
                else if (b.type === 'text') rest.push({type:'text', text:b.text ?? ''});
                else if (b.type === 'image') rest.push(image(b));
            }
            return rest.length ? [...results, {role:'user', content:rest, timestamp:nextTime()}] : results;
        }
        return [];
    };
    const history = [];
    if (request.system) {
        const text = systemText(request.system);
        if (text) history.push({role:'user', content:[{type:'text', text}], timestamp:nextTime()});
    }
    const messages = request.messages || [];
    const lastIndex = messages.findLastIndex(m => m.role !== 'system');
    let currentText = '', sawToolResult = false, trailing = null;
    for (let i = 0; i < messages.length; i++) {
        if (i !== lastIndex) { history.push(...convert(messages[i])); continue; }
        const m = messages[i];
        if (m.role === 'user') {
            const parts = [], rest = [];
            for (const b of blocks(m.content)) {
                if (b.type === 'tool_result') { trailing = [...(trailing || []), b]; sawToolResult = true; }
                else if (b.type === 'text') { if (b.text) parts.push(b.text); }
                else if (b.type === 'image') { const img = image(b); images.push(img); parts.push(`[Image ${images.length}]`); }
            }
            if (trailing) for (const b of trailing) history.push(toolResult(b));
            currentText = parts.join('\n');
        } else {
            history.push(...convert(m));
        }
    }
    const guidance = 'Use the provided structured tool-calling interface for any tool call. Never write tool-call markup in your text response. Respect tool results and do not retry denied actions.';
    const fallback = sawToolResult ? 'Respond to the tool results above.' : 'Respond to the current turn.';
    const prompt = [currentText || fallback, guidance].filter(Boolean).join('\n\n');
    return {prompt, images, messages:history};
}
function offeredTools(request) {
    const choice = request.tool_choice;
    if (choice?.type === 'none') return [];
    return (request.tools || []).filter(tool => typeof tool?.name === 'string' && tool.input_schema?.type === 'object'
        && (choice?.type !== 'tool' || tool.name === choice.name));
}
function thinkingLevel(request) {
    const thinking = request && request.thinking;
    if (thinking && thinking.type === 'disabled') return 'off';
    const effort = request.output_config?.effort;
    if (['low','medium','high','xhigh','max'].includes(effort)) return effort;
    const budget = thinking && typeof thinking.budget_tokens === 'number' ? thinking.budget_tokens : 0;
    if (budget > 0) {
        if (budget <= 2048) return 'low';
        if (budget <= 8192) return 'medium';
        return 'high';
    }
    // Pi models may default to a high reasoning level; keep the proxy responsive.
    return 'low';
}
const efforts = new Map();
process.on('message', async msg => {
    if (msg?.type === 'forget-effort') { efforts.delete(msg.key); return; }
    if (msg?.type === 'invoke') {
        const route=efforts.get(msg.route);
        const ok=!!route?.hooks?.trusted && typeof msg.text==='string';
        if (ok) route.invocation={text:msg.text,source:msg.source,expires:Date.now()+30000};
        if (process.connected) process.send({type:'commands',key:msg.key,error:ok ? null : 'Pi channel unavailable.'});
        return;
    }
    if (msg?.type === 'commands') {
        const hooks=msg.hooks;
        try {
            if (!hooks?.trusted) throw Error('Workspace not trusted');
            const extensions=require('../pi-hooks.cjs').enabled(hooks);
            const commands=await runPi({catalog:true,tools:[],extensions,directory:hooks.cwd,signal:new AbortController().signal});
            if (process.connected) process.send({type:'commands',key:msg.key,commands});
        } catch { if (process.connected) process.send({type:'commands',key:msg.key,error:'Pi command discovery failed.'}); }
        return;
    }
    if (msg?.type !== 'effort') return;
    const {key,provider,model,level,seq} = msg;
    const previous = efforts.get(key);
    const entry = {provider,model,seq,hooks:msg.hooks};
    efforts.set(key,entry);
    try {
        const result = await runPi({provider,model,thinking:level,tools:[],probe:true,signal:new AbortController().signal});
        if (efforts.get(key) !== entry) return;
        Object.assign(entry,result);
    } catch {
        if (efforts.get(key) !== entry) return;
        if (previous?.level) efforts.set(key,previous); else efforts.delete(key);
        entry.error = 'Pi could not verify the thinking level.';
    }
    if (process.connected) process.send({type:'effort',key,seq,level:entry.level,levels:entry.levels,error:entry.error});
});
function runPi({provider, model, prompt, images, tools, thinking, signal, onText, probe, pinned, extensions = [], directory, catalog, command, instructions = [], messages = []}) {
    const guard = fileURLToPath(new URL('./pi-guard.mjs', import.meta.url));
    const resources=[];
    if ((catalog || command) && directory && require('../pi-mcp.cjs').projectAllowed(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(),'.pi','agent'),directory)) {
        for (const [flag,folder] of [['--skill','skills'],['--prompt-template','prompts']]) {
            const dir=path.join(directory,'.pi',folder);
            if (existsSync(dir)) resources.push(flag,dir);
        }
    }
    const args = ['--mode','rpc','--no-session','--no-builtin-tools','--no-extensions',
        ...extensions.flatMap(row=>['--extension',row.path]),'--extension',guard,...(catalog || command ? resources : ['--no-skills','--no-prompt-templates']),'--no-context-files','--no-mcp',...instructions,
        '--no-approve',...(probe || catalog ? ['--offline'] : []),...(catalog ? [] : ['--thinking',thinking,'--provider',provider,'--model',model])];
    return new Promise((resolve,reject) => {
        const cwd = directory || process.env.VANNEVAR_PI_CWD || process.cwd();
        if (!existsSync(cwd)) return reject(new Error('Pi workspace no longer exists'));
        const file = path.join(os.tmpdir(), `pi-tools-${randomUUID()}.json`);
        const cleanup = () => { try { unlinkSync(file); } catch {} };
        const gate = extensions.length ? randomUUID() : '';
        const pendingCalls = new Map();
        let child;
        try {
            writeFileSync(file,JSON.stringify({tools,messages}),{flag:'wx',mode:0o600});
            const cmd=piCommand(args);
            child = spawn(cmd.file,cmd.args,{cwd,detached:process.platform!=='win32',env:{...cmd.env,VANNEVAR_TOOL_FILE:file,VANNEVAR_HOOK_GATE:gate},stdio:['pipe','pipe','pipe'],windowsHide:true});
        } catch (err) { cleanup(); return reject(err); }
        let levels, commands, notification;
        const calls = [];
        let usage = {input_tokens:0, output_tokens:0};
        let settled = false, ready = false, state, started = false, text = '', failure = '', turn = '';
        const timer = setTimeout(() => finish('Pi CLI timed out'),probe || catalog ? 10000 : 300000);
        const abort = () => finish('Pi request cancelled');
        function finish(error) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort',abort);
            cleanup();
            // A POSIX wrapper can start Pi without replacing itself. Stop the private group.
            if (child.pid && child.exitCode===null && child.signalCode===null) {
                if (process.platform==='win32') child.kill();
                else {
                    try { process.kill(-child.pid,'SIGKILL'); } catch { child.kill('SIGKILL'); }
                }
            }
            if (error) reject(providerError(error)); else resolve(catalog ? commands : probe ? {levels,level:state.thinkingLevel} : {text,calls,usage});
        }
        function send(value) {
            if (!settled) child.stdin.write(JSON.stringify(value) + '\n');
        }
        function append(delta) {
            if (!delta) return;
            const piece = !turn && text ? '\n\n' + delta : delta;
            turn += delta;
            text += piece;
            onText?.(piece);
        }
        signal.addEventListener('abort',abort,{once:true});
        child.on('error', e => finish(e.message));
        child.stdin.on('error', () => finish('Pi RPC input closed'));
        child.stderr.resume();
        child.on('close',code => finish(`Pi RPC exited before completion (${code})`));
        createInterface({input:child.stdout,crlfDelay:Infinity}).on('line',line => {
            if (settled) return;
            let event;
            try { event = JSON.parse(line); } catch { return; }
            if (event.type === 'extension_ui_request') {
                if (event.method === 'notify' && event.message === 'pi-guard-ready') { ready = true; cleanup(); }
                else if (gate && event.method === 'notify' && event.message?.startsWith(gate)) {
                    let approval;
                    try { approval=JSON.parse(event.message.slice(gate.length)); } catch { return finish('400: Invalid Pi hook response'); }
                    const call=pendingCalls.get(approval.id);
                    if (!call || call.name!==approval.name || !approval.input || typeof approval.input!=='object' || Array.isArray(approval.input))
                        return finish('400: Pi hook mismatch');
                    call.input=approval.input;
                    pendingCalls.delete(approval.id);
                    if (!pendingCalls.size) return finish();
                }
                else if (command && event.method === 'notify') notification = event.message;
                else if (command && ['select','input','editor'].includes(event.method)) return finish('400: This command requires interactive Pi.');
                else if (event.method === 'confirm') send({type:'extension_ui_response', id:event.id, confirmed:false});
            } else if (gate && event.type === 'tool_execution_end' && pendingCalls.has(event.toolCallId)) {
                return finish('403: Pi hook denied the tool call or validation failed.');
            } else if (event.type === 'response') {
                if (!event.success) return finish(event.error || 'Pi rejected the request');
                if (event.command === 'get_commands') {
                    commands=(event.data?.commands || []).filter(c=>['extension','skill','prompt'].includes(c.source) && /^[\w.:/-]+$/.test(c.name))
                        .map(c=>({name:c.name,source:c.source,description:String(c.description || '').slice(0,512)}));
                    if (catalog) return finish();
                    const matches=commands.filter(c=>c.name===command.name);
                    if (matches.length!==1 || (command.source && matches[0].source!==command.source))
                        return finish('400: Pi command no longer available.');
                }
                if (command && event.command==='prompt' && event.data?.disposition==='handled') {
                    send({type:'get_state',id:'after-command'});
                }
                if (event.id==='after-command' && !event.data?.isStreaming) {
                    if (!text) append(notification || 'Pi command handled.');
                    return finish();
                }
                if (event.command === 'get_available_thinking_levels') levels = event.data?.levels;
                if (event.command === 'get_state') state = event.data;
            } else if (event.type === 'message_start' && event.message?.role === 'assistant') {
                turn = ''; failure = '';
            } else if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
                append(event.assistantMessageEvent.delta);
            } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
                if ((event.message.model && event.message.model !== model) || (event.message.provider && event.message.provider !== provider)) return finish('Pi response provider/model mismatch');
                if (event.message.stopReason === 'error') {
                    failure = providerError(event.message.errorMessage || 'Pi provider error');
                    if (failure.terminal) return finish(failure);
                    return;
                }
                const counts = event.message.usage;
                if (counts) usage = {input_tokens:counts.input ?? 0, output_tokens:counts.output ?? 0,
                    cache_read_input_tokens:counts.cacheRead ?? 0, cache_creation_input_tokens:counts.cacheWrite ?? 0};
                if (!turn) append(event.message.content?.filter(b=>b.type==='text').map(b=>b.text).join(''));
                for (const block of event.message.content || []) {
                    if (block.type !== 'toolCall') continue;
                    if (!tools.some(t => t.name === block.name) || !block.arguments || typeof block.arguments !== 'object' || Array.isArray(block.arguments))
                        return finish('Pi requested an unavailable or malformed tool');
                    calls.push({type:'tool_use', id:'toolu_' + randomUUID().replaceAll('-',''), name:block.name, input:block.arguments});
                    if (gate) {
                        if (!block.id || pendingCalls.has(block.id)) return finish('400: Invalid Pi tool identifier');
                        pendingCalls.set(block.id,calls.at(-1));
                    }
                }
                if (calls.length && !gate) return finish();
            } else if (pendingCalls.size && ['turn_end','agent_end','agent_settled'].includes(event.type)) {
                return finish('403: Pi did not approve the tool call.');
            } else if (started && event.type === 'agent_settled') {
                return finish(failure || (!text.trim() && 'Pi CLI returned no text'));
            }
            if (state && !started && (!probe || levels) && (!command || commands)) {
                if (!ready) return finish('Pi tool approval extension did not load');
                if (state.model?.id !== model || state.model?.provider !== provider) return finish('Pi provider/model mismatch; prompt not sent');
                if (probe) return finish(Array.isArray(levels) && levels.includes(state.thinkingLevel) ? null : 'Invalid Pi effort response');
                if (pinned && state.thinkingLevel !== thinking) return finish('400: Pi did not confirm the selected thinking level');
                if (images.length && !state.model?.input?.includes('image')) return finish('This Pi model does not accept images. Select a vision model.');
                started = true;
                send({type:'prompt',message:command ? command.text : prompt,images});
            }
        });
        if (catalog || command) send({type:'get_commands'});
        if (catalog) return;
        if (probe) send({type:'get_available_thinking_levels'});
        send({type:'get_state'});
    });
}
function writeSseHead(res) {
    if (res.headersSent) return;
    res.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive'});
}
function emit(res, event, data) {
    if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify({type: event, ...data})}\n\n`);
}
function messageObject(res, model, {text,calls,usage}) {
    sendJson(res, 200, {id: `msg_pi_${randomUUID()}`, type: 'message', role: 'assistant', model, content: [...(text ? [{type:'text',text}] : []), ...calls], stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null, usage});
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const segments = url.pathname.split('/').filter(Boolean);
    if (req.headers.authorization !== `Bearer ${token}` && req.headers['x-api-key'] !== token)
        return sendError(res, 401, 'Unauthorized', 'authentication_error');
    if (req.method !== 'POST') return sendError(res, 404, 'not found');
    const isPiPath = segments[0] === 'pi' && segments.length >= 3;
    if (!isPiPath) return sendError(res, 404, 'unknown route');
    const provider = decodeURIComponent(segments[1]);
    const model = decodeURIComponent(segments[2]);
    if (delegateKey) {
        const route=efforts.get(delegateKey);
        if (!route || req.headers['x-vannevar-route']!==delegateKey || route.provider!==provider || route.model!==model)
            return sendError(res,403,'Pi delegate route mismatch','permission_error');
    }
    if (url.pathname.endsWith('/count_tokens')) {
        const body = await readBody(req).catch(() => '{}');
        return sendJson(res, 200, {input_tokens: Math.max(1, Math.ceil(body.length / 4))});
    }
    if (!url.pathname.endsWith('/v1/messages') && !url.pathname.endsWith('/messages')) return sendError(res, 404, 'unknown Pi endpoint');
    let request;
    let rawBody;
    try { rawBody = await readBody(req); request = JSON.parse(rawBody); } catch (error) { plog('bad body', provider, model, String(error?.message || error)); return sendError(res, 400, 'invalid JSON body', 'invalid_request_error'); }
    const routeKey = req.headers['x-vannevar-route'];
    const effort = efforts.get(routeKey);
    if (routeKey && (!effort?.level || effort.model!==model || effort.provider!==provider))
        return sendError(res,400,'Pi effort is not confirmed for this model','invalid_request_error');
    let extensions;
    try { extensions = effort?.hooks ? require('../pi-hooks.cjs').enabled(effort.hooks) : []; }
    catch { return sendError(res,400,'Cannot verify Pi hook settings','invalid_request_error'); }
    let instructions;
    try { instructions = require('../pi-context.cjs').promptArgs(effort?.hooks); }
    catch { return sendError(res,400,'Cannot verify Pi instructions','invalid_request_error'); }
    const key = JSON.stringify([routeKey,instructions,extensions.map(row=>row.id),retryKey(provider,model,request)]);
    const prior = refusals.get(key);
    if (prior) {
        res.setHeader('x-should-retry','false');
        return sendError(res,prior.status,prior.message,prior.type);
    }
    const controller = new AbortController();
    if (res.destroyed) return;
    active.add(controller);
    res.once('close', () => {
        active.delete(controller);
        if (!res.writableEnded) controller.abort();
    });
    const pinned = !!routeKey && (!!delegateKey || request.thinking?.type !== 'disabled');
    const thinking = pinned ? effort.level : thinkingLevel(request);
    plog('request', provider, model, 'bytes=' + rawBody.length, 'messages=' + (Array.isArray(request.messages) ? request.messages.length : 0), 'stream=' + (request.stream === true), 'thinking=' + thinking, 'thinkingParam=' + JSON.stringify(request.thinking || null));
    try {
        let input;
        try { input = buildPrompt(request,{provider,model}); } catch (e) { return sendError(res,400,e.message,'invalid_request_error'); }
        const {prompt,images,messages} = input;
        const last=request.messages?.findLast(m=>m.role!=='system');
        const blocks=typeof last?.content==='string' ? [{type:'text',text:last.content}] : last?.content || [];
        const marker=last?.role==='user' && !blocks.some(b=>b.type==='tool_result') && blocks.find(b=>b.type==='text' && b.text?.startsWith('[Pi command] /'));
        let command;
        if (marker) {
            if (!effort?.invocation || effort.invocation.text !== marker.text || effort.invocation.expires < Date.now() ||
                effort.model !== model || effort.provider !== provider)
                return sendError(res,400,'No matching Pi command submitted from this chat.','invalid_request_error');
            const source=effort.invocation.source;
            delete effort.invocation;
            const text=marker.text.slice('[Pi command] '.length);
            command={text,source,name:text.slice(1).split(/\s/)[0]};
        }
        const tools = offeredTools(request);
        const directory = effort?.hooks?.cwd;
        plog('prompt-bytes', provider, model, Buffer.byteLength(prompt));
        if (request.stream) {
            const id = `msg_pi_${randomUUID()}`;
            // Keep the HTTP status available until Pi actually produces output.
            function beginStream() {
                if (res.headersSent || res.destroyed) return;
                writeSseHead(res);
                emit(res, 'message_start', {message: {id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: {input_tokens: 0, output_tokens: 0}}});
            }
            let index = 0, opened = false;
            const {text,calls,usage} = await runPi({provider, model, prompt, images, tools, thinking, pinned, extensions, directory, command, instructions, messages, signal:controller.signal, onText(delta) {
                beginStream();
                if (!opened) emit(res,'content_block_start',{index,content_block:{type:'text',text:''}});
                opened = true;
                emit(res,'content_block_delta',{index,delta:{type:'text_delta',text:delta}});
            }});
            beginStream();
            if (opened) emit(res,'content_block_stop',{index:index++});
            for (const call of calls) {
                emit(res,'content_block_start',{index,content_block:{...call,input:{}}});
                emit(res,'content_block_delta',{index,delta:{type:'input_json_delta',partial_json:JSON.stringify(call.input)}});
                emit(res,'content_block_stop',{index:index++});
            }
            emit(res,'message_delta',{delta:{stop_reason:calls.length ? 'tool_use' : 'end_turn',stop_sequence:null},usage});
            emit(res, 'message_stop', {});
            plog('response', provider, model, 'chars=' + text.length);
            res.end();
            return;
        }
        const result = await runPi({provider, model, prompt, images, tools, thinking, pinned, extensions, directory, command, instructions, messages, signal: controller.signal});
        plog('response', provider, model, 'chars=' + result.text.length);
        return messageObject(res, model, result);
    } catch (error) {
        if (res.destroyed || controller.signal.aborted) return;
        const {status,type,terminal,message:reason} = providerError(error);
        const message = `Pi · ${provider} · ${model}: ${reason}`;
        if (terminal && !refusals.has(key)) {
            refusals.set(key,{status,type,message});
            setTimeout(() => refusals.delete(key),10000).unref();
        }
        plog('error', provider, model, status, type);
        if (res.headersSent) {
            emit(res, 'error', {error: {type, message}});
            return res.end();
        }
        if (terminal) res.setHeader('x-should-retry','false');
        return sendError(res, status, message, type);
    }
});
process.on('unhandledRejection', (e) => plog('unhandledRejection', String(e && e.stack || e)));
process.on('uncaughtException', (e) => plog('uncaughtException', String(e && e.stack || e)));
server.listen(PORT, '127.0.0.1', () => { if (delegateKey && process.connected) process.send({type:'listening',port:server.address().port}); plog('listening', String(PORT)); console.log(`vannevar pi proxy listening on 127.0.0.1:${server.address().port}`); });
server.on('error', (e) => { console.error(`pi proxy error: ${e.message}`); process.exit(1); });

process.once('disconnect', () => {
    for (const controller of active) controller.abort();
    server.close();
    server.closeAllConnections();
});
