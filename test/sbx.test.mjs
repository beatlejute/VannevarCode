import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import {after, beforeEach, test} from 'node:test';
import sbx from '../runtime/sbx.cjs';

// The stand-in executable is never launched. All sbx traffic is captured in memory.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx unit '));
const originalCwd = process.cwd();
const originalEnv = {PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA};
const bin = path.join(temp, 'bin');
const project = path.join(temp, 'work', 'same name');
const sub = path.join(project, 'пакет & $');
const clone = path.join(temp, 'other', 'same name');
const exe = process.platform === 'win32' ? 'sbx.exe' : 'sbx';
const trusted = path.join(bin, exe);
for (const dir of [bin, sub, clone, path.join(project, 'bin')]) fs.mkdirSync(dir, {recursive:true});
for (const file of [trusted, path.join(project, exe), path.join(project, 'bin', exe)]) fs.writeFileSync(file, '', {mode:0o755});
const fakeLocal = path.join(temp, 'local');
const pathList = (...dirs) => dirs.join(path.delimiter);
after(() => {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(temp, {recursive:true, force:true});
});
beforeEach(() => {
    process.chdir(project);
    process.env.LOCALAPPDATA = fakeLocal;
    process.env.PATH = pathList('', '.', 'bin', project, path.join(project, 'bin'), bin);
});

const mount = (host_path = project, container_target = '/srv/current') => ({host_path, container_target, read_only:false});
const detail = (name, props = {}) => ({name, id:`id-${name}`, state:'running', host_mounts:[mount()], runtime_mounts:[], ...props});
function fake(t, entries, {version = {}, inventory, inspect, guest} = {}) {
    const calls = [];
    t.mock.method(cp, 'execFile', (file, args, options, next) => {
        assert.equal(file, fs.realpathSync.native(trusted));
        assert.equal(options.shell ?? false, false);
        assert.equal(options.cwd, path.dirname(file));
        assert(!options.env.PATH.split(path.delimiter).some(dir => !path.isAbsolute(dir) || dir.startsWith(project)));
        calls.push(args);
        const [op] = args;
        assert(['ls', 'inspect', 'exec'].includes(op));
        let out = '', code = 0;
        if (op === 'ls') out = JSON.stringify(inventory ?? entries.map(e => ({name:e.name, id:e.id, status:e.state})));
        if (op === 'inspect') {
            const name = args.find(arg => entries.some(e => e.name === arg));
            out = JSON.stringify(inspect ? inspect(name) : entries.find(e => e.name === name));
        }
        if (op === 'exec') {
            const cmd = args.slice(args.indexOf('-w') + 2).filter((a,i) => !(i === 0 && a === '--')).slice(1);
            if (cmd[1] === '--version') code = version[cmd[0]] ?? 0;
            else if (guest !== undefined) code = guest;
            else assert.deepEqual(cmd, ['/bin/test', '-x', '.']);
        }
        queueMicrotask(() => next(code ? Object.assign(Error('sbx failed'), {code}) : null, out, ''));
        return {stdin:{end(){}}};
    });
    return calls;
}

test('resolution ignores implicit, relative, and explicit workspace PATH entries (including aliases)', () => {
    assert.equal(sbx.resolveSbx(), fs.realpathSync.native(trusted));
    const link = path.join(temp, 'aliased-workspace');
    fs.symlinkSync(project, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
        process.env.PATH = pathList('.', '', project, path.join(link, 'bin'));
        assert.equal(sbx.resolveSbx(), null);
    } finally { fs.unlinkSync(link); }
});

test('Windows resolves the installed DockerSandboxes executable, not batch shims or drive-relative paths', {skip:process.platform !== 'win32'}, () => {
    const install = path.join(fakeLocal, 'DockerSandboxes', 'bin');
    fs.mkdirSync(install, {recursive:true});
    fs.writeFileSync(path.join(install, 'sbx.cmd'), '');
    process.env.PATH = 'C:.;\\bin';
    assert.equal(sbx.resolveSbx(), null);
    const standard = path.join(install, exe);
    fs.writeFileSync(standard, '');
    assert.equal(sbx.resolveSbx(), fs.realpathSync.native(standard));
    fs.unlinkSync(standard);
});

