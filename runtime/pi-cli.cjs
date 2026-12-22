'use strict';
// Resolve the installed Pi CLI entry and node runtime for the base Claude Code UI integration.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');

function searchDirs(env=process.env,platform=process.platform) {
    const win=platform==='win32';
    const home=(win?env.USERPROFILE:env.HOME)||os.homedir();
    const dirs=(env.PATH||env.Path||'').split(win?';':':').map(d=>d.replace(/^"(.*)"$/,'$1'));
    const add=(base,...parts)=>{if(base) dirs.push(path.join(base,...parts));};
    add(env.NVM_BIN);add(env.PNPM_HOME);add(env.VOLTA_HOME,'bin');
    const prefix=env.npm_config_prefix||env.NPM_CONFIG_PREFIX;
    add(prefix,win?'':'bin');add(home,'.volta','bin');
    if (win) {
        add(env.NVM_SYMLINK);add(env.APPDATA||path.join(home,'AppData','Roaming'),'npm');
        add(env.LOCALAPPDATA||path.join(home,'AppData','Local'),'pnpm');
        add(env.ProgramFiles||'C:/Program Files','nodejs');add('C:/nvm4w/nodejs');
    } else {
        add(home,'.local','bin');add(home,'.npm-global','bin');add(home,'.local','share','pnpm');
        if (platform==='darwin') {add(home,'Library','pnpm');add('/opt/homebrew/bin');}
        add('/usr/local/bin');add('/usr/bin');
        const versions=path.join(env.NVM_DIR||path.join(home,'.nvm'),'versions','node');
        try {
            const names=fs.readdirSync(versions).filter(n=>/^v\d+\.\d+\.\d+$/.test(n));
            for (const v of names.sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))) add(versions,v,'bin');
        } catch { /* nvm is optional. */ }
    }
    return [...new Set(dirs.filter(d=>path.isAbsolute(d)))];
}
function fileExists(file,executable=false) {
    try {
        if (!path.isAbsolute(file) || !fs.statSync(file).isFile()) return false;
        if (executable) fs.accessSync(file,fs.constants.X_OK);
        return true;
    } catch {return false;}
}
function resolveNode(env=process.env,platform=process.platform,near) {
    if (env.VANNEVAR_NODE_BIN) {
        if (!fileExists(env.VANNEVAR_NODE_BIN,true)) throw Error('Configured Node executable not found.');
        return env.VANNEVAR_NODE_BIN;
    }
    for (const dir of [near,...searchDirs(env,platform)]) {
        if (!dir) continue;
        const file=path.join(dir,platform==='win32'?'node.exe':'node');
        if (fileExists(file,true)) return file;
    }
    return process.execPath;
}
function entry(file,platform) {
    if (!fileExists(file)) return;
    if (platform==='win32' && /\.(cmd|bat)$/i.test(file)) {
        // Resolve npm and pnpm shims without evaluating batch code or interpolating arguments.
        if (fs.statSync(file).size>65536) return;
        const text=fs.readFileSync(file,'utf8');
        const match=/%(?:~dp0|dp0%)[\\/]?([^"%\r\n]*?\.[cm]?js)"/i.exec(text);
        if (!match) return;
        const target=path.resolve(path.dirname(file),match[1].replace(/\\/g,'/'));
        return fileExists(target)?target:undefined;
    }
    if (/\.[cm]?js$/i.test(file)) return file;
    if (!fileExists(file,true)) return;
    if (platform==='win32') return /\.exe$/i.test(file)?file:undefined;
    const real=fs.realpathSync(file);
    return /\.[cm]?js$/i.test(real)?real:file;
}
function locate(env,platform) {
    if (env.VANNEVAR_PI_BIN) {
        const file=entry(env.VANNEVAR_PI_BIN,platform);
        if (!file) throw Error('Configured Pi CLI not found or unsupported.');
        return {file,dir:path.dirname(env.VANNEVAR_PI_BIN)};
    }
    const names=platform==='win32'?['pi.exe','pi.cmd','pi.bat']:['pi'];
    for (const dir of searchDirs(env,platform)) for (const name of names) {
        const file=entry(path.join(dir,name),platform);
        if (file) return {file,dir};
    }
    throw Error('Pi CLI not found. Install Pi or select Claude Code.');
}
function resolvePiCli() {return locate(process.env,process.platform).file;}
function piCommand(args,env=process.env,platform=process.platform) {
    const {file,dir}=locate(env,platform);
    const js=/\.[cm]?js$/i.test(file);
    const node=resolveNode(env,platform,dir);
    const childEnv={...env,PI_SKIP_VERSION_CHECK:'1'};
    const key=platform==='win32' && !env.PATH && env.Path?'Path':'PATH';
    childEnv[key]=[path.dirname(node),dir,env[key]].filter(Boolean).join(platform==='win32'?';':':');
    if (js && node===process.execPath && process.versions.electron) childEnv.ELECTRON_RUN_AS_NODE='1';
    return {file:js?node:file,args:js?[file,...args]:args,env:childEnv};
}

function parseModels(text) {
    const byProvider = new Map();
    const vision = new Map();
    for (const raw of String(text || '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || /^provider\s+model/i.test(line)) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 2) continue;
        const provider = parts[0];
        const model = parts[1];
        if (!byProvider.has(provider)) byProvider.set(provider, []);
        const list = byProvider.get(provider);
        if (!list.includes(model)) list.push(model);
        if (parts[5] === 'yes') {
            if (!vision.has(provider)) vision.set(provider, []);
            vision.get(provider).push(model);
        }
    }
    return [...byProvider.entries()].map(([provider, models]) => ({provider, models, vision:vision.get(provider) || []}));
}

function listPiModels() {
    try {
        const cmd=piCommand(['--list-models']);
        const result = spawnSync(cmd.file,cmd.args, {
            encoding: 'utf8',
            timeout: 20000,
            windowsHide: true,
            env: {...cmd.env, PI_OFFLINE: '1'},
        });
        if (result.status !== 0) return [];
        return parseModels(result.stdout);
    } catch {
        return [];
    }
}

module.exports = {piCommand,searchDirs,resolveNode, resolvePiCli, listPiModels, parseModels};
