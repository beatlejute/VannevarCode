import fs from 'node:fs';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const nativeRmSync = fs.rmSync;
const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SPIKE_ROOT = path.resolve(os.tmpdir(), 'vannevar-unified-scratch');
export const SCRATCH_ROOT = process.env.VANNEVAR_UNIFIED_SCRATCH_ROOT ? path.resolve(process.env.VANNEVAR_UNIFIED_SCRATCH_ROOT) : SPIKE_ROOT;

function isWithin(root, target) {
    const relative = path.relative(root, target);
    return relative !== '' && relative !== '..'
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative);
}

function assertNoLinkComponents(target) {
    const parsed = path.parse(target);
    let current = parsed.root;
    for (const part of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        let stat;
        try {
            stat = lstatSync(current);
        } catch (error) {
            if (error?.code === 'ENOENT') break;
            throw error;
        }
        if (stat.isSymbolicLink()) throw new Error('isolation guard: reparse point refused');
    }
}

export function assertScratchPath(target, label = 'test path', { allowScratchRoot = false } = {}) {
    if (typeof target !== 'string' || !target) throw new Error(`isolation guard: ${label} is required`);
    const absolute = path.resolve(target);
    if (absolute === SCRATCH_ROOT) {
        if (!allowScratchRoot) throw new Error(`isolation guard: refusing the scratch root as ${label}`);
    } else if (!isWithin(SCRATCH_ROOT, absolute)) {
        throw new Error(`isolation guard: ${label} is outside scratch`);
    }

    assertNoLinkComponents(SPIKE_ROOT);
    assertNoLinkComponents(SCRATCH_ROOT);
    assertNoLinkComponents(absolute);

    if (existsSync(SCRATCH_ROOT)) {
        const realScratch = path.resolve(realpathSync(SCRATCH_ROOT));
        const existing = existsSync(absolute) ? absolute : path.dirname(absolute);
        if (existsSync(existing)) {
            const realExisting = path.resolve(realpathSync(existing));
            if (realExisting !== realScratch && !isWithin(realScratch, realExisting)) {
                throw new Error(`isolation guard: resolved ${label} escaped scratch`);
            }
        }
    }
    return absolute;
}

function assertTreeHasNoLinks(target) {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error('isolation guard: refusing cleanup through a reparse point');
    if (!stat.isDirectory()) return;
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        const child = path.join(target, entry.name);
        if (entry.isSymbolicLink()) throw new Error('isolation guard: refusing cleanup of a tree containing a reparse point');
        if (entry.isDirectory()) assertTreeHasNoLinks(child);
        else if (entry.isFile()) lstatSync(child);
        else throw new Error('isolation guard: refusing cleanup of a non-file entry');
    }
}

export function createScratchRun(prefix = 'run-') {
    if (typeof prefix !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(prefix)) {
        throw new Error('isolation guard: scratch prefix must be a simple name');
    }
    mkdirSync(SCRATCH_ROOT, { recursive: true });
    assertScratchPath(SCRATCH_ROOT, 'scratch root', { allowScratchRoot: true });
    const root = mkdtempSync(path.join(SCRATCH_ROOT, prefix));
    return assertScratchPath(root, 'run root');
}

export function removeScratchPath(target) {
    const absolute = assertScratchPath(target, 'cleanup target');
    if (!existsSync(absolute)) return false;
    assertTreeHasNoLinks(absolute);
    nativeRmSync(absolute, { recursive: true, force: true });
    return true;
}

export function assertIsolatedLaunch({ cwd, claudeConfigDir, piSessionDir, piAgentDir, userDataDir, extensionsDir } = {}) {
    for (const [label, value] of Object.entries({ cwd, claudeConfigDir, piSessionDir, piAgentDir, userDataDir, extensionsDir })) {
        if (value == null) continue;
        assertScratchPath(value, label);
    }
}

export function childEnvironment({ homeDir, tempDir = null, passThrough = [], extraEnv = {} } = {}) {
    assertScratchPath(homeDir, 'child home');
    const temporary = assertScratchPath(tempDir ?? path.join(homeDir, 'tmp'), 'child temporary directory');
    const home = assertScratchPath(homeDir, 'child home');
    mkdirSync(home, { recursive: true });
    mkdirSync(temporary, { recursive: true });
    const env = {};
    for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE']) {
        if (typeof process.env[key] === 'string') env[key] = process.env[key];
    }
    for (const key of passThrough) {
        if (typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            throw new Error('isolation guard: invalid child environment key');
        }
        if (typeof process.env[key] === 'string') env[key] = process.env[key];
    }
    for (const [key, value] of Object.entries(extraEnv)) {
        if (value === undefined) continue;
        if (typeof value !== 'string') throw new Error('isolation guard: child environment values must be strings');
        env[key] = value;
    }
    const roaming = path.join(home, 'AppData', 'Roaming');
    const local = path.join(home, 'AppData', 'Local');
    mkdirSync(roaming, { recursive: true });
    mkdirSync(local, { recursive: true });
    env.HOME = home;
    env.USERPROFILE = home;
    env.APPDATA = roaming;
    env.LOCALAPPDATA = local;
    env.TEMP = temporary;
    env.TMP = temporary;
    return env;
}

export function ensureApiKeyAuthTemplate(agentDir, providerId, envVar) {
    const home = assertScratchPath(agentDir, 'Pi agent home');
    if (!/^[A-Za-z0-9._-]+$/.test(String(providerId)) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(envVar))) {
        throw new Error('isolation guard: invalid Pi auth template identifiers');
    }
    mkdirSync(home, { recursive: true });
    const authFile = path.join(home, 'auth.json');
    const expected = { [providerId]: { type: 'api_key', key: `$${envVar}` } };
    if (existsSync(authFile)) {
        let current;
        try { current = JSON.parse(fs.readFileSync(authFile, 'utf8')); } catch {
            throw new Error('isolation guard: refusing an unreadable Pi auth template');
        }
        if (JSON.stringify(current) !== JSON.stringify(expected)) {
            throw new Error('isolation guard: refusing to overwrite non-template Pi credentials');
        }
    } else {
        fs.writeFileSync(authFile, `${JSON.stringify(expected, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    }
    return authFile;
}

export function snapshotTree(root) {
    const absolute = path.resolve(root);
    const files = new Map();
    if (!existsSync(absolute)) return files;
    const walk = (dir) => {
        const stat = lstatSync(dir);
        if (stat.isSymbolicLink()) throw new Error('isolation snapshot: reparse point refused');
        if (!stat.isDirectory()) {
            files.set(path.relative(absolute, dir), `${stat.size}:${Math.trunc(stat.mtimeMs)}`);
            return;
        }
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const child = path.join(dir, entry.name);
            if (entry.isSymbolicLink()) throw new Error('isolation snapshot: reparse point refused');
            walk(child);
        }
    };
    walk(absolute);
    return files;
}

export function diffSnapshots(before, after) {
    let added = 0;
    let changed = 0;
    let removed = 0;
    for (const [file, stamp] of after) {
        if (!before.has(file)) added += 1;
        else if (before.get(file) !== stamp) changed += 1;
    }
    for (const file of before.keys()) if (!after.has(file)) removed += 1;
    return { added, changed, removed, clean: added === 0 && changed === 0 && removed === 0 };
}
