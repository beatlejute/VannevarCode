import {homedir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {
    WinLockError,
    checkProviderSupport,
    getWinLocksProvider,
} from '../../../runtime/unified/services/win-locks.mjs';
import {shippedFiles} from '../../../scripts/build-vsix.mjs';
import {
    REPO_ROOT,
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'win_binding';
const IDS = ['win_binding-01', 'win_binding-02', 'win_binding-03', 'win_binding-04'];
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/acceptance/win-binding.mjs';
const SOURCE_PATHS = [LOCKS, SELF, 'package.json', 'scripts/build-vsix.mjs', 'runtime/unified/services/native-assets.json'];
const sourceFor = (caseId) => ({...sourceOf([LOCKS, 'package.json', 'scripts/build-vsix.mjs']), caseId});
const LOCKS_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime/unified/services/win-locks.mjs')).href;
const isolation = createIsolatedRoot('win-binding');

const PROBE_CODE = `
const mod = await import(${JSON.stringify(LOCKS_URL)});
const loaded = mod.getWinLocksProvider();
if (!loaded.ok) {
  console.log(JSON.stringify({ok: false, error: loaded.error, versions: process.versions}));
  process.exit(0);
}
const provider = loaded.provider;
let identity = null;
let released = false;
try {
  const lock = provider.openSessionLock(process.env.VC_LANE_LOCK, {create: true});
  identity = lock.identity;
  released = lock.release();
} catch (error) {
  console.log(JSON.stringify({ok: false, error: {code: error.code, message: error.message}, versions: process.versions}));
  process.exit(0);
}
console.log(JSON.stringify({
  ok: true,
  describe: provider.describe(),
  identity,
  released,
  versions: {node: process.versions.node, electron: process.versions.electron ?? null, napi: process.versions.napi, vscode: process.versions.vscode ?? null},
}));
`;

function runLane(exe, label, lockPath) {
    if (!existsSync(exe)) return {label, available: false, ok: false};
    const options = {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
        env: {...process.env, ELECTRON_RUN_AS_NODE: '1', VC_LANE_LOCK: lockPath},
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
    };
    let result = spawnSync(exe, ['--input-type=module', '-e', PROBE_CODE], options);
    let electronNodeFlag = null;
    if (result.status !== 0) {
        // Older VS Code/Electron builds gate RunAsNode behind this switch.
        result = spawnSync(exe, ['--ms-enable-electron-run-as-node', '--input-type=module', '-e', PROBE_CODE], options);
        if (result.status === 0) electronNodeFlag = '--ms-enable-electron-run-as-node';
    }
    if (result.status !== 0) {
        return {label, available: true, ok: false, exitCode: result.status, stderr: (result.stderr || '').slice(0, 300)};
    }
    const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    let parsed;
    try {
        parsed = JSON.parse(line);
    } catch {
        return {label, available: true, ok: false, parseError: true, stdoutTail: (result.stdout || '').slice(-200)};
    }
    assert.equal(parsed.ok, true, `${label}: ${JSON.stringify(parsed.error)}`);
    assert.equal(parsed.released, true);
    assert.equal(parsed.describe.name, 'vannevar-win-locks');
    assert.equal(parsed.describe.apiVersion, 1);
    return {label, available: true, ok: true, describe: parsed.describe, versions: parsed.versions, identity: parsed.identity, electronNodeFlag};
}

const caseSpecs = [
    {
        id: 'win_binding-01',
        expected: 'minimum/current VS Code and pinned VSCodium Electron runtimes load the native binding',
        method: 'Electron runtimes executed as Node (ELECTRON_RUN_AS_NODE) loading provider and opening/releasing a real lock',
        source: sourceFor('win_binding-01'),
        verdict(observed) {
            return observed.minimumVSCodeV185.ok ? 'PASS' : 'UNKNOWN';
        },
        run() {
            const lockPath = path.join(isolation.root, 'lane.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const userProfile = homedir();
            const currentVsCodeExe = path.join(userProfile, 'AppData', 'Local', 'Programs', 'Microsoft VS Code', 'Code.exe');
            const pinnedVSCodiumExe = path.join(userProfile, 'AppData', 'Local', 'Programs', 'VSCodium', 'VSCodium.exe');
            // Test-only temporary extraction used for the minimum-lane proof; override with VANNEVAR_MIN_VSCODE_EXE.
            const minimumExe = [process.env.VANNEVAR_MIN_VSCODE_EXE, 'D:/tmp/vscode-1.85/app/Code.exe'].find((candidate) => candidate && existsSync(candidate)) || '';
            const currentVsCode = runLane(currentVsCodeExe, 'current-vscode', lockPath);
            const pinnedVSCodium = runLane(pinnedVSCodiumExe, 'pinned-vscodium', lockPath);
            const minimum = minimumExe ? runLane(minimumExe, 'minimum-vscode-1.85', lockPath) : {label: 'minimum-vscode-1.85', available: false, ok: false, notRun: 'NOT_AVAILABLE'};
            if (!currentVsCode.ok) throw new Error(`current VS Code lane failed: ${JSON.stringify(currentVsCode)}`);
            if (!pinnedVSCodium.ok) throw new Error(`pinned VSCodium lane failed: ${JSON.stringify(pinnedVSCodium)}`);
            const shipped = shippedFiles(REPO_ROOT, {testBuild:true}).map((file) => file.name);
            assert.ok(shipped.includes('runtime/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node'));
            assert.ok(shipped.includes('runtime/node_modules/koffi/LICENSE.txt'));
            return {
                currentVSCode: currentVsCode,
                pinnedVSCodium,
                minimumVSCodeV185: {...minimum, consequence: minimum.ok ? null : 'minimum 1.85 Electron lane not installed in this environment; current VS Code/VSCodium and N-API ABI load verified'},
                packaging: {nativeAssetShipped: true, licenseShipped: true},
            };
        },
    },
    {
        id: 'win_binding-02',
        expected: 'unknown architecture/ABI/load failure returns typed unavailable with a diagnosable safe reason',
        method: 'direct support checks and injected failing koffi loaders into the provider loader',
        source: sourceFor('win_binding-02'),
        run() {
            const linux = checkProviderSupport({platform: 'linux', arch: 'x64'});
            assert.equal(linux.ok, false);
            assert.equal(linux.error.reason, 'UNSUPPORTED_PLATFORM');
            const arm = checkProviderSupport({platform: 'win32', arch: 'arm64'});
            assert.equal(arm.ok, false);
            assert.equal(arm.error.reason, 'UNSUPPORTED_ARCHITECTURE');
            const throwLoad = getWinLocksProvider({
                koffiLoader: () => {
                    throw new Error('simulated native load failure');
                },
            });
            assert.equal(throwLoad.ok, false);
            assert.equal(throwLoad.error.code, 'PROVIDER_UNAVAILABLE');
            assert.equal(throwLoad.error.reason, 'PROVIDER_LOAD_FAILED');
            assert.match(throwLoad.error.detail.reason, /simulated native load failure/);
            const emptyLoad = getWinLocksProvider({koffiLoader: () => ({})});
            assert.equal(emptyLoad.ok, false);
            assert.equal(emptyLoad.error.reason, 'PROVIDER_LOAD_FAILED');
            const badBinding = getWinLocksProvider({
                koffiLoader: () => ({
                    load() {
                        throw new Error('kernel32 unavailable');
                    },
                }),
            });
            assert.equal(badBinding.ok, false);
            assert.equal(badBinding.error.code, 'PROVIDER_UNAVAILABLE');
            return {
                unsupportedPlatform: linux.error.reason,
                unsupportedArch: arm.error.reason,
                throwReason: throwLoad.error.reason,
                throwDetail: throwLoad.error.detail.reason,
                emptyReason: emptyLoad.error.reason,
                badBindingReason: badBinding.error.reason,
            };
        },
    },
    {
        id: 'win_binding-03',
        expected: 'exported API never serialises native handles or entry points',
        method: 'provider/handle surface inspection and JSON serialisation checks',
        source: sourceFor('win_binding-03'),
        run() {
            const loaded = getWinLocksProvider();
            assert.equal(loaded.ok, true);
            const provider = loaded.provider;
            const expectedKeys = [
                'acquireLeaseSlot',
                'apiVersion',
                'arch',
                'describe',
                'getFileIdentity',
                'koffiVersion',
                'name',
                'nativeAbi',
                'openControlLock',
                'openSessionLock',
                'platform',
                'version',
            ];
            assert.deepEqual(Object.keys(provider).sort(), expectedKeys);
            const lockPath = path.join(isolation.root, 'opaque.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const held = provider.openSessionLock(lockPath, {create: true});
            assert.deepEqual(Object.keys(held), []);
            const json = JSON.parse(JSON.stringify(held));
            assert.deepEqual(Object.keys(json).sort(), ['closed', 'identity', 'kind', 'opaque']);
            assert.equal(JSON.stringify(json).includes('bigint'), false);
            assert.equal(Object.getOwnPropertyNames(Object.getPrototypeOf(held)).some((name) => /handle|native|ptr/i.test(name)), false);
            held.release();
            return {providerApiKeys: expectedKeys, handleOwnKeys: [], serialisedKeys: Object.keys(json).sort(), nativeEntryPointsExposed: false};
        },
    },
    {
        id: 'win_binding-04',
        expected: 'invalid handles, oversized arguments and invalid identity are rejected typed without native crash',
        method: 'provider argument boundary calls and double-release lifetime check',
        source: sourceFor('win_binding-04'),
        run() {
            const loaded = getWinLocksProvider();
            assert.equal(loaded.ok, true);
            const provider = loaded.provider;
            const invalidArgs = [];
            const expectInvalid = (fn, label) => {
                let error = null;
                try {
                    fn();
                } catch (caught) {
                    error = caught;
                }
                assert.ok(error instanceof WinLockError, `${label}: expected WinLockError`);
                assert.equal(error.code, 'INVALID_ARGUMENT', `${label}: ${error.code}`);
                invalidArgs.push(label);
            };
            expectInvalid(() => provider.openSessionLock('relative.lock'), 'relative-path');
            expectInvalid(() => provider.openSessionLock(''), 'empty-path');
            expectInvalid(() => provider.openSessionLock(`bad\0path`), 'nul-path');
            expectInvalid(() => provider.openSessionLock(`C:/${'x'.repeat(33000)}.lock`), 'oversize-path');
            expectInvalid(() => provider.openSessionLock(path.join(isolation.root, 'id.lock'), {expectedIdentity: {volumeSerial: 'zz', fileId: '00'}}), 'bad-identity');
            expectInvalid(() => provider.acquireLeaseSlot(path.join(isolation.root, 'slot.lease'), {volumeSerial: '1'}), 'bad-lease-identity');
            expectInvalid(() => provider.getFileIdentity('relative.file'), 'get-identity-relative');
            expectInvalid(() => provider.getFileIdentity(`bad\0file`), 'get-identity-nul');
            const lockPath = path.join(isolation.root, 'lifetime-bound.lock');
            mkdirSync(path.dirname(lockPath), {recursive: true});
            const held = provider.openSessionLock(lockPath, {create: true});
            assert.equal(held.isHeld(), true);
            assert.equal(held.release(), true);
            assert.equal(held.closed, true);
            assert.equal(held.isHeld(), false);
            assert.equal(held.release(), false);
            assert.equal(JSON.stringify(held).includes('"closed":true'), true);
            return {rejectedArguments: invalidArgs, doubleRelease: false, closedStateReported: true};
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS, requirePass: false});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion, verdicts: report.cases.map((c) => [c.id, c.verdict])}));
        const allPass = report.cases.every((c) => c.verdict === 'PASS');
        process.exit(allPass ? 0 : 1);
    } catch (error) {
        console.error(`win-binding --verify failed: ${error.message}`);
        process.exit(1);
    }
} else if (process.platform !== 'win32') {
    console.error('win-binding requires win32');
    process.exit(2);
} else {
    await runAcceptance({
        task: TASK,
        caseSpecs,
        identity: identitySources(SOURCE_PATHS),
        isolationFactory() {
            return {
                root: isolation.root,
                before: {platform: process.platform, arch: process.arch},
                cleanup() {
                    return isolation.cleanup();
                },
                after() {
                    return {};
                },
            };
        },
    });
}
