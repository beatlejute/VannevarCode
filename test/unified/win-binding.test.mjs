import {windowsTest} from './helpers/windows-test.mjs';
import {homedir} from 'node:os';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
    WinLockError,
    checkProviderSupport,
    getWinLocksProvider,
} from '../../runtime/unified/services/win-locks.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'win_binding_AUTO';
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/win-binding.test.mjs';
const SOURCE_PATHS = [LOCKS, SELF, 'package.json'];
const source = () => sourceOf([LOCKS, 'package.json', SELF]);
const LOCKS_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/unified/services/win-locks.mjs')).href;
const isolation = createIsolatedRoot('win-binding-auto');
const cases = [];

function loadInEditor(exe, lockPath) {
    if (!existsSync(exe)) return {available: false, ok: false};
    const code = `
const mod = await import(${JSON.stringify(LOCKS_URL)});
const loaded = mod.getWinLocksProvider();
if (!loaded.ok) { console.log(JSON.stringify({ok: false, error: loaded.error})); process.exit(0); }
const lock = loaded.provider.openSessionLock(process.env.VC_LANE_LOCK, {create: true});
const identity = lock.identity;
const released = lock.release();
console.log(JSON.stringify({ok: true, describe: loaded.provider.describe(), identity, released, versions: {node: process.versions.node, electron: process.versions.electron ?? null, napi: process.versions.napi}}));
`;
    const options = {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
        env: {...process.env, ELECTRON_RUN_AS_NODE: '1', VC_LANE_LOCK: lockPath},
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
    };
    let result = spawnSync(exe, ['--input-type=module', '-e', code], options);
    if (result.status !== 0) {
        result = spawnSync(exe, ['--ms-enable-electron-run-as-node', '--input-type=module', '-e', code], options);
    }
    if (result.status !== 0) return {available: true, ok: false, exitCode: result.status, stderr: (result.stderr || '').slice(0, 200)};
    const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    const parsed = JSON.parse(line);
    return {available: true, ok: parsed.ok === true && parsed.released === true, describe: parsed.describe, identity: parsed.identity, versions: parsed.versions};
}

