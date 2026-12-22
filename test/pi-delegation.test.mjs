import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'delegate '));
try {
    const fixture=path.join(root,'pi.cjs');
    fs.writeFileSync(fixture,`if(process.argv.includes('--list-models')) {console.log('demo exact/id\\nother second');process.exit(0)}
const send=value=>console.log(JSON.stringify(value));
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {type}=JSON.parse(line);
 if(type==='get_state') send({type:'extension_ui_request',method:'notify',message:'pi-guard-ready'});
 if(type==='prompt') {send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'ok'}});send({type:'agent_settled'});return;}
 const get=key=>process.argv[process.argv.indexOf(key)+1];
 send({type:'response',success:true,command:type,data:type==='get_state'?{model:{id:get('--model'),provider:get('--provider')},thinkingLevel:'low'}:{levels:['low']}});
});`);
    Object.assign(process.env,{VANNEVAR_PI_BIN:fixture,VANNEVAR_RUNTIME_DIR:root,VANNEVAR_PROFILES_DIR:root,VANNEVAR_AGENT_PI_ROOT:root,HOME:root,USERPROFILE:root,PI_CODING_AGENT_DIR:root});
    fs.writeFileSync(path.join(root,'cloud.json'),'{}');
    const {prepare,execute,callTool,TOOLS}=await import('../runtime/mcp/agent-server.mjs');
    assert(TOOLS.find(t=>t.name==='run_agent').inputSchema.properties.cli);
    assert.match(await callTool('list_profiles',{}),/pi:demo.*exact\/id/);
    const task={cli:'pi',provider:'demo',model:'exact/id',prompt:'hello',cwd:root};
    await assert.rejects(prepare({...task,model:'wrong'}),/model/i);
    await assert.rejects(prepare({...task,cli:'claude',profile:'pi:demo'}),/conflict/i);
    await assert.rejects(prepare({...task,cli:'bad'}),/CLI/);
    const a=await prepare(task);assert.equal(a.profile,'pi:demo');assert.equal(a.cli,'pi');
    process.env.VANNEVAR_AGENT_DEPTH='1';
    const b=await prepare({...task,provider:'other',model:'second'});
    const c=await prepare({cli:'claude',provider:'cloud',model:'sonnet',prompt:'ok'});
    assert.equal(c.profile,'cloud');assert.equal(c.cli,'claude');assert.equal(c.env.ANTHROPIC_BASE_URL,undefined);
    const {startPiDelegate}=await import('../runtime/mcp/pi-delegate.mjs');
    const run=await prepare(task);
    run.bin=process.execPath;
    run.args=['-e',`const env=process.env;
        fetch(env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',headers:{authorization:'Bearer '+env.ANTHROPIC_AUTH_TOKEN,'x-vannevar-route':env.ANTHROPIC_CUSTOM_HEADERS.split(': ')[1]},body:JSON.stringify({model:'exact/id',messages:[{role:'user',content:'hello'}]})})
            .then(r=>r.json()).then(r=>console.log(JSON.stringify({session_id:env.VANNEVAR_PARENT_RUN,result:r.content[0].text,num_turns:1,modelUsage:{[r.model]:{inputTokens:1}}})));`];
    assert.match(await execute(run),/^ok/);
    const manifest=JSON.parse(fs.readFileSync(path.join(root,'agent-runs',run.liveSession+'.json')));
    assert.equal(manifest.cli,'pi');assert.equal(manifest.servedModel,'exact/id');assert.equal(manifest.state,'done');
    const resumed=await prepare({session:run.liveSession,prompt:'continue'});assert.equal(resumed.profile,'pi:demo');assert.equal(resumed.model,'exact/id');
    await assert.rejects(prepare({...task,session:run.liveSession,provider:'other'}),/belongs/);
    const handles=[];
    try {
        for (const ctx of [a,b]) handles.push(await startPiDelegate(ctx));
        assert.notEqual(a.env.ANTHROPIC_BASE_URL,b.env.ANTHROPIC_BASE_URL);
        assert.notEqual(a.env.ANTHROPIC_AUTH_TOKEN,b.env.ANTHROPIC_AUTH_TOKEN);
        const send=(ctx,endpoint=ctx.env.ANTHROPIC_BASE_URL)=>fetch(endpoint+'/v1/messages',{method:'POST',headers:{authorization:'Bearer '+ctx.env.ANTHROPIC_AUTH_TOKEN,'x-vannevar-route':ctx.env.ANTHROPIC_CUSTOM_HEADERS.split(': ')[1]},body:JSON.stringify({model:ctx.model,messages:[{role:'user',content:'hello'}]})});
        assert.equal((await send(a,b.env.ANTHROPIC_BASE_URL)).status,401);
        assert.equal((await send(a,a.env.ANTHROPIC_BASE_URL.replace('demo','other'))).status,403);
        for(const ctx of [a,b]) assert.equal((await (await send(ctx)).json()).model,ctx.model);
        handles[0]();await handles[0].closed;
        await assert.rejects(send(a));assert.equal((await send(b)).status,200);
    } finally {for(const close of handles)close();await Promise.all(handles.map(h=>h.closed));}
} finally {fs.rmSync(root,{recursive:true,force:true});}
