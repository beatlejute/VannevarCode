import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, beforeEach, test} from 'node:test';
import sbx from '../runtime/sbx.cjs';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'guest delegate ')));
const root = path.join(tmp, 'project'), runtime = path.join(tmp, 'runtime');
fs.mkdirSync(root);
Object.assign(process.env, {VANNEVAR_RUNTIME_DIR:runtime, VANNEVAR_PROFILES_DIR:path.join(tmp,'profiles'),
    VANNEVAR_CLAUDE_BIN:path.join(tmp,'never-launch-host-cli'), ANTHROPIC_API_KEY:'host-only-canary'});
const {prepare, execute, callTool, handle, MODES} = await import('../runtime/mcp/agent-server.mjs');
const params = {environment:'lab', prompt:'guest task'};
const script = `let input=''; process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>console.log(JSON.stringify({
    result:input+' '+(process.env.ANTHROPIC_API_KEY || 'isolated'),session_id:'../../outside',modelUsage:{served:{inputTokens:1}}})));`;
let calls;
function backend(t, overrides={}) {
    for (const [key, fn] of Object.entries({
        listEnvironments:async cwd=>[{name:'lab',enabled:true,path:'/workspace'}],
        probeEnvironment:async (name,cwd)=>({name,path:'/workspace',claudeAvailable:true,piAvailable:true}),
        sandboxCommand:()=>({file:process.execPath,args:['-e',script]}), ...overrides
    })) t.mock.method(sbx,key,(...args)=>{calls.push([key,...args]);return fn(...args);});
}
beforeEach(()=>{calls=[]; Object.assign(process.env,{VANNEVAR_SBX_ENABLED:'1',VANNEVAR_SBX_ROOT:root});
    delete process.env.VANNEVAR_SBX_PARENT;delete process.env.VANNEVAR_AGENT_DEPTH;});
after(()=>fs.rmSync(tmp,{recursive:true,force:true}));

