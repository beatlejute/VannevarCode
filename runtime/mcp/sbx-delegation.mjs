import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

const backend = () => createRequire(import.meta.url)('../sbx.cjs');
const guestTools = new Set(['progress','list_environments','list_profiles','run_agent','check_agent','stop_agent']);
const guestArgs = new Set(['environment','prompt','description','background','cli','provider','model','effort','mode','timeout_ms']);
const guestHelp = 'Sandbox runs use guest-local credentials and the verified project mount. Omit profile, cwd, files, session and agent. Claude uses its guest configuration. Pi accepts provider with model; Pi exec/write are unsupported. Guest runs have no semantic progress, nested MCP or resume. Stop closes the sbx transport; the guest CLI remains deadline-bounded.';
const inventoryTool = {name:'list_environments',description:'List sandbox names verified for the configured project. Unavailable entries cannot be selected.',inputSchema:{type:'object',properties:{},additionalProperties:false}};

export function assertGuestTool(name) {
    if (!guestTools.has(name)) throw Error('Tool unavailable to a sandbox parent.');
}
export function toolsForSandbox(tools, guest) {
    return [...tools, inventoryTool].filter(t=>!guest || guestTools.has(t.name)).map(t=> {
        if (guest && t.name==='list_profiles') return {...t,description:'Describe guest-local CLI selection. Host profiles are not available.'};
        if (t.name!=='run_agent') return t;
        const props=Object.fromEntries(Object.entries(t.inputSchema.properties).filter(([k])=>!guest || guestArgs.has(k)));
        return {...t,description:(guest ? '' : t.description+' ')+guestHelp,inputSchema:{...t.inputSchema,properties:{...props,
            environment:{type:'string',description:'Exact sandbox name from list_environments, or host. Defaults to the parent environment. Guest parents cannot select host.'}}}};
    });
}
export function guestProfileHelp(args) {
    if (Object.keys(args).length) throw Error('Host profile probing is unavailable to a guest.');
    return guestHelp;
}
function trustedRoot() {
    const root=process.env.VANNEVAR_SBX_ROOT;
    if (process.env.VANNEVAR_SBX_ENABLED!=='1') throw Error('Sandbox delegation is disabled.');
    if (!root || !(process.platform==='win32' ? /^[a-z]:[\\/]/i.test(root) : path.isAbsolute(root))) throw Error('A trusted local sandbox root is required.');
    try {
        const real=fs.realpathSync.native(root);
        if (fs.statSync(real).isDirectory()) return real;
    } catch {}
    throw Error('Sandbox workspace root is unavailable.');
}
export async function listEnvironments(args) {
    const root=trustedRoot();
    if (Object.keys(args).length) throw Error('list_environments accepts no arguments.');
    const rows=await backend().listEnvironments(root);
    const guest=process.env.VANNEVAR_SBX_PARENT!==undefined;
    const entries=rows.filter(r=>r.name!=='host' && (!guest || r.enabled)).map(r=>`${r.name}${r.enabled?'':' (unavailable)'}`);
    return [...(guest?[]:['host']),...entries].join('\n') || 'No eligible sandboxes.';
}

