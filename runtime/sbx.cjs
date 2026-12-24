'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const win = process.platform === 'win32';
const real = fs.realpathSync.native;

function localAbsolute(p) {
    return typeof p === 'string' && !/[\x00-\x1f]/.test(p) &&
        (win ? /^[a-z]:[\\/]/i.test(p) && !p.slice(2).includes(':') : path.isAbsolute(p));
}
function relativeTo(base, p) {
    const rel = path.relative(base, p);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) ? rel : null;
}
function hostDirectory(p) {
    if (!localAbsolute(p)) return null;
    try {
        const dir = real(p);
        return localAbsolute(dir) && fs.statSync(dir).isDirectory() ? dir : null;
    } catch { return null; }
}
function workspaceRoots(cwd) {
    const roots = new Set();
    for (const dir of [process.cwd(), cwd]) {
        const root = hostDirectory(dir);
        if (!root) continue;
        roots.add(root);
        // A CLI on PATH in a repository remains untrusted when a subfolder is open.
        for (let at = root; at !== path.dirname(at); at = path.dirname(at)) {
            if (fs.existsSync(path.join(at, '.git'))) { roots.add(at); break; }
        }
    }
    return roots;
}
function installation(cwd) {
    const roots = workspaceRoots(cwd);
    const allowed = dir => ![...roots].some(root => root === path.parse(root).root
        ? path.relative(root, dir) === '' : relativeTo(root, dir) !== null);
    const dirs = new Set();
    for (const entry of (process.env.PATH || '').split(path.delimiter)) {
        const dir = hostDirectory(entry.replace(/^"(.*)"$/, '$1'));
        if (dir && allowed(dir)) dirs.add(dir);
    }
    if (win && localAbsolute(process.env.LOCALAPPDATA)) {
        const dir = hostDirectory(path.join(process.env.LOCALAPPDATA, 'DockerSandboxes', 'bin'));
        if (dir && allowed(dir)) dirs.add(dir);
    } else if (!win) {
        // A GUI-launched editor often does not inherit the shell PATH, where these installs live.
        const home = process.env.HOME || os.homedir();
        for (const dir of [path.join(home, '.local', 'bin'), path.join(home, '.docker', 'bin'),
            '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin']) {
            const resolved = hostDirectory(dir);
            if (resolved && allowed(resolved)) dirs.add(resolved);
        }
    }
    for (const dir of dirs) {
        try {
            const file = real(path.join(dir, win ? 'sbx.exe' : 'sbx'));
            if (!localAbsolute(file) || !allowed(path.dirname(file)) || (win && !/\.exe$/i.test(file))) continue;
            if (!fs.statSync(file).isFile()) continue;
            fs.accessSync(file, fs.constants.X_OK);
            return {file, dirs};
        } catch { /* Missing or not executable. */ }
    }
    return null;
}
function resolveSbx() { return installation()?.file ?? null; }
function requireInstallation(cwd) {
    const found = installation(cwd);
    if (!found) throw Error('Local sbx executable not found.');
    return found;
}
function validName(name) {
    return typeof name === 'string' && name.length >= 2 && name.length <= 63 &&
        !/[^A-Za-z0-9.-]/.test(name) && name.split('.').every(s => /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(s)) &&
        !/^default$/i.test(name) && !(win && /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name));
}
function guestDirectory(dir) {
    return typeof dir === 'string' && dir.startsWith('/') && !/[\\\x00-\x1f\x7f]/.test(dir) &&
        (dir === '/' || dir.slice(1).split('/').every(s => s && s !== '.' && s !== '..'));
}
function envArgs(envVars) {
    const out = [];
    for (const [key, value] of Object.entries(envVars || {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) {
            throw TypeError('Invalid guest environment variable.');
        }
        out.push('-e', key + '=' + value);
    }
    return out;
}
function execArgs(name, dir, argv, envVars) {
    if (!validName(name) || !guestDirectory(dir) || !Array.isArray(argv) || !argv[0] ||
        Array.from(argv).some(s => typeof s !== 'string' || s.includes('\0'))) throw TypeError('Invalid sbx command.');
    return ['exec', '--no-progress', '-i', ...envArgs(envVars), '-w', dir, '--', name, ...argv];
}
function sandboxCommand(name, guestCwd, argv, hostRoot, envVars) {
    const args = execArgs(name, guestCwd, argv, envVars);
    return {file: requireInstallation(hostRoot).file, args};
}
// Valid file names only: profile names become guest paths and are never interpreted by a shell.
function validProfileFile(name) {
    return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name);
}
// Reads the guest's own provider profiles (`~/.claude/profiles/*.json`) through sbx exec. The
// returned environment objects are the guest's files, not host configuration.
async function readProfiles(name, hostRoot, guestCwd) {
    if (!validName(name) || !guestDirectory(guestCwd)) throw TypeError('Invalid sandbox profile request.');
    const {dir, ctx} = projectContext(hostRoot);
    const run = argv => call(ctx, execArgs(name, guestCwd, argv));
    const homeRun = await run(['sh', '-c', 'printf %s "$HOME"']);
    const home = homeRun.code === 0 && homeRun.stdout.startsWith('/') && !homeRun.stdout.includes('..')
        ? homeRun.stdout.replace(/[\\\r\n]/g, '') : '';
    if (!home) throw Error('Sandbox home directory is unavailable.');
    const base = home + '/.claude/profiles';
    const listed = await run(['sh', '-c', `d="${base}"; for f in "$d"/*.json; do [ -f "$f" ] && printf "%s\\n" "\${f##*/}"; done`]);
    if (listed.code !== 0) throw Error(`Reading sandbox profiles failed (exit ${listed.code}).`);
    const envs = {}, raws = {};
    for (const line of listed.stdout.split(/\r?\n/)) {
        const file = line.trim();
        if (!file || !file.endsWith('.json')) continue;
        const key = file.slice(0, -5);
        if (!validProfileFile(key)) continue;
        const read = await run(['cat', base + '/' + file]);
        if (read.code !== 0) continue;
        raws[key] = read.stdout;
        try {
            const data = JSON.parse(read.stdout);
            if (data && typeof data === 'object' && data.env && typeof data.env === 'object' && !Array.isArray(data.env)) {
                const env = {};
                for (const [k, v] of Object.entries(data.env)) {
                    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') env[k] = String(v);
                }
                envs[key] = env;
            }
        } catch { /* A malformed guest profile is skipped, not fatal to the list. */ }
    }
    return {home, envs, raws};
}
// Creates or updates a profile file inside the guest. The JSON goes over stdin to `tee`; no
// shell sees the profile content and the host path stays a host path.
async function writeProfile(name, hostRoot, guestCwd, profileName, text) {
    if (!validName(name) || !guestDirectory(guestCwd)) throw TypeError('Invalid sandbox profile request.');
    if (!validProfileFile(profileName)) throw TypeError('Invalid profile name.');
    if (typeof text !== 'string' || text.length > 256 * 1024) throw TypeError('Invalid profile content.');
    const {dir, ctx} = projectContext(hostRoot);
    const run = argv => call(ctx, execArgs(name, guestCwd, argv));
    const homeRun = await run(['sh', '-c', 'printf %s "$HOME"']);
    const home = homeRun.code === 0 && homeRun.stdout.startsWith('/') && !homeRun.stdout.includes('..')
        ? homeRun.stdout.replace(/[\\\r\n]/g, '') : '';
    if (!home) throw Error('Sandbox home directory is unavailable.');
    const base = home + '/.claude/profiles';
    if ((await run(['mkdir', '-p', base])).code !== 0) throw Error('Could not create the guest profiles folder.');
    const target = base + '/' + profileName + '.json';
    const written = await callInput(ctx, execArgs(name, guestCwd, ['tee', target]), text);
    if (written.code !== 0) throw Error(`Could not write the guest profile (exit ${written.code}).`);
    await run(['chmod', '600', target]);
    return {path: target};
}
// Reads the guest Pi CLI's own model catalog (`pi --list-models`). Credits, auth and provider
// files belong to that Pi installation; nothing is copied from the host.
async function readPiModels(name, hostRoot, guestCwd) {
    if (!validName(name) || !guestDirectory(guestCwd)) throw TypeError('Invalid sandbox model request.');
    const {dir, ctx} = projectContext(hostRoot);
    const run = argv => call(ctx, execArgs(name, guestCwd, argv));
    const result = await run(['pi', '--list-models']);
    if (result.code === 127) return {available:false, stdout:''};
    if (result.code !== 0) throw Error(`Reading the guest Pi model list failed (exit ${result.code}).`);
    return {available:true, stdout:result.stdout};
}
function callEnv(dirs) {
    const env = {...process.env};
    // Windows environment keys are case-insensitive, plain JS object keys are not.
    for (const key of Object.keys(env)) if ((win ? key.toUpperCase() : key) === 'PATH') delete env[key];
    env.PATH = [...dirs].join(path.delimiter);
    return env;
}
function call({file, dirs}, args) {
    const env = callEnv(dirs);
    return new Promise((resolve, reject) => {
        const child = cp.execFile(file, args, {cwd:path.dirname(file), env, shell:false, windowsHide:true,
            timeout:30000, maxBuffer:4 * 1024 * 1024, encoding:'utf8'}, (error, stdout) => {
            if (error && (error.killed || error.signal || !Number.isInteger(error.code))) {
                reject(Error('Local sbx is unavailable.', {cause:error}));
            } else resolve({code:error?.code ?? 0, stdout});
        });
        child.stdin?.on?.('error', () => {});
        child.stdin?.end();
    });
}
function callInput({file, dirs}, args, input) {
    return new Promise((resolve, reject) => {
        let stdout = '', settled = false;
        const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
        const child = cp.spawn(file, args, {cwd:path.dirname(file), env:callEnv(dirs), shell:false, windowsHide:true,
            stdio:['pipe', 'pipe', 'ignore']});
        const timer = setTimeout(() => { try { child.kill(); } catch {} finish(reject, Error('Local sbx is unavailable.')); }, 30000);
        child.stdout.on('data', d => { if (stdout.length < 4 * 1024 * 1024) stdout += d; });
        child.on('error', e => finish(reject, Error('Local sbx is unavailable.', {cause:e})));
        child.on('close', code => finish(resolve, {code: Number.isInteger(code) ? code : 1, stdout}));
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}
async function json(ctx, args) {
    const r = await call(ctx, args);
    if (r.code !== 0) throw Error(`sbx ${args[0]} failed (exit ${r.code}).`);
    try { return JSON.parse(r.stdout); } catch { throw Error(`Invalid sbx ${args[0]} response.`); }
}
function disabled(name, reason) { return {name, enabled:false, path:null, reason}; }
function unavailable(meta) {
    return meta.mount_missing || meta.workspace_missing || meta.mount_policy_denied ||
        meta.guest_unresponsive || meta.detached || meta.unusable;
}
function guestContains(parent, child) {
    return parent === child || child.startsWith(parent === '/' ? '/' : parent + '/');
}
function mapDirectory(meta, cwd) {
    // Only explicit source/target pairs are evidence. A workspace label, clone source,
    // effective working directory or matching repository name is not a bind mount.
    if (meta.source_repo_dir || !Array.isArray(meta.host_mounts ?? []) || !Array.isArray(meta.runtime_mounts ?? [])) return null;
    const mounts = [...(meta.host_mounts ?? []), ...(meta.runtime_mounts ?? [])];
    if (mounts.some(m => !m || !guestDirectory(m.container_target))) return null;
    const candidates = [];
    for (const mount of mounts) {
        if (mount.unreplayed) continue;
        const host = hostDirectory(mount.host_path);
        const rel = host && relativeTo(host, cwd);
        if (rel == null) continue;
        const target = mount.container_target;
        const guest = path.posix.join(target, ...rel.split(path.sep));
        if (!guestDirectory(guest)) continue;
        // A nested or duplicate mount at the destination can hide this host folder.
        if (mounts.some(m => m !== mount && guestContains(target, m.container_target) &&
            guestContains(m.container_target, guest))) continue;
        candidates.push({guest, distance:rel ? rel.split(path.sep).length : 0});
    }
    candidates.sort((a, b) => a.distance - b.distance || a.guest.localeCompare(b.guest));
    return candidates[0]?.guest ?? null;
}
async function inspect(ctx, row, cwd) {
    const {name} = row;
    const noMount = 'Original project folder mount not verified.';
    if (!validName(name) || unavailable(row)) return disabled(name, 'Sandbox unavailable.');
    let meta;
    try { meta = await json(ctx, ['inspect', '--format', 'json', '--', name]); }
    catch { return disabled(name, 'Sandbox inspection failed.'); }
    if (!meta || meta.name !== name || (row.id && meta.id !== row.id) ||
        !['running','stopped'].includes(meta.state) || unavailable(meta)) return disabled(name, 'Sandbox unavailable.');
    const guest = mapDirectory(meta, cwd);
    return guest === null ? disabled(name, noMount) : {name, enabled:true, path:guest, reason:null};
}
function projectContext(cwd) {
    const dir = hostDirectory(cwd);
    if (!dir) throw Error('A local project directory is required.');
    return {dir, ctx:requireInstallation(dir)};
}
async function listEnvironments(cwd) {
    const {dir, ctx} = projectContext(cwd);
    const rows = await json(ctx, ['ls', '--format', 'json']);
    if (!Array.isArray(rows)) throw Error('Invalid sbx inventory.');
    const result = [];
    for (const row of rows) if (validName(row?.name)) result.push(await inspect(ctx, row, dir));
    return result.sort((a,b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name, 'en'));
}
async function probeEnvironment(name, cwd) {
    if (!validName(name)) throw TypeError('Invalid sandbox name.');
    const {dir, ctx} = projectContext(cwd);
    const item = await inspect(ctx, {name}, dir);
    if (!item.enabled) throw Error(item.reason);
    const run = argv => call(ctx, execArgs(name, item.path, argv));
    if ((await run(['/bin/test', '-x', '.'])).code !== 0) throw Error('Sandbox directory is unavailable.');
    const available = async command => {
        const {code} = await run([command, '--version']);
        if (code === 0) return true;
        if (code === 127) return false;
        throw Error(`Could not verify ${command} inside the sandbox (exit ${code}).`);
    };
    return {name, path:item.path, claudeAvailable:await available('claude'), piAvailable:await available('pi')};
}
module.exports = {resolveSbx, listEnvironments, probeEnvironment, sandboxCommand, readProfiles, writeProfile, readPiModels};