async function tools(t) {
    let text; const write=t.mock.method(process.stdout,'write',s=>{text=s;return true;});
    try {await handle({id:1,method:'tools/list'});return JSON.parse(text).result.tools;}
    finally {write.mock.restore();}
}
test('disabled route preserves host tools; request data cannot enable sandbox discovery or execution',async t=>{
    backend(t); delete process.env.VANNEVAR_SBX_ENABLED;
    const list=await tools(t);
    assert(!list.some(x=>x.name==='list_environments'));assert(!list.find(x=>x.name==='run_agent').inputSchema.properties.environment);
    await assert.rejects(prepare({...params,enabled:true,cwd:root}),/disabled/i);
    await assert.rejects(callTool('list_environments',{enabled:true,root}),/disabled/i);
    assert.equal(calls.length,0);
});
test('only an extension-configured absolute root permits inventory or launch',async t=>{
    backend(t); const list=await tools(t);
    assert(list.some(x=>x.name==='list_environments'));assert(list.find(x=>x.name==='run_agent').inputSchema.properties.environment);
    assert.match(await callTool('list_environments',{}),/lab/);assert.deepEqual(calls,[['listEnvironments',root]]);
    for (const bad of [undefined,'.']) {
        if (bad===undefined) delete process.env.VANNEVAR_SBX_ROOT; else process.env.VANNEVAR_SBX_ROOT=bad;
        await assert.rejects(prepare({...params,cwd:root}),/root/i);
        await assert.rejects(callTool('list_environments',{cwd:root}),/root|argument/i);
    }
    assert.equal(calls.length,1);
});
test('guest parent defaults to its sandbox; host selection, host tools and profile probing cannot escape it',async t=>{
    backend(t);process.env.VANNEVAR_SBX_PARENT='lab';
    assert(!(await tools(t)).some(x=>x.name==='channel_tools'));
    await assert.rejects(callTool('channel_tools',{}),/guest|sandbox/);
    await assert.rejects(callTool('run_agent',{environment:'host',allowHost:true,prompt:'avoid'}),/host/i);
    assert.match(await callTool('list_profiles',{}),/guest/i);
    assert.equal((await prepare({prompt:'inherit'})).environment,'lab');
    process.env.VANNEVAR_SBX_ENABLED='0';
    await assert.rejects(prepare({prompt:'no fallback'}),/disabled/i);
});
test('mode, model, effort and guest deadline are carried in argv, host capabilities and paths are not',async t=>{
    backend(t); const ctx=await prepare({...params,mode:'read+exec',model:'haiku',effort:'high',timeout_ms:30000});
    assert.equal(ctx.cwd,'/workspace');assert.equal(ctx.scopeId,null);assert.equal(ctx.mode,'exec');
    assert.deepEqual(calls[0],['probeEnvironment','lab',root]);
    const [,name,cwd,argv]=calls.at(-1);assert.equal(name,'lab');assert.equal(cwd,'/workspace');
    assert(argv.includes('claude'));assert(argv.includes('30s'));assert(argv.includes('haiku'));assert(argv.includes('high'));
    assert(argv.includes(MODES.exec.at(-1)));assert(!argv.join(' ').includes(root));assert(!argv.includes(params.prompt));
    assert(!Object.keys(ctx.env).some(k=>/TOKEN|API_KEY|VANNEVAR|ANTHROPIC|NODE_OPTIONS/i.test(k)));
    const report=await execute(ctx);assert.match(report,/guest task isolated/);assert.match(report,/environment: lab/);
    assert(!report.includes('continue it'));assert(!fs.existsSync(path.join(runtime,'bindings.json')));
    assert(!fs.existsSync(path.join(runtime,'agent-sessions.json')));assert(!fs.existsSync(path.join(tmp,'outside.json')));
    const card=JSON.parse(fs.readFileSync(path.join(runtime,'agent-runs',ctx.liveSession+'.json')));
    assert.equal(card.environment,'lab');assert.equal(card.state,'done');assert.equal(card.cwd,'/workspace');
});
test('unsupported arguments, quota limits and unavailable guests fail closed',async t=>{
    backend(t,{probeEnvironment:async name=>({name,path:'/workspace',claudeAvailable:false,piAvailable:true})});
    for (const patch of [{files:[root]}, {cwd:root}, {session:'12345678'}, {profile:'host-secret'}, {agent:'x'},
        {mode:'__proto__'}, {timeout_ms:-1}, {budget_usd:1}, {model:'--settings'}])
        await assert.rejects(prepare({...params,...patch}),/unsupported|not supported|invalid|guest|sandbox/i);
    assert.equal(calls.length,0);
    await assert.rejects(prepare(params),/claude.*unavailable/i);
    process.env.VANNEVAR_AGENT_DEPTH='2';await assert.rejects(prepare(params),/depth/i);
    assert.equal(calls.length,1);
});
test('Pi guest uses guest credentials, exact provider/model and read tools; unrestricted shell is not an exec allowlist',async t=>{
    backend(t,{sandboxCommand:()=>({file:process.execPath,args:['-e',`process.stdin.resume();process.stdin.on('end',()=>console.log('guest answer'));`]})});
    const pi={...params,cli:'pi',provider:'demo',model:'demo-v1',effort:'low'};
    for(const mode of ['exec','write']) await assert.rejects(prepare({...pi,mode}),/mode/i);
    const ctx=await prepare(pi);const argv=calls.at(-1)[3];
    for (const value of ['pi','--no-mcp','--no-extensions','--tools','read,grep,find,ls','--provider','demo','--model','demo-v1','--thinking','low']) assert(argv.includes(value));
    assert.match(await execute(ctx),/^guest answer/);
});
test('an sbx process failure cannot be reinterpreted as a successful guest result',async t=>{
    backend(t,{sandboxCommand:()=>({file:process.execPath,args:['-e',`console.log(JSON.stringify({result:'wrong'}));process.exitCode=1`]})});
    const ctx=await prepare(params);await assert.rejects(execute(ctx),/exit 1/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(runtime,'agent-runs',ctx.liveSession+'.json'))).state,'failed');
});