// Only the transport runs on the host. Do not pass its ambient provider, proxy, broker,
// loader or CLI configuration, and never resolve a helper executable in the project.
function transportEnv(bin) {
    const keys=process.platform==='win32'?['SystemRoot','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP']:['HOME','TMPDIR','XDG_RUNTIME_DIR','XDG_CONFIG_HOME'];
    const env=Object.fromEntries(keys.filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
    env.PATH=[path.dirname(bin),...(process.platform==='win32'?(env.SystemRoot?[path.join(env.SystemRoot,'System32')]:[]):['/usr/bin','/bin'])].join(path.delimiter);
    return env;
}
function identifier(value,field) {
    if (typeof value!=='string' || !/^[a-z\d][a-z\d._/+\-[\]]{0,255}$/i.test(value)) throw Error(`Invalid guest ${field}.`);
    return value;
}
export async function prepareSandbox(params,{depth,prompt,modes,aliases,readTools,defaultModel,defaultTimeout,maxTimeout,maxDescription}) {
    const root=trustedRoot();
    const parent=process.env.VANNEVAR_SBX_PARENT;
    if (parent!==undefined && (!parent || parent==='host')) throw Error('Invalid sandbox parent.');
    const name=params.environment===undefined?parent:params.environment;
    if (name==='host') throw Error('A sandbox parent has no permission to delegate to the host.');
    if (typeof name!=='string' || !name) throw Error('Invalid sandbox environment.');
    for (const k of Object.keys(params)) if (!guestArgs.has(k)) throw Error(`Unsupported sandbox argument: ${k}. ${guestHelp}`);
    const cli=params.cli===undefined?'claude':params.cli;
    if (!['claude','pi'].includes(cli)) throw Error('Invalid sandbox CLI.');
    const requested=params.mode===undefined?'read':params.mode;
    const mode=Object.hasOwn(aliases,requested)?aliases[requested]:requested;
    if (typeof mode!=='string' || !Object.hasOwn(modes,mode) || (cli==='pi' && ['exec','write'].includes(mode))) throw Error('Unsupported sandbox mode for this CLI.');
    if (params.provider!==undefined && (cli!=='pi' || params.model===undefined)) throw Error('A guest provider requires Pi and a model.');
    const provider=params.provider===undefined?null:identifier(params.provider,'provider');
    const model=params.model===undefined?(cli==='claude'?defaultModel:null):identifier(params.model,'model');
    const effort=params.effort;
    if (effort!==undefined && !['low','medium','high','xhigh','max'].includes(effort)) throw Error('Invalid sandbox effort.');
    const timeout=params.timeout_ms===undefined?defaultTimeout:params.timeout_ms;
    if (!Number.isSafeInteger(timeout) || timeout<=0 || timeout>maxTimeout) throw Error(`Invalid sandbox timeout (1..${maxTimeout} ms).`);
    const sbx=backend();
    const checked=await sbx.probeEnvironment(name,root);
    if (checked.name!==name || !checked.path || checked[cli+'Available']!==true) throw Error(`${cli} is unavailable in the selected sandbox.`);
    // The client process can disappear before sbx reports a remote exit. Bound runtime inside
    // the guest too. Missing GNU timeout fails before a prompt can reach either CLI.
    const argv=['/usr/bin/timeout','--signal=KILL',`${timeout/1000}s`,cli];
    if (cli==='claude') {
        argv.push('-p','--output-format','json','--no-session-persistence','--safe-mode','--strict-mcp-config','--permission-prompts','none','--model',model,...modes[mode]);
        if (mode!=='full') argv.push('--restricted','--tools',[...readTools,...(mode!=='read'?['Bash']:[]),...(mode==='write'?['Edit','Write','NotebookEdit']:[])].join(','));
        if (effort) argv.push('--effort',effort);
    } else {
        argv.push('-p','--no-session','--no-mcp','--no-extensions','--no-approve');
        if (mode==='read') argv.push('--tools','read,grep,find,ls');
        if (provider) argv.push('--provider',provider);
        if (model) argv.push('--model',model);
        if (effort) argv.push('--thinking',effort);
    }
    const {file,args}=sbx.sandboxCommand(name,checked.path,argv,root);
    const rel=path.relative(root,fs.realpathSync.native(file));
    if (!path.isAbsolute(file) || !(path.isAbsolute(rel) || rel==='..' || rel.startsWith('..'+path.sep))) throw Error('Untrusted sandbox transport.');
    return {environment:name,guest:true,cli,profile:provider || `guest-${cli}`,model:model || 'guest default',mode,depth,timeout,
        cwd:checked.path,spawnCwd:path.dirname(file),bin:file,args,env:transportEnv(file),prompt,promptPreview:prompt,
        description:typeof params.description==='string'?params.description.trim().slice(0,maxDescription):'',
        attachments:[],session:'',scopeId:null,attemptId:randomUUID(),liveSession:randomUUID()};
}
