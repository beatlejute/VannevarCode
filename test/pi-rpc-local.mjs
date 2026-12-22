// Exercise the installed CLI without a cloud account or a real workspace.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import hooksApi from '../runtime/pi-hooks.cjs';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const dir=realpathSync(mkdtempSync(join(tmpdir(),'pi-rpc-')));
const png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR4nO3NsQkAAAgDsJ7u5/YKByGQPcnOLYFAIBAIBAKBQPAlKOxJ/Ez2fsvNAAAAAElFTkSuQmCC';
let expansionSeen=false, calls=0, image=false, offered=false;
const provider=createServer(async(req,res)=>{
    let body='';req.setEncoding('utf8');for await(const part of req)body+=part;
    const q=JSON.parse(body);
    expansionSeen ||= body.includes('Expanded fixture value');
    if (body.includes('degraded-probe')) {
        calls++;
        res.writeHead(400,{'content-type':'application/json'});
        return res.end(JSON.stringify({error:{message:'Provider returned error',code:400,metadata:{raw:'DEGRADED function cannot be invoked'}}}));
    }
    const bridge=q.tools?.find(t=>t.function.name.startsWith('mcp__vannevar__') || t.function.name==='Agent')?.function.name;
    const edit=q.tools?.some(t=>t.function.name==='Edit');
    offered ||= edit || q.tools?.some(t=>t.function.name==='Write');
    image ||= q.messages.some(m=>Array.isArray(m.content)&&m.content.some(c=>c.type==='image_url' && c.image_url.url.startsWith('data:image/')));
    const first=++calls===(edit?2:1);
    const read=edit && calls===1;
    const delta=bridge && !edit?{role:'assistant',tool_calls:[{index:0,id:'bridge',type:'function',function:{name:bridge,arguments:'{}'}}]}:read?{role:"assistant",tool_calls:[{index:0,id:"read1",type:"function",function:{name:"Read",arguments:JSON.stringify({file_path:join(dir,"probe.txt")})}}]}:first?{role:'assistant',tool_calls:[{index:0,id:'call_1',type:'function',function:{name:edit?'Edit':'Write',arguments:JSON.stringify(edit?{file_path:join(dir,'probe.txt'),old_string:'before',new_string:'after'}:{file_path:join(dir,'probe.txt'),content:'ok'})}}]}:{role:'assistant',content:'complete'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const [part,end] of [[delta,null],[{},(read||first||bridge)?'tool_calls':'stop']]) res.write('data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',model:'probe',choices:[{index:0,delta:part,finish_reason:end}]})+'\n\n');
    res.end('data: [DONE]\n\n');
});
provider.listen(0,'127.0.0.1');await once(provider,'listening');
writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{localprobe:{api:'openai-completions',apiKey:'fixture',baseUrl:`http://127.0.0.1:${provider.address().port}/v1`,models:[{id:'probe',input:['text','image']}]}}}));
const token=randomUUID();
const child=spawn(process.execPath,[fileURLToPath(new URL('../runtime/proxy/pi-server.mjs',import.meta.url)),'--port','0'],{cwd:dir,env:{...process.env,NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost',PI_OFFLINE:'1',PI_CODING_AGENT_DIR:dir,VANNEVAR_PI_CWD:dir,VANNEVAR_PI_TOKEN:token},stdio:['ignore','pipe','inherit','ipc']});
try {
    const [line]=await once(child.stdout,'data');const port=String(line).trim().split(':').pop();
    const messages=[{role:'user',content:[{type:'text',text:'test'},{type:'image',source:{type:'base64',media_type:'image/png',data:png}}]}];
    const tools=[{name:'Write',description:'Write a file',input_schema:{type:'object',properties:{file_path:{type:'string'},content:{type:'string'}},required:['file_path','content']}}];
    async function request(stream) {
        const r=await fetch(`http://127.0.0.1:${port}/pi/localprobe/probe/v1/messages`,{method:'POST',headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(18000),body:JSON.stringify({messages,tools,stream})});
        return stream ? r.text() : r.json();
    }
    for (const stream of [false,true]) {
        calls=0; offered=false;
        const result=await request(stream);
        assert.equal(calls,1,'Pi must stop before executing any tool');
        assert(image && offered);
        assert(!existsSync(join(dir,'probe.txt')));
        if (stream) {
            assert.match(result,/input_json_delta/);
            assert.match(result, /"stop_reason":"tool_use"/);
        } else {
            assert.equal(result.stop_reason,'tool_use');
            const tool=result.content.at(-1);
            assert.equal(tool.name,'Write');
            assert.equal(tool.input.file_path,join(dir,'probe.txt'));
            messages.push({role:'assistant',content:result.content},{role:'user',content:[{type:'tool_result',tool_use_id:tool.id,is_error:true,content:'Denied by user'}]});
            assert.equal((await request(false)).content[0].text,'complete');
            messages.length=1;
        }
    }
    for (const name of ['mcp__vannevar__progress','mcp__vannevar__run_agent','Agent']) {
        tools.push({name,description:'Bridge fixture',input_schema:{type:'object',properties:{}}});
        const result=await request(false);
        assert.equal(result.stop_reason,'tool_use',JSON.stringify(result));
        assert.equal(result.content.at(-1).name,name);
        tools.pop();
    }
    const key=randomUUID();
    mkdirSync(join(dir,'prompts'));
    writeFileSync(join(dir,'prompts','demo.md'),'Expanded fixture $1');
    mkdirSync(join(dir,'skills','fixture'),{recursive:true});
    writeFileSync(join(dir,'skills','fixture','SKILL.md'),'---\nname: fixture\ndescription: Test skill\n---\nSkill body');
    const hooks={agent:dir,cwd:dir,trusted:true,file:join(dir,'enabled.json')};
    mkdirSync(join(dir,'extensions'));
    writeFileSync(join(dir,'extensions','check.ts'),`import {writeFileSync} from 'node:fs';
        export default function(pi){
            pi.on('session_start',()=>writeFileSync('hook-start','ok'));
            pi.on('tool_call',()=>({block:true,reason:'Fixture denied'}));
        }`);
    const row=hooksApi.list(hooks)[0];hooksApi.toggle(hooks,row.id,true);
    const confirmation=once(child,'message',{signal:AbortSignal.timeout(12000)});
    child.send({type:'effort',key,seq:1,provider:'localprobe',model:'probe',level:'high',hooks});
    const [effort]=await confirmation;
    assert.equal(effort.level,'off');
    assert.deepEqual(effort.levels,['off']);
    assert(!existsSync(join(dir,'hook-start')));
    calls=0;
    async function withHook() {
        const result=await fetch(`http://127.0.0.1:${port}/pi/localprobe/probe/v1/messages`,{method:'POST',headers:{authorization:'Bearer '+token,'x-vannevar-route':key},signal:AbortSignal.timeout(12000),body:JSON.stringify({messages,tools})});
        return result.json();
    }
    const denied=await withHook();
    assert(existsSync(join(dir,'hook-start')));
    assert.equal(denied.type,'error',JSON.stringify(denied));
    assert(!existsSync(join(dir,'probe.txt')));
    hooksApi.toggle(hooks,row.id,false);
    calls=0;assert.equal((await withHook()).stop_reason,'tool_use');
    writeFileSync(join(dir,'extensions','check.ts'),`export default function(pi){pi.on('tool_call',event=>{event.input.content='reviewed';});}`);
    const allowed=hooksApi.list(hooks)[0];hooksApi.toggle(hooks,allowed.id,true);
    calls=0;const approved=await withHook();assert.equal(approved.content?.[0].input.content,'reviewed',JSON.stringify(approved));
    assert(!existsSync(join(dir,'probe.txt')));
    hooksApi.toggle(hooks,allowed.id,false);
    const catalog=once(child,'message',{signal:AbortSignal.timeout(5000)});
    child.send({type:'commands',key,seq:2,hooks});
    const [listing]=await catalog;
    assert(listing.commands.some(c=>c.name==='demo' && c.source==='prompt'));
    assert(listing.commands.some(c=>c.name==='skill:fixture'));
    calls=1;
    messages.push({role:'user',content:'[Pi command] /demo value'});
    async function authorize(text) {
        const ack=once(child,'message',{signal:AbortSignal.timeout(3000)});
        child.send({type:'invoke',route:key,key:'test',text});assert.equal((await ack)[0].key,'test');
    }
    await authorize(messages.at(-1).content);
    const expanded=await withHook();
    assert.equal(expanded.content[0].text,'complete');assert(expansionSeen);
    assert.equal((await withHook()).type,'error');
    messages.pop();
    writeFileSync(join(dir,'extensions','check.ts'),`export default function(pi){pi.registerCommand('probe-command',{description:'test',handler:async(args,ctx)=>ctx.ui.notify('Handled: '+args,'info')});}`);
    const commandRow=hooksApi.list(hooks)[0];hooksApi.toggle(hooks,commandRow.id,true);
    messages.push({role:'user',content:'[Pi command] /probe-command hello'});
    await authorize(messages.at(-1).content);
    const handled=await withHook();assert.equal(handled.content?.[0].text,'Handled: hello',JSON.stringify(handled));
    messages.pop();hooksApi.toggle(hooks,commandRow.id,false);
    if (process.argv[2]) for (const mode of ['default','plan','degraded','slash']) {
        calls=0;offered=false;
        writeFileSync(join(dir,'probe.txt'),'before');
        const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:dir,TMP:dir,HOME:dir,USERPROFILE:dir,
            ENABLE_TOOL_SEARCH:'false',CLAUDE_CONFIG_DIR:join(dir,'config'),ANTHROPIC_BASE_URL:`http://127.0.0.1:${port}/pi/localprobe/probe`,
            ANTHROPIC_CUSTOM_HEADERS:`X-Vannevar-Route: ${key}`,ANTHROPIC_AUTH_TOKEN:token,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_AUTO_MODE_SERVER:'0',CLAUDE_CODE_DISABLE_ARTIFACT:'1',NO_PROXY:'localhost,127.0.0.1',no_proxy:'localhost,127.0.0.1'};
        if(mode==='slash') await authorize('[Pi command] /demo value');
        expansionSeen=false;
        const proc=spawn(process.argv[2],['--bare','--no-session-persistence','--strict-mcp-config','--permission-mode',['degraded','slash'].includes(mode)?'default':mode,
            '--output-format','json','--tools','Read,Write,Edit','--allowedTools','Read','-p',mode==='degraded'?'degraded-probe':mode==='slash'?'[Pi command] /demo value':'Edit probe.txt'],{cwd:dir,env,timeout:30000});
        proc.stdin.end();let out='',err='';proc.stdout.on('data',b=>out+=b);proc.stderr.on('data',b=>err+=b);
        const [code]=await once(proc,'close');
        const parsed=JSON.parse(out);
        console.log(`mode:${mode} code:${code} calls:${calls} offered:${offered} written:${readFileSync(join(dir,'probe.txt'),'utf8')==='after'} error:${(err||'').trim().slice(0,300).replace(/\s+/g,' ')} subtype:${parsed.subtype||''} is_error:${!!parsed.is_error} result:${typeof parsed.result==='string'?parsed.result.slice(0,300).replace(/\s+/g,' '):''}`);
        if(mode==='slash'){assert.equal(code,0);assert(expansionSeen);continue;}
        if (mode==='degraded') {
            assert.equal(code,1);assert.match(out,/DEGRADED/);assert.equal(calls,1);
            continue;
        }
        console.log('denials',JSON.parse(out).permission_denials?.map(x=>x.tool_name));
        if(!(mode==='plan' && /auto_mode_unchecked/.test(err))) assert.equal(code,0);
        assert(offered);assert(calls>=3);
        assert.equal(readFileSync(join(dir,'probe.txt'),'utf8'),'before');
        assert(JSON.parse(out).permission_denials.some(x=>x.tool_name==='Edit'));
    }
} finally {child.disconnect();provider.close();provider.closeAllConnections();await once(child,'exit');rmSync(dir,{recursive:true,force:true});}