test('list maps only inspected host mounts; disabled reasons and stable enabled-first order without exec', async t => {
    const host = process.platform === 'win32' ? project.toUpperCase().replaceAll('\\', '/') : project;
    const good = detail('z-stopped', {state:'stopped', host_mounts:[mount(host)]});
    const entries = [good, detail('same-name', {host_mounts:[mount(clone)]}), detail('prefix', {host_mounts:[mount(project.slice(0, -1))]}),
        detail('lookalike', {workspace:project, effective_working_dir:'/srv/current', host_mounts:[]}),
        detail('clone-mode', {source_repo_dir:project, host_mounts:[mount(project, '/run/sandbox/source')]}),
        detail('a-nested', {host_mounts:[mount(), mount(sub, '/custom mount')]}), detail('invalid-target', {host_mounts:[mount(project, '/../bad')]}),
        detail('shadowed', {host_mounts:[mount(), mount(clone, '/srv/current/пакет & $')]}),
        detail('runtime-overlay', {runtime_mounts:[mount(clone, '/srv/current')]}), detail('denied', {mount_policy_denied:true})];
    const calls = fake(t, entries);
    const rows = await sbx.listEnvironments(sub);
    assert.deepEqual(rows.slice(0, 2), [
        {name:'a-nested', enabled:true, path:'/custom mount', reason:null},
        {name:'z-stopped', enabled:true, path:'/srv/current/пакет & $', reason:null}]);
    const rest = rows.slice(2);
    assert.deepEqual(rest.map(r => r.name), entries.map(e => e.name).filter(n => !['a-nested','z-stopped'].includes(n)).sort());
    assert(rest.every(r => !r.enabled && r.path === null && typeof r.reason === 'string' && r.reason.length));
    assert(!calls.some(args => args[0] === 'exec'));
});

test('a symlink escaping the source tree is not an original subdirectory', async t => {
    const alias = path.join(project, 'outside');
    fs.symlinkSync(clone, alias, process.platform === 'win32' ? 'junction' : 'dir');
    try {
        fake(t, [detail('good')]);
        assert.equal((await sbx.listEnvironments(alias))[0].enabled, false);
    } finally { fs.unlinkSync(alias); }
});

test('launch probes both versions in the verified directory and reports missing without fallback', async t => {
    const calls = fake(t, [detail('good')], {version:{claude:127}});
    assert.deepEqual(await sbx.probeEnvironment('good', sub), {name:'good', path:'/srv/current/пакет & $', claudeAvailable:false, piAvailable:true});
    assert.deepEqual(calls.filter(a => a[0] === 'exec').map(a => a.slice(-2)), [['-x','.'],['claude','--version'],['pi','--version']]);
});

test('transport failure, broken CLI, and inaccessible directory are not a missing CLI', async t => {
    for (const config of [{version:{pi:125}}, {version:{claude:1}}, {guest:1}]) {
        const calls = fake(t, [detail('good')], config);
        await assert.rejects(sbx.probeEnvironment('good', project));
        if (config.guest) assert(!calls.some(a => a.includes('--version')));
        t.mock.restoreAll();
    }
});

test('probe inspects again and rejects a changed or mismatched mapping before executing anything', async t => {
    const entry = detail('good');
    const calls = fake(t, [entry]);
    assert((await sbx.listEnvironments(project))[0].enabled);
    entry.host_mounts = [mount(clone)];
    await assert.rejects(sbx.probeEnvironment('good', project));
    assert(!calls.some(a => a[0] === 'exec'));
    t.mock.restoreAll();
    const changed = fake(t, [entry], {inspect:() => detail('other')});
    await assert.rejects(sbx.probeEnvironment('good', project));
    assert(!changed.some(a => a[0] === 'exec'));
});

test('commands preserve boundaries, never invoke a shell and reject flag injection, traversal and NUL', () => {
    const argv = ['pi','--flag','--cloud','', 'a b;$(whoami)', 'c"d', '$HOME'];
    const result = sbx.sandboxCommand('valid.name', '/srv/x y', argv);
    assert.deepEqual(result, {file:fs.realpathSync.native(trusted), args:['exec','--no-progress','-i','-w','/srv/x y','--','valid.name',...argv]});
    for (const bad of ['-x','a/b','a..b','default','aa\n','']) assert.throws(() => sbx.sandboxCommand(bad, '/', argv));
    for (const bad of ['relative','D:\\foo','\\\\s\\share','/a/../x','/a\\b','/a\0b']) assert.throws(() => sbx.sandboxCommand('good', bad, argv));
    for (const bad of [[],[''],['pi','\0'],['pi',42],Array(1), 'pi --version']) assert.throws(() => sbx.sandboxCommand('good', '/', bad));
});

test('invalid names from inventory cannot become sbx options', async t => {
    const calls = fake(t, [], {inventory:[{name:'--cloud', status:'running'}]});
    const rows = await sbx.listEnvironments(project);
    assert(rows.every(r => !r.enabled));
    assert(!calls.some(a => a[0] === 'inspect'));
    await assert.rejects(sbx.probeEnvironment('--cloud', project));
});
