'use strict';
// Resolve the installed Pi CLI entry and node runtime for the base Claude Code UI integration.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');

function resolveNode() {
    if (process.env.VANNEVAR_NODE_BIN && fs.existsSync(process.env.VANNEVAR_NODE_BIN)) return process.env.VANNEVAR_NODE_BIN;
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const names = process.platform === 'win32' ? ['node.exe', 'node'] : ['node'];
    const candidates = [];
    for (const dir of dirs) for (const name of names) candidates.push(path.join(dir, name));
    candidates.push('C:/nvm4w/nodejs/node.exe', 'C:/Program Files/nodejs/node.exe', '/usr/local/bin/node', '/usr/bin/node');
    for (const c of candidates) if (fs.existsSync(c)) return c;
    return process.execPath;
}

function resolvePiCli() {
    if (process.env.VANNEVAR_PI_BIN) {
        const file=process.env.VANNEVAR_PI_BIN;
        if (!path.isAbsolute(file) || !fs.statSync(file,{throwIfNoEntry:false})?.isFile()) throw Error('Configured Pi CLI not found.');
        return file;
    }
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const shimNames = process.platform === 'win32' ? ['pi.cmd', 'pi.bat', 'pi.exe'] : ['pi'];
    for (const dir of dirs) {
        for (const shim of shimNames) {
            const p = path.join(dir, shim);
            if (!path.isAbsolute(dir) || !fs.statSync(p,{throwIfNoEntry:false})?.isFile()) continue;
            if (shim.endsWith('.cmd') || shim.endsWith('.bat')) {
                try {
                    const text = fs.readFileSync(p, 'utf8');
                    const m = text.match(/%dp0%\\([^"%]+\.js)/i) || text.match(/node_modules[\\/]([^"%]+\.js)/i);
                    if (m) {
                        const rel = m[1].startsWith('node_modules') ? m[1] : path.join('node_modules', m[1]);
                        const candidate = path.join(dir, rel);
                        if (fs.existsSync(candidate)) return candidate;
                    }
                    const direct = path.join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
                    if (fs.existsSync(direct)) return direct;
                } catch {}
                continue;
            }
            return p;
        }
    }
    const candidates = [
        path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'),
        'C:/nvm4w/nodejs/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
    ];
    for (const c of candidates) if (fs.existsSync(c)) return c;
    throw Error('Pi CLI not found. Install Pi or select Claude Code.');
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
        const cli = resolvePiCli();
        const node = resolveNode();
        const result = spawnSync(node, [cli, '--list-models'], {
            encoding: 'utf8',
            timeout: 20000,
            windowsHide: true,
            env: {...process.env, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1'},
        });
        if (result.status !== 0) return [];
        return parseModels(result.stdout);
    } catch {
        return [];
    }
}

module.exports = {resolveNode, resolvePiCli, listPiModels, parseModels};
