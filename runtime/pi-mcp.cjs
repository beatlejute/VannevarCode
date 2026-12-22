'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

function read(file) {
    if (!fs.existsSync(file)) return {};
    const value = JSON.parse(fs.readFileSync(file,'utf8').replace(/^﻿/,''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid Pi configuration');
    return value;
}
function projectAllowed(agent,cwd) {
    if (!cwd) return false;
    const canonical=value=>{try {return fs.realpathSync(value);} catch {return path.resolve(value);}};
    const same=(a,b)=>process.platform==='win32' ? path.relative(a,b)==='' : a===b;
    const trust = read(path.join(agent,'trust.json'));
    const keys=Object.keys(trust).filter(k=>path.isAbsolute(k) && typeof trust[k]==='boolean').map(k=>[k,canonical(k)]);
    for (let dir=canonical(cwd);;dir=path.dirname(dir)) {
        const entry=keys.find(([,key])=>same(dir,key));
        if (entry) return trust[entry[0]];
        if (dir===path.dirname(dir)) break;
    }
    return read(path.join(agent,'settings.json')).defaultProjectTrust==='always';
}
function pairs(lines,sep) {
    return Object.fromEntries((lines||[]).map(line=>{
        const i=line.indexOf(sep);
        if (i<1) throw Error('Invalid MCP setting');
        return [line.slice(0,i).trim(),line.slice(i+1).trim()];
    }));
}
function fromForm(form) {
    if (form?.transport==='stdio' && typeof form.command==='string' && form.command.trim())
        return {command:form.command,args:form.args||[],env:pairs(form.env,'=')};
    if (form?.transport==='http' && /^https?:\/\//i.test(form.url)) return {url:form.url,headers:pairs(form.headers,':')};
    throw Error('Pi supports stdio and streamable HTTP only');
}
function createPiMcp({agent,cwd,home,trusted}) {
    const files={user:path.join(agent,'mcp.json'),project:cwd && path.join(cwd,'.pi','mcp.json')};
    function entries() {
        const list=new Map();
        if (!trusted) return list;
        for (const scope of ['user','project']) {
            if (scope==='project' && (!files.project || !fs.existsSync(files.project) || !projectAllowed(agent,cwd))) continue;
            const servers=read(files[scope]).mcpServers || {};
            for (const [name,value] of Object.entries(servers)) {
                if (!value || typeof value!=='object') continue;
                const override=scope==='project' && !value.command && !value.url && !value.type;
                const config=override ? {...list.get(name)?.config} : value;
                if (override) for (const key of ['enabled','exposure','toolExposure']) if (key in value) config[key]=value[key];
                list.set(name,{scope,config});
            }
        }
        return list;
    }
    function expand(value) {
        if (typeof value!=='string' || value.startsWith('!')) throw Error('Unsupported Pi command expansion');
        return value.replace(/\$\{([\w]+)\}/g,(_,key)=>{
            if (process.env[key]===undefined) throw Error('Missing environment variable');
            return process.env[key];
        });
    }
    function translate(name,c) {
        if (!/^[\w-]+$/.test(name) || c.oauth || c.exposure==='hidden' || Object.values(c.toolExposure||{}).includes('hidden')) return null;
        const map=values=>Object.fromEntries(Object.entries(values||{}).map(([k,v])=>[k,expand(v)]));
        const local=v=>v.startsWith('~/') ? path.join(home,v.slice(2)) : v;
        if (c.command) {
            const command=local(c.command),args=(c.args||[]).map(local),env=map(c.env);
            if (!c.cwd) return {type:'stdio',command,args,env};
            const dir=path.resolve(cwd || home,local(c.cwd));
            const node=require('./pi-cli.cjs').resolveNode();
            if (node===process.execPath && process.versions.electron) env.ELECTRON_RUN_AS_NODE='1';
            return {type:'stdio',command:node,args:[__filename,dir,command,...args],env};
        }
        if (c.url && c.type!=='sse' && !c.auth && !c.bearerTokenEnvVar && /^https?:\/\//i.test(c.url)) return {type:'http',url:c.url,headers:map(c.headers)};
        return null;
    }
    function servers() {
        const result={};
        for (const [name,{config}] of entries()) {
            if (config.enabled===false) continue;
            try {
                const value=translate(name,config);
                if (value) result['pi_'+name]=value;
            } catch {}
        }
        return result;
    }
    function rows(live) {
        if (!trusted) throw Error('Open a trusted workspace to manage Pi MCP servers.');
        const available=servers();
        return Array.from(entries(),([name,{config,scope}])=>{
            const server=live.find(item=>item.name==='pi_'+name);
            const disabled=config.enabled===false || config.exposure==='hidden';
            const error=!available['pi_'+name] ? 'Unsupported Pi configuration. Check transport, credentials and tool exposure.' : 'Start a Pi chat or reconnect to check this server.';
            return {name,scope,config:{type:config.url?'http':'stdio'},status:disabled?'disabled':server?.status||(available['pi_'+name]?'Not connected':'failed'),
                error:disabled || server?.status==='connected' ? undefined : server ? 'Connection failed. Check the server configuration.' : error,
                tools:(server?.tools||[]).map(tool=>({name:tool.name}))};
        });
    }
    function change(action,name,scope,value) {
        if (!trusted || !['user','project'].includes(scope) || !files[scope]) throw Error('Choose a trusted project or user scope.');
        if (scope==='project' && !projectAllowed(agent,cwd)) throw Error('Trust the project in Pi first using /trust.');
        if (!/^[\w-]+$/.test(name) || Object.hasOwn(Object.prototype,name)) throw Error('Invalid server name');
        const file=files[scope];
        for (const f of [path.dirname(file),file]) if (fs.lstatSync(f,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('Cannot edit linked Pi configuration');
        const data=read(file);
        const servers=data.mcpServers ??= {};
        if (typeof servers!=='object' || Array.isArray(servers)) throw Error('Invalid Pi MCP configuration');
        if (action==='add') {
            if (Object.hasOwn(servers,name)) throw Error('Server already exists');
            servers[name]=fromForm(value);
        } else if (!Object.hasOwn(servers,name)) throw Error('Server not found');
        else if (action==='remove') delete servers[name];
        else if (action==='toggle' && typeof value==='boolean') servers[name].enabled=value;
        else throw Error('Unknown action');
        fs.mkdirSync(path.dirname(file),{recursive:true});
        const tmp=file+'.'+randomUUID()+'.tmp';
        try {
            fs.writeFileSync(tmp,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});
            fs.renameSync(tmp,file);
        } finally {if(fs.existsSync(tmp)) fs.unlinkSync(tmp);}
    }
    return {servers,rows,change};
}
module.exports={createPiMcp,projectAllowed};

// Claude's stdio transport has no per-server working directory.
if (require.main === module) {
    const [cwd,command,...args]=process.argv.slice(2);
    const child=require('node:child_process').spawn(command,args,{cwd,stdio:'inherit',windowsHide:true});
    child.once('error',()=>{process.exitCode=1;});
    child.once('exit',code=>{process.exitCode=code ?? 1;});
    for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>child.kill());
}
