import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
const dir = mkdtempSync(join(tmpdir(), 'pi-test-'));
const fixture = join(dir,'fake.cjs');
writeFileSync(fixture, `
const input=JSON.parse(require('node:fs').readFileSync(process.env.VANNEVAR_TOOL_FILE,'utf8'));
const tools=Array.isArray(input)?input:input.tools;
const send = value => console.log(JSON.stringify(value));
const text = delta => send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta}});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const cmd = JSON.parse(line);
    if(cmd.type==='get_commands') return send({type:'response',command:cmd.type,success:true,data:{commands:[{name:'demo',source:'prompt'}]}});
    if(cmd.type==='get_available_thinking_levels') return send({type:'response',command:cmd.type,success:true,data:{levels:['low','high','max']}});
    if (cmd.type==='get_state') {
        send({type:'extension_ui_request',method:'notify',message:'pi-guard-ready'});
        send({type:'response',command:'get_state',success:true,data:{thinkingLevel:process.argv.includes('xhigh')?'max':process.argv[process.argv.indexOf('--thinking')+1],model:{provider:process.argv[process.argv.indexOf('--provider')+1],id:'model',input:['text','image']}}});
    } else if (cmd.type==='prompt') {
        if(cmd.message==='/demo hello') {text('expanded');return send({type:'agent_settled'});}
        if(cmd.message.includes('context-test')) {text(process.argv.includes('--append-system-prompt')?require('node:fs').readFileSync(process.argv[process.argv.indexOf('--append-system-prompt')+1],'utf8'):'none');return send({type:'agent_settled'});}
        if(cmd.message.includes('level-test')) {text(process.argv[process.argv.indexOf('--thinking')+1]);return send({type:'agent_settled'});}
        if (cmd.message.includes('provider-case-')) {
            const code=Number(cmd.message.split('provider-case-')[1].slice(0,3));
            const errorMessage=JSON.stringify({error:{code,message:'Arbitrary refusal '+code,token:'private-marker'}});
            if (cmd.message.includes('partial')) text('started');
            send({type:'message_end',message:{role:'assistant',content:[],stopReason:'error',errorMessage}});
            return send({type:'agent_settled'});
        }
        if (cmd.message.includes('degraded-test')) {
            send({type:'message_end',message:{role:'assistant',content:[],stopReason:'error',errorMessage:'400: {"message":"Provider returned error","metadata":{"raw":"DEGRADED function cannot be invoked"}}'}});
            return send({type:'agent_settled'});
        }
        if (cmd.message.includes('prompt-shape')) {
            const msgs=input.messages||[];
            if (!Array.isArray(msgs)||msgs.length<2) process.exit(5);
            const assistant=msgs.find(m=>m.role==='assistant');
            if (!assistant || !assistant.content.some(b=>b.type==='toolCall'&&b.id==='toolu_old'&&b.name==='Bash')) process.exit(6);
            const txt=assistant.content.find(b=>b.type==='text')?.text||'';
            if (txt.includes('[tool call_58a')||txt.includes('<past_tool_call')||!txt.includes('‹tool call_58a')||!txt.includes('‹past_tool_call')) process.exit(7);
            const result=msgs.find(m=>m.role==='toolResult'&&m.toolCallId==='toolu_old');
            if (!result||result.toolName!=='Bash'||result.isError!==false||!result.content.some(b=>b.type==='text'&&b.text==='output [tool result marker]')) process.exit(8);
            if (!cmd.message.includes('current [tool literal]')||!cmd.message.includes('Never write tool-call markup')) process.exit(9);
            if (msgs.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('current [tool literal]'))) process.exit(10);
            text('shape-ok');return send({type:'agent_settled'});
        }
        if (cmd.message.includes('bridge-probe')) {
            if (tools.length!==1) process.exit(4);
            send({type:'message_end',message:{role:'assistant',content:[{type:'toolCall',name:tools[0].name,arguments:{probe:true}}]}});
            return send({type:'agent_settled'});
        }
        if (!cmd.images?.length) return text(String(process.pid));
        const allMessages=JSON.stringify(input.messages||[]);
        if (!allMessages.includes('A'.repeat(65000)) || !cmd.message.includes('B'.repeat(32000)) ||
            cmd.images.length!==1 || cmd.images[0].mimeType!=='image/png' || cmd.images[0].data!=='YWJj' ||
            !allMessages.includes('"data":"YWJj"')) process.exit(2);
        send({type:'message_end',message:{role:'assistant',usage:{input:1234,output:56,cacheRead:78,cacheWrite:90},content:[{type:'toolCall',name:'Read',arguments:{file_path:'example'}}]}});
        send({type:'agent_settled'});
    }
});
setTimeout(()=>process.exit(3), 5000);
`);
const token = randomUUID();
const child = spawn(process.execPath, [fileURLToPath(new URL('../runtime/proxy/pi-server.mjs',import.meta.url)), '--port','0'], {
    env:{...process.env, USERPROFILE:dir, HOME:dir, VANNEVAR_PI_BIN:fixture, VANNEVAR_PI_TOKEN:token}, stdio:['ignore','pipe','inherit','ipc']});
