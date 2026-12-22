import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {homedir} from 'node:os';
import path from 'node:path';
import cli from '../pi-cli.cjs';

// Each independent delegate owns a loopback listener and a separate Pi RPC route.
// Claude Code remains responsible for tool permissions, progress and session storage.
export async function startPiDelegate(ctx,signal) {
    signal?.throwIfAborted();
    const token=randomUUID(),key=randomUUID(),provider=ctx.profile.slice(3),model=ctx.model;
    const home=homedir(),cwd=ctx.env.VANNEVAR_AGENT_PI_ROOT;
    const agent=process.env.PI_CODING_AGENT_DIR || path.join(home,'.pi','agent');
    const hooks={home,agent,cwd,trusted:true,file:path.join(home,'.claude','vannevar','pi-hooks.json')};
    const env={...process.env,ELECTRON_RUN_AS_NODE:'1',VANNEVAR_PI_TOKEN:token,VANNEVAR_PI_CWD:ctx.cwd,VANNEVAR_PI_DELEGATE:key};
    for (const name of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|VANNEVAR_PROGRESS_|VANNEVAR_PI_(AUTH|ENDPOINT|ROUTE|PROFILE|MODEL)$)/.test(name)) delete env[name];
    const script=fileURLToPath(new URL('../proxy/pi-server.mjs',import.meta.url));
    const child=spawn(cli.resolveNode(),[script,'--port','0'],{cwd:ctx.cwd,env,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
    const close=()=>{if(child.connected)child.disconnect();};
    close.closed=new Promise(resolve=>{child.once('exit',resolve);child.once('error',resolve);});
    let timer;
    try {
        const port=await new Promise((resolve,reject)=>{
            let port;
            const fail=()=>reject(Error('Pi delegate did not confirm its provider, model and effort.'));
            timer=setTimeout(fail,20000);
            child.once('error',fail);child.once('close',fail);
            signal?.addEventListener('abort',close,{once:true});
            child.on('message',msg=>{
                if (msg.type==='listening') {
                    port=msg.port;
                    child.send({type:'effort',key,seq:1,provider,model,hooks,level:ctx.effort || 'low'},err=>{if(err)fail();});
                } else if (msg.type==='effort' && msg.key===key) {
                    if (!port || msg.error || !msg.level || (ctx.effort && msg.level!==ctx.effort)) return fail();
                    resolve(port);
                }
            });
        });
        signal?.throwIfAborted();
        Object.assign(ctx.env,{ANTHROPIC_BASE_URL:`http://127.0.0.1:${port}/pi/${encodeURIComponent(provider)}/${encodeURIComponent(model)}`,
            ANTHROPIC_AUTH_TOKEN:token,ANTHROPIC_CUSTOM_HEADERS:`X-Vannevar-Route: ${key}`,ENABLE_TOOL_SEARCH:'false',
            NO_PROXY:'localhost,127.0.0.1',no_proxy:'localhost,127.0.0.1'});
        return close;
    } catch (error) {close();throw error;}
    finally {clearTimeout(timer);signal?.removeEventListener('abort',close);}
}