windowsTest('win_binding_AUTO-01 editor Electron runtimes load the binding', async t => {
    const programs = path.join(homedir(),'AppData','Local','Programs');
    if (!process.env.VANNEVAR_MIN_VSCODE_EXE && !existsSync(path.join(programs,'Microsoft VS Code','Code.exe')) && !existsSync(path.join(programs,'VSCodium','VSCodium.exe'))) {
        t.skip('No desktop editor installed');
        return;
    }
    await recordCase(cases, {
        id: 'win_binding_AUTO-01',
        expected: 'minimum/current VS Code and pinned VSCodium Electron runtimes load the native binding',
        method: 'ELECTRON_RUN_AS_NODE execution of installed editors loading provider and opening/releasing a real lock',
        source: source(),
        verdict(observed) {
            return observed.currentVSCode.ok && observed.pinnedVSCodium.ok && observed.minimumVSCodeV185?.ok ? 'PASS' : 'UNKNOWN';
        },
        run() {
            const lockPath = path.join(isolation.root, 'auto-lane.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const profile = homedir();
            const current = loadInEditor(path.join(profile, 'AppData', 'Local', 'Programs', 'Microsoft VS Code', 'Code.exe'), lockPath);
            const vscodium = loadInEditor(path.join(profile, 'AppData', 'Local', 'Programs', 'VSCodium', 'VSCodium.exe'), lockPath);
            const minimum = process.env.VANNEVAR_MIN_VSCODE_EXE ? loadInEditor(process.env.VANNEVAR_MIN_VSCODE_EXE, lockPath) : {available:false};
            for (const lane of [current,vscodium,minimum]) if (lane.available) assert.equal(lane.ok,true,JSON.stringify(lane));
            if (process.env.VANNEVAR_MIN_VSCODE_EXE) assert(minimum.available);
            if (minimum.available && current.available) {
                assert.notEqual(current.versions.electron,minimum.versions.electron);
                assert.notEqual(current.versions.node,minimum.versions.node);
            }
            return {currentVSCode: current, pinnedVSCodium: vscodium, minimumVSCodeV185: minimum};
        },
    });
});

test('win_binding_AUTO-02 unsupported platform/arch/load failures are typed unavailable', async () => {
    await recordCase(cases, {
        id: 'win_binding_AUTO-02',
        expected: 'unsupported host and loader failures return PROVIDER_UNAVAILABLE with safe reasons',
        method: 'checkProviderSupport and injected failing loaders',
        source: source(),
        run() {
            assert.equal(checkProviderSupport({platform: 'darwin', arch: 'arm64'}).error.reason, 'UNSUPPORTED_PLATFORM');
            assert.equal(checkProviderSupport({platform: 'win32', arch: 'ia32'}).error.reason, 'UNSUPPORTED_ARCHITECTURE');
            if (process.platform !== 'win32') {
                assert.equal(getWinLocksProvider().error.reason, 'UNSUPPORTED_PLATFORM');
                return {unsupported:true};
            }
            const failure = getWinLocksProvider({koffiLoader: () => {
                throw new Error('ABI load refused');
            }});
            assert.equal(failure.ok, false);
            assert.equal(failure.error.code, 'PROVIDER_UNAVAILABLE');
            assert.equal(failure.error.reason, 'PROVIDER_LOAD_FAILED');
            assert.match(failure.error.detail.reason, /ABI load refused/);
            const noModule = getWinLocksProvider({koffiLoader: () => null});
            assert.equal(noModule.error.reason, 'PROVIDER_LOAD_FAILED');
            return {platform: 'UNSUPPORTED_PLATFORM', arch: 'UNSUPPORTED_ARCHITECTURE', load: failure.error.reason, detail: failure.error.detail.reason};
        },
    });
});

windowsTest('win_binding_AUTO-03 exported API is opaque and exposes no native handle', async () => {
    await recordCase(cases, {
        id: 'win_binding_AUTO-03',
        expected: 'provider API has only safe methods; handles expose no own/native fields when serialised',
        method: 'surface inspection of provider and opened handle',
        source: source(),
        run() {
            const loaded = getWinLocksProvider();
            assert.equal(loaded.ok, true);
            const provider = loaded.provider;
            assert.equal(Object.keys(provider).some((key) => /handle|ptr|invoke|raw/i.test(key)), false);
            const lockPath = path.join(isolation.root, 'auto-opaque.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const lock = provider.openSessionLock(lockPath, {create: true});
            assert.deepEqual(Object.keys(lock), []);
            const json = JSON.parse(JSON.stringify(lock));
            assert.equal(Object.hasOwn(json, 'handle'), false);
            assert.equal(json.opaque, true);
            lock.release();
            return {providerKeys: Object.keys(provider), handleOwnKeys: [], serialisedKeys: Object.keys(json).sort()};
        },
    });
});

windowsTest('win_binding_AUTO-04 invalid arguments and lifetime are bounded without native crash', async () => {
    await recordCase(cases, {
        id: 'win_binding_AUTO-04',
        expected: 'invalid/oversize arguments are rejected typed; double release is idempotent and safe',
        method: 'boundary calls against provider and handle lifecycle',
        source: source(),
        run() {
            const loaded = getWinLocksProvider();
            assert.equal(loaded.ok, true);
            const provider = loaded.provider;
            const reject = (fn) => {
                let error = null;
                try {
                    fn();
                } catch (caught) {
                    error = caught;
                }
                assert.ok(error instanceof WinLockError);
                assert.equal(error.code, 'INVALID_ARGUMENT');
                return error.code;
            };
            const codes = [
                reject(() => provider.openSessionLock('relative')),
                reject(() => provider.openSessionLock('x'.repeat(40000))),
                reject(() => provider.openSessionLock(path.join(isolation.root, 'a.lock'), {expectedIdentity: {volumeSerial: 'nope', fileId: 'nope'}})),
                reject(() => provider.acquireLeaseSlot('relative.lease', null)),
            ];
            const lockPath = path.join(isolation.root, 'auto-life.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const lock = provider.openSessionLock(lockPath, {create: true});
            assert.equal(lock.release(), true);
            assert.equal(lock.release(), false);
            assert.equal(lock.closed, true);
            return {rejected: codes.length, codes, doubleRelease: false, closed: true};
        },
    });
});

after(() => {
    const cleanup = isolation.cleanup();
    if (process.platform !== 'win32') return;
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 4 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