try {
    const [line] = await once(child.stdout,'data',{signal:AbortSignal.timeout(5000)});
    const url = 'http://127.0.0.1:' + String(line).trim().split(':').pop() + '/pi/test/model/v1/messages';
    const body = JSON.stringify({stream:true,messages:[{role:'user',content:'test'}]});
    const request = {method:'POST',body};
    assert.equal((await fetch(url,request)).status,401);
    const shaped=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({stream:false,messages:[
        {role:'assistant',content:[{type:'text',text:'Earlier [tool call_58a86060fbc14fdf86269c0c8f8e29c58 Grep {}] and <past_tool_call name="Bash">old</past_tool_call>'},{type:'tool_use',id:'toolu_old',name:'Bash',input:{command:'ls'}}]},
        {role:'user',content:[{type:'tool_result',tool_use_id:'toolu_old',content:'output [tool result marker]'}]},
        {role:'user',content:'prompt-shape current [tool literal]'}
    ]})});
    assert.equal(shaped.status,200);assert.equal((await shaped.json()).content[0].text,'shape-ok');
    for (const name of ['mcp__vannevar__progress','mcp__vannevar__run_agent','mcp__vannevar__check_agent','mcp__vannevar__stop_agent','Agent']) {
        const res=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({
            messages:[{role:'user',content:'bridge-probe'}],tools:[{name,input_schema:{type:'object'}}]})});
        const response=await res.json();assert.equal(response.stop_reason,'tool_use');
        assert.equal(response.content.at(-1).name,name);assert.deepEqual(response.content.at(-1).input,{probe:true});
    }
    for (const stream of [true,false]) {
        const failure=await fetch(url.replace('/test/',stream?'/streamfail/':'/jsonfail/'),{method:'POST',headers:{authorization:'Bearer '+token},
            body:JSON.stringify({stream,messages:[{role:'user',content:'degraded-test'}]})});
        assert.equal(failure.status,400);
        assert.equal(failure.headers.get('x-should-retry'),'false');
        const {error}=await failure.json();
        assert.equal(error.type,'invalid_request_error');
        assert.match(error.message,stream ? /streamfail.*model.*DEGRADED/ : /jsonfail.*model.*DEGRADED/);
    }
    const fail = (content,stream=false)=>fetch(url,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({stream,messages:[{role:'user',content}]})});
    for (const code of [401,403,404,413,422,429,500,503]) {
        const r=await fail('provider-case-'+code);
        assert.equal(r.status,code);
        assert.equal(r.headers.get('x-should-retry'),code<429?'false':null);
        const data=await r.text();assert.match(data,new RegExp('Arbitrary refusal '+code));assert(!data.includes('private-marker'));
    }
    const partial=await (await fail('provider-case-403 partial',true)).text();
    assert.match(partial,/event: error/);assert.match(partial,/permission_error/);assert(!partial.includes('message_stop'));
    const reply=once(child,'message',{signal:AbortSignal.timeout(3000)});
    child.send({type:'effort',key:'tab1',hooks:{trusted:true,file:join(dir,'absent.json'),agent:dir,cwd:dir},provider:'test',model:'model',level:'xhigh',seq:1});
    const [confirmed]=await reply;
    assert.equal(confirmed.level,'max');assert.deepEqual(confirmed.levels,['low','high','max']);
    const missing=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,'x-vannevar-route':'tab2'},body:JSON.stringify({messages:[{role:'user',content:'level-test'}]})});
    assert.equal(missing.status,400);
    const stale=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,'x-vannevar-route':'expired'},body:JSON.stringify({thinking:{type:'disabled'},messages:[{role:'user',content:'level-test'}]})});
    assert.equal(stale.status,400);
    const second=once(child,'message',{signal:AbortSignal.timeout(3000)});
    child.send({type:'effort',key:'tab2',provider:'test',model:'model',level:'low',seq:1});
    assert.equal((await second)[0].level,'low');
    for (const key of ['tab1','tab2']) {
        const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,'x-vannevar-route':key},body:JSON.stringify({messages:[{role:'user',content:'level-test'}],output_config:{effort:'low'}})});
        assert.equal((await response.json()).content[0].text,key==='tab1'?'max':'low');
    }
    for (const [key,expected] of [['tab1','first'],['tab2','none'],['tab1','updated']]) {
        writeFileSync(join(dir,'AGENTS.md'),expected==='none'?'private':expected);
        const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,'x-vannevar-route':key},body:JSON.stringify({messages:[{role:'user',content:'context-test'}]})});
        assert.equal((await response.json()).content[0].text,expected);
    }
    const command='[Pi command] /demo hello';
    const invoke=()=>fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,'x-vannevar-route':'tab1'},body:JSON.stringify({messages:[{role:'user',content:command},{role:'system',content:[]}]})});
    assert.equal((await invoke()).status,400);
    const ack=once(child,'message',{signal:AbortSignal.timeout(3000)});
    child.send({type:'invoke',route:'tab1',key:'once',text:command});
    assert.equal((await ack)[0].key,'once');
    assert.equal((await (await invoke()).json()).content[0].text,'expanded');
    assert.equal((await invoke()).status,400);
    const image = {type:'image',source:{type:'base64',media_type:'image/png',data:'YWJj'}};
    const post = messages => fetch(url,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({messages,tools:[{name:"Read",input_schema:{type:"object"}}]})});
    assert.equal((await post([{role:'user',content:[{type:'image',source:{type:'url'}}]}])).status,400);
    {
        const result = await post([{role:'user',content:[image,{type:'text',text:'A'.repeat(65000)}]},
            {role:'assistant',content:'reply'}, {role:'user',content:[{type:'text',text:'B'.repeat(32000)},image]}]);
        const data = await result.json();
        assert.deepEqual(data.usage,{input_tokens:1234,output_tokens:56,cache_read_input_tokens:78,cache_creation_input_tokens:90});
        assert.equal(data.stop_reason,'tool_use');
        assert.equal(data.content[0].name,'Read');
    }
    const mismatch = await fetch(url.replace('/model/', '/different/'),{...request,body:JSON.stringify({messages:[{role:'user',content:'test'}]}),headers:{authorization:'Bearer '+token}});
    assert.match((await mismatch.json()).error.message,/mismatch/);
    const response = await fetch(url,{...request,headers:{authorization:'Bearer '+token}});
    const reader = response.body.getReader();
    let text = '';
    while (!text.includes('text_delta')) {
        const {value,done} = await reader.read();
        assert.ok(!done);
        text += Buffer.from(value).toString();
    }
    const pid = Number(text.match(/"text":"([0-9]+)"/)[1]);
    await reader.cancel();
    const alive = () => {try {process.kill(pid,0);return true;} catch {return false;}};
    for(let i=0;i<40 && alive();i++) await delay(25);
    assert.equal(alive(),false,'Stop must terminate the running Pi child');
} finally {
    child.kill();
    rmSync(dir,{recursive:true,force:true});
}
