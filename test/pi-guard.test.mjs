import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import guard from '../runtime/proxy/pi-guard.mjs';
const dir=mkdtempSync(join(tmpdir(),'pi-guard-')),file=join(dir,'input.json'),old=process.env.VANNEVAR_TOOL_FILE;
process.env.VANNEVAR_TOOL_FILE=file;
try {
    const messages=[{role:'assistant',content:[{type:'text',text:'before'},{type:'toolCall',id:'toolu_old',name:'Bash',arguments:{}}],api:'anthropic-messages',provider:'test',model:'model',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'toolUse',timestamp:1},{role:'toolResult',toolCallId:'toolu_old',toolName:'Bash',content:[{type:'text',text:'ok'}],isError:false,timestamp:2}];
    writeFileSync(file,JSON.stringify({tools:[],messages}));
    const handlers={};
    guard({on:(event,fn)=>{(handlers[event]||=[]).push(fn);},registerTool(){},setActiveTools(){}});
    const current={role:'user',content:[{type:'text',text:'now'}],timestamp:3};
    const result=handlers.context[0]({messages:[current]});
    assert.deepEqual(result.messages,[...messages,current]);
    assert.deepEqual(result.messages.slice(0,2),messages);
} finally {if(old===undefined)delete process.env.VANNEVAR_TOOL_FILE;else process.env.VANNEVAR_TOOL_FILE=old;rmSync(dir,{recursive:true,force:true});}
