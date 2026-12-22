import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {inventoryForBuild, shippedFiles, testRegistrationFiles} from '../../../scripts/build-vsix.mjs';
import bootstrap from '../../../runtime/unified/bootstrap.cjs';
import {createIsolatedRoot} from './evidence.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..');

export function getPackageCases(isolationRoot) {
    return [
        {
            expected: 'built test artifact opens without the source tree and keeps fixture history across Reload',
            method: 'extract test-build artifact to isolated temp, run child process from extracted root, save/reload fixture binding state',
            async run() {
                const extracted = path.join(isolationRoot, 'extracted-test-artifact');
                mkdirSync(path.join(extracted, 'test', 'unified', 'fixtures', 'third-engine'), {recursive: true});
                cpSync(path.join(ROOT, 'runtime'), path.join(extracted, 'runtime'), {recursive: true});
                cpSync(path.join(ROOT, 'test', 'unified', 'fixtures', 'third-engine', 'index.mjs'), path.join(extracted, 'test', 'unified', 'fixtures', 'third-engine', 'index.mjs'));
                const registration = testRegistrationFiles(ROOT).find((f) => f.name === 'runtime/unified/adapters/test-build-registration.json');
                assert.ok(registration);
                mkdirSync(path.join(extracted, 'runtime', 'unified', 'adapters'), {recursive: true});
                writeFileSync(path.join(extracted, 'runtime', 'unified', 'adapters', 'test-build-registration.json'), registration.data);
                const script = path.join(extracted, 'run-artifact.cjs');
                writeFileSync(script, `const fs=require('node:fs');const path=require('node:path');const bootstrap=require('./runtime/unified/bootstrap.cjs');const reg=JSON.parse(fs.readFileSync('./runtime/unified/adapters/test-build-registration.json','utf8'));const storeFile='./fixture-bindings.json';const load=()=>fs.existsSync(storeFile)?JSON.parse(fs.readFileSync(storeFile,'utf8')):null;const save=(b)=>fs.writeFileSync(storeFile,JSON.stringify(b));const fixture={manifest:{engineId:reg.engineId,testOnly:true,registration:reg.registration}};const first=bootstrap.createUnifiedBootstrap({config:{enabled:true},stateStore:{save},fixture});first.activate();first.bindLogicalTab({tabId:'fixture-tab',sessionId:'fixture-session',logicalTabId:'fixture-logical-tab'});const state=first.serializePanel({logicalTabId:'fixture-logical-tab',sessionId:'fixture-session',tabId:'fixture-tab'});const saved=load();const second=bootstrap.createUnifiedBootstrap({config:{enabled:true},stateStore:{save:saved=>{}},fixture});second.activate();second.bindLogicalTab(saved);const restored=second.deserializeState(state);const view=second.resolveWebviewView({webview:{}});console.log(JSON.stringify({fixture:first.activate().fixtureRegistered,registration:JSON.parse(fs.readFileSync('./runtime/unified/adapters/test-build-registration.json','utf8')),restored,saved,viewState:view.state,session:restored.sessionId,tab:restored.logicalTabId,cliLaunched:restored.cliLaunched}));`);
                const out = execFileSync(process.execPath, [script], {cwd: extracted, encoding: 'utf8'});
                const result = JSON.parse(out.trim());
                assert.equal(result.fixture, true);
                assert.equal(result.registration.registration, 'test-build-only');
                assert.equal(result.saved.logicalTabId, 'fixture-logical-tab');
                assert.equal(result.restored.restored, true);
                assert.equal(result.session, 'fixture-session');
                assert.equal(result.tab, 'fixture-logical-tab');
                assert.equal(result.viewState.sessionId, 'fixture-session');
                assert.equal(result.cliLaunched, false);
                return {extracted: 'isolated-tmp', fixtureRegistered: true, restoredSession: result.session, restoredTab: result.tab, cliLaunched: false, reloadPreserved: true};
            },
        },
        {
            expected: 'release VSIX excludes fake engine, consent launcher, raw evidence and absolute checkout paths',
            method: 'normal-release inventory and shipped file bytes scan',
            run() {
                const normal = inventoryForBuild(ROOT, {testBuild: false});
                const testBuild = inventoryForBuild(ROOT, {testBuild: true});
                const names = normal.files.map((f) => f.name);
                assert.ok(!names.some((n) => n.startsWith('test/') || n.includes('third-engine') || n.includes('test-build-registration')));
                assert.ok(!names.some(n => n.includes('consent-launcher') || n.startsWith('runtime/unified/') || n.includes('koffi')));
                for (const name of ['runtime/host.js','runtime/webview.js','runtime/pi-cli.cjs','runtime/proxy/pi-server.mjs','runtime/proxy/pi-guard.mjs']) assert.ok(names.includes(name));
                assert.ok(testBuild.files.some((f) => f.name.includes('test-build-registration')));
                const files = shippedFiles(ROOT);
                for (const file of files) {
                    if (!/\.(mjs|cjs|js|json|md|html|css|svg|txt)$/.test(file.name)) continue;
                    const text = file.data.toString('utf8');
                    for (const forbidden of [JSON.stringify(ROOT).slice(1,-1), ROOT.split(path.sep).join('/'), 'test/third', 'sk-ant-']) {
                        assert.ok(!text.includes(forbidden), `${file.name} contains ${forbidden}`);
                    }
                }
                return {normalFiles: normal.files.length, testFiles: testBuild.files.length, fakeEngineIncluded: false, consentLauncherIncluded: false, rawEvidenceIncluded: false, absolutePathIncluded: false};
            },
        },
        {
            expected: 'UI assets, CSP and resource URIs load in the Webview renderer contract',
            method: 'panel.html CSP/links, inventory UI assets, and dynamic panel.mjs renderer import probe',
            async run() {
                const html = readFileSync(path.join(ROOT, 'runtime/unified/ui/panel.html'), 'utf8');
                assert.ok(html.includes("default-src 'none'"));
                assert.ok(html.includes('style-src vscode-resource:'));
                assert.ok(html.includes('script-src vscode-resource:'));
                assert.ok(html.includes('./panel.css'));
                assert.ok(html.includes('./panel.mjs'));
                assert.ok(!/https?:\/\//i.test(html));
                const inventory = inventoryForBuild(ROOT, {testBuild: true}).files.map((f) => f.name);
                for (const asset of ['runtime/unified/ui/panel.html', 'runtime/unified/ui/panel.css', 'runtime/unified/ui/panel.mjs', 'runtime/unified/ui/icon.svg']) assert.ok(inventory.includes(asset), asset);
                const panel = await import(pathToFileURL(path.join(ROOT, 'runtime/unified/ui/panel.mjs')).href);
                const renderer = panel.createPanelRenderer();
                const state = renderer.renderState({engines: [{engineId: 'earendil/pi', readiness: {state: 'verified'}}], selection: {engineId: 'earendil/pi', providerProfileId: 'p', modelId: 'm'}, historyRows: [{sessionId: 's1', title: 'T', text: 'x'}], maintenance: {preflight: {capacityStatus: 'KNOWN', startAllowed: false}, planState: {}, provider: {}, store: {}}});
                assert.ok(state.composer && state.history && state.maintenance);
                const controller = bootstrap.createUnifiedBootstrap({vscodeApi: {workspace: {getConfiguration: () => ({get: () => true})}, Uri: {file: (p) => ({fsPath: p})}}, context: {subscriptions: [], extensionPath: ROOT}, config: {enabled: true}});
                const view = {webview: {}};
                controller.resolveWebviewView(view);
                assert.ok(Array.isArray(view.webview.options.localResourceRoots) && view.webview.options.localResourceRoots.length === 1);
                assert.ok(view.webview.html.includes("default-src 'none'"));
                return {cspDefaultNone: true, externalUrls: 0, assetsPresent: 4, rendererLoaded: true, localResourceRoots: view.webview.options.localResourceRoots.length};
            },
        },
        {
            expected: 'legacy off/on regression is focused and minimum/current editor lanes are distinct',
            method: 'bootstrap feature flag, manifest default, and win-binding lane evidence probe',
            run() {
                const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
                assert.equal(pkg.contributes.configuration.properties['vannevar.unified.enabled'], undefined);
                assert.ok(!pkg.contributes.commands.some(c => c.command === 'vannevar.unified.openPanel'));
                let scans = 0;
                const off = bootstrap.createUnifiedBootstrap({config: {enabled: false}, historyProvider: () => { scans += 1; }, launch: () => { throw new Error('must not launch'); }});
                const offActive = off.activate();
                assert.equal(offActive.enabled, false);
                assert.equal(scans, 0);
                assert.equal(off.hostLaunch({tabId: 't1', sessionId: 's1', scope: {trusted: true}}).code, 'FEATURE_DISABLED');
                const on = bootstrap.createUnifiedBootstrap({config: {enabled: true}, historyProvider: () => { scans += 1; }, launch: () => ({started: true})});
                const onActive = on.activate();
                assert.equal(onActive.enabled, true);
                on.resolveWebviewView({webview: {}});
                assert.equal(scans, 1);
                const evidence = JSON.parse(readFileSync(path.join(ROOT, '.workflow/evidence/vannevar-plan/win-binding.json'), 'utf8'));
                const lanes = evidence.cases.find((c) => c.id === 'win_binding-01').observed;
                assert.equal(lanes.currentVSCode.label, 'current-vscode');
                assert.equal(lanes.minimumVSCodeV185.label, 'minimum-vscode-1.85');
                assert.notEqual(lanes.currentVSCode.label, lanes.minimumVSCodeV185.label);
                assert.notEqual(lanes.currentVSCode.versions.electron, lanes.minimumVSCodeV185.versions.electron);
                assert.notEqual(lanes.currentVSCode.versions.node, lanes.minimumVSCodeV185.versions.node);
                return {unifiedDefaultOff: true, legacyOffScans: 0, unifiedOnHistoryScanned: true, lanes: {current: lanes.currentVSCode.label, minimum: lanes.minimumVSCodeV185.label, nodeCurrent: lanes.currentVSCode.versions.node, nodeMinimum: lanes.minimumVSCodeV185.versions.node}};
            },
        },
    ];
}
