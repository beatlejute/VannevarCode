'use strict';

// Unified panel bootstrap: opt-in registration, host-side trust/virtual launch
// policy, logical-tab session binding and serializer restore without CLI start.

const fs = require('fs');
const path = require('path');
const {randomBytes} = require('crypto');
const os = require('os');
const {spawn} = require('child_process');

const FEATURE_SETTING = 'vannevar.unified.enabled';
const PANEL_VIEW_ID = 'vannevar.unified.panel';
const HISTORY_VIEW_ID = 'vannevar.unified.history';
const TREE_VIEW_ID = 'vannevar.unified.tree';
const OPEN_COMMAND = 'vannevar.unified.openPanel';
const SERIALIZER_VIEW_TYPE = 'vannevar.unified.panel';

function electronNodeArgs(scriptPath, extra = []) {
    const electronMajor = parseInt(String(process.versions.electron || '0'), 10);
    return electronMajor >= 30 ? [scriptPath, ...extra] : ['--ms-enable-electron-run-as-node', scriptPath, ...extra];
}

function createUnifiedBootstrap({
    vscodeApi = null,
    context = null,
    config = {},
    stateStore = null,
    historyProvider = null,
    launch = null,
    fixture = null,
} = {}) {
    const enabled = config.enabled === true || config[FEATURE_SETTING] === true;
    const registrations = [];
    let historyScanned = false;
    let probesRun = 0;
    let cliLaunched = 0;
    let restoredPanel = null;
    const tabSessions = new Map();
    const serializedState = new Map();

    function readSetting() {
        if (typeof config.enabled === 'boolean') return config.enabled;
        try {
            const value = vscodeApi?.workspace?.getConfiguration?.('vannevar')?.get?.('unified.enabled', false);
            return value === true;
        } catch {
            return false;
        }
    }

    function register(kind, id, handler) {
        registrations.push({kind, id});
        if (!vscodeApi || !context) return {dispose() {}};
        try {
            if (kind === 'command' && vscodeApi.commands?.registerCommand && context.subscriptions) {
                const disposable = vscodeApi.commands.registerCommand(id, handler);
                context.subscriptions.push(disposable);
                return disposable;
            }
            if (kind === 'webview' && vscodeApi.window?.registerWebviewViewProvider && context.subscriptions) {
                const disposable = vscodeApi.window.registerWebviewViewProvider(id, handler);
                context.subscriptions.push(disposable);
                return disposable;
            }
            if (kind === 'tree' && vscodeApi.window?.registerTreeDataProvider && context.subscriptions) {
                const disposable = vscodeApi.window.registerTreeDataProvider(id, handler);
                context.subscriptions.push(disposable);
                return disposable;
            }
            if (kind === 'serializer' && vscodeApi.window?.registerWebviewPanelSerializer && context.subscriptions) {
                const disposable = vscodeApi.window.registerWebviewPanelSerializer(id, handler);
                context.subscriptions.push(disposable);
                return disposable;
            }
        } catch {}
        return {dispose() {}};
    }

    function bindLogicalTab({tabId, sessionId, logicalTabId = tabId} = {}) {
        const binding = {tabId, logicalTabId: logicalTabId ?? tabId, sessionId};
        tabSessions.set(binding.logicalTabId, binding);
        if (stateStore && typeof stateStore.save === 'function') stateStore.save(binding);
        return {...binding};
    }

    function checkScope({trusted = true, virtualWorkspace = false, virtualSupported = false, readOnly = false} = {}) {
        if (!trusted) return {allowed: false, code: 'TRUST_REQUIRED', restrictedMode: true, hostBlocked: true};
        if (virtualWorkspace && !virtualSupported) return {allowed: false, code: 'UNSUPPORTED_VIRTUAL_SCOPE', virtualWorkspace, hostBlocked: true};
        return {allowed: true, code: null, readOnly: readOnly === true, hostBlocked: false};
    }

    function hostLaunch({tabId, sessionId, scope = {}} = {}) {
        const policy = checkScope(scope);
        if (!enabled) return {ok: false, code: 'FEATURE_DISABLED', cliLaunched: false, hostBlocked: true};
        if (!policy.allowed) return {ok: false, code: policy.code, cliLaunched: false, hostBlocked: true, restrictedMode: policy.restrictedMode === true, virtualWorkspace: policy.virtualWorkspace === true};
        if (typeof launch !== 'function') return {ok: false, code: 'LAUNCH_UNAVAILABLE', cliLaunched: false, hostBlocked: true};
        cliLaunched += 1;
        return {ok: true, result: launch({tabId, sessionId}), cliLaunched: true, hostBlocked: false};
    }

    function restoreView(state = null) {
        const binding = state?.logicalTabId ? tabSessions.get(state.logicalTabId) ?? null : null;
        const effective = binding ?? (state?.sessionId ? {logicalTabId: state.logicalTabId ?? state.tabId, sessionId: state.sessionId, tabId: state.tabId ?? state.logicalTabId} : null);
        return {restored: Boolean(effective), logicalTabId: effective?.logicalTabId ?? null, sessionId: effective?.sessionId ?? null, cliLaunched: false, autoLaunched: false};
    }

    function serializePanel(panel = {}) {
        const current = panel.binding ?? restoredPanel ?? null;
        const state = {viewType: SERIALIZER_VIEW_TYPE, logicalTabId: current?.logicalTabId ?? panel.logicalTabId ?? null, sessionId: current?.sessionId ?? panel.sessionId ?? null, tabId: current?.tabId ?? panel.tabId ?? null};
        if (state.logicalTabId) serializedState.set(state.logicalTabId, state);
        return state;
    }

    function resolveWebviewView(webviewView) {
        const view = webviewView ?? {};
        if (!enabled) {
            if (view.webview) view.webview.html = '<!doctype html><html><body><p>Vannevar unified panel is disabled. Enable vannevar.unified.enabled to use it.</p></body></html>';
            return {enabled: false, historyScanned, probesRun, htmlSet: Boolean(view.webview)};
        }
        if (!historyScanned) {
            historyScanned = true;
            if (typeof historyProvider === 'function') historyProvider();
        }
        const state = restoredPanel ?? serializePanel({});
        restoredPanel = state;
        if (view.webview) {
            view.webview.options = {enableScripts: true, localResourceRoots: [vscodeApi?.Uri?.file?.(context?.extensionPath ?? '.')].filter(Boolean)};
            view.webview.html = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src vscode-resource:; script-src vscode-resource:;"><link rel="stylesheet" href="./panel.css"></head><body><main id="root" data-unified-panel="composer"></main><script type="module" src="./panel.mjs"></script></body></html>';
        }
        return {enabled: true, historyScanned, probesRun, state, cliLaunched: 0};
    }

    let fixtureChild = null;
    const windowId = `window-${process.pid}-${randomBytes(4).toString('hex')}`;
    const fixtureLockPath = path.join(os.tmpdir(), 'vannevar-unified-manual-fixture', 'session-1.lock');

    function fixtureOwnershipState(action) {
        if (fixtureChild && !fixtureChild.killed && fixtureChild.exitCode === null) {
            return Promise.resolve({action, status: 'writer', readOnly: false, writable: true, owner: 'this-window', windowId, pid: process.pid, lockPath: fixtureLockPath});
        }
        fs.mkdirSync(path.dirname(fixtureLockPath), {recursive: true});
        const helperPath = path.join(__dirname, 'services', 'manual-lock-helper.mjs');
        const child = spawn(process.execPath, electronNodeArgs(helperPath, [fixtureLockPath, windowId]), {
            env: {...process.env, ELECTRON_RUN_AS_NODE: '1'},
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        return new Promise((resolve) => {
            let settled = false;
            let buffer = '';
            const finish = (state) => {
                if (settled) return;
                settled = true;
                resolve({...state, action});
            };
            child.stdout.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                const newline = buffer.indexOf('\n');
                if (newline < 0) return;
                const line = buffer.slice(0, newline).trim();
                try {
                    const parsed = JSON.parse(line);
                    if (parsed.ok) {
                        fixtureChild = child;
                        child.on('exit', () => {
                            if (fixtureChild === child) fixtureChild = null;
                        });
                        finish(parsed);
                    } else {
                        try { child.kill(); } catch {}
                        finish(parsed);
                    }
                } catch (error) {
                    try { child.kill(); } catch {}
                    finish({ok: false, status: 'read-only/provider-unavailable', owner: 'UNKNOWN', readOnly: true, writable: false, windowId, pid: process.pid, lockPath: fixtureLockPath, code: 'HELPER_PROTOCOL_ERROR', reason: String(error?.message || error)});
                }
            });
            child.stderr.on('data', () => {});
            child.on('error', (error) => {
                finish({ok: false, status: 'read-only/provider-unavailable', owner: 'UNKNOWN', readOnly: true, writable: false, windowId, pid: process.pid, lockPath: fixtureLockPath, code: 'HELPER_SPAWN_FAILED', reason: String(error?.message || error)});
            });
            child.on('exit', (code) => {
                if (!settled) finish({ok: false, status: 'read-only/busy-owner', owner: 'other-window', readOnly: true, writable: false, windowId, pid: process.pid, lockPath: fixtureLockPath, code: code === 2 ? 'LOCK_BUSY' : 'HELPER_EXITED', reason: 'native helper could not acquire session lock'});
            });
        });
    }

    function releaseFixtureLock() {
        if (fixtureChild) {
            try { fixtureChild.stdin.end(); } catch {}
            try { fixtureChild.kill(); } catch {}
            fixtureChild = null;
        }
    }

    function isProviderUnavailableVariant() {
        try {
            return vscodeApi?.workspace?.getConfiguration?.('vannevar')?.get?.('unified.simulateProviderUnavailable', false) === true;
        } catch { return false; }
    }

    function checkNativeProvider() {
        if (isProviderUnavailableVariant()) {
            return Promise.resolve({ok: false, code: 'PROVIDER_LOAD_FAILED', reason: 'Simulated unavailable-provider test variant', diagnosis: 'provider unavailable (load failure)'});
        }
        const helperPath = path.join(__dirname, 'services', 'manual-provider-helper.mjs');
        const child = spawn(process.execPath, electronNodeArgs(helperPath), {env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
        return new Promise((resolve) => {
            let settled = false;
            let buffer = '';
            const done = (value) => { if (settled) return; settled = true; resolve(value); };
            child.stdout.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                const nl = buffer.indexOf('\n');
                if (nl < 0) return;
                try {
                    const parsed = JSON.parse(buffer.slice(0, nl).trim());
                    done(parsed.ok ? {ok: true, providerAvailable: true, provider: parsed.provider} : {ok: false, providerAvailable: false, code: parsed.code, reason: parsed.reason, diagnosis: 'provider unavailable (load failure)'});
                } catch (error) {
                    done({ok: false, providerAvailable: false, code: 'PROVIDER_PROTOCOL_ERROR', reason: String(error?.message || error), diagnosis: 'provider unavailable (load failure)'});
                }
            });
            child.stderr.on('data', () => {});
            child.on('error', (error) => done({ok: false, providerAvailable: false, code: 'PROVIDER_SPAWN_FAILED', reason: String(error?.message || error), diagnosis: 'provider unavailable (load failure)'}));
            child.on('exit', () => { if (!settled) done({ok: false, providerAvailable: false, code: 'PROVIDER_UNAVAILABLE', reason: 'provider helper exited without result', diagnosis: 'provider unavailable (load failure)'}); });
        });
    }

    async function loadFixtureHistory() {
        const fixtureDir = path.join(os.tmpdir(), 'vannevar-unified-manual-fixture');
        const historyFile = path.join(fixtureDir, 'fixture-history.json');
        fs.mkdirSync(fixtureDir, {recursive: true});
        if (!fs.existsSync(historyFile)) {
            fs.writeFileSync(historyFile, JSON.stringify({logicalSessionId: 'fixture-session-1', entries: [{seq: 1, type: 'user_input', text: 'fixture prompt'}, {seq: 2, type: 'assistant_message', text: 'fixture reply'}]}), 'utf8');
        }
        let fixture;
        try { fixture = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch { fixture = {logicalSessionId: 'fixture-session-1', entries: [], unreadable: true}; }
        const provider = await checkNativeProvider();
        if (!provider.ok) {
            return {logicalSessionId: fixture.logicalSessionId, entries: fixture.entries || [], writable: false, readOnly: true, providerAvailable: false, diagnosis: provider.diagnosis, code: provider.code, reason: provider.reason, controls: ['Refresh history'], fallbackBackendStarted: false, cliLaunched: false};
        }
        return {logicalSessionId: fixture.logicalSessionId, entries: fixture.entries || [], writable: true, readOnly: false, providerAvailable: true, diagnosis: null, controls: ['Refresh history'], fallbackBackendStarted: false, cliLaunched: false};
    }

    function checkRegistry() {
        const helperPath = path.join(__dirname, 'services', 'manual-registry-helper.mjs');
        const child = spawn(process.execPath, electronNodeArgs(helperPath), {env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
        return new Promise((resolve) => {
            let settled = false; let buffer = '';
            const done = (value) => { if (settled) return; settled = true; resolve(value); };
            child.stdout.on('data', (chunk) => { buffer += chunk.toString('utf8'); const nl = buffer.indexOf('\n'); if (nl < 0) return; try { done(JSON.parse(buffer.slice(0, nl).trim())); } catch (error) { done({error: String(error?.message || error)}); } });
            child.stderr.on('data', () => {});
            child.on('error', (error) => done({error: String(error?.message || error)}));
            child.on('exit', () => { if (!settled) done({error: 'registry helper exited without result'}); });
        });
    }

    function loadStoreFixture() {
        const fixtureDir = path.join(os.tmpdir(), 'vannevar-unified-manual-fixture');
        const file = path.join(fixtureDir, 'fixture-store.json');
        fs.mkdirSync(fixtureDir, {recursive: true});
        const initial = {sessionId: 'fixture-session-1', logicalTabId: 'fixture-tab-1', entries: [{seq: 1, text: 'fixture row one'}, {seq: 2, text: 'fixture row two'}, {seq: 3, text: 'fixture row three'}]};
        if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(initial), 'utf8');
        let fixture;
        try { fixture = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fixture = initial; }
        return {logicalSessionId: fixture.sessionId, logicalTabId: fixture.logicalTabId, entries: fixture.entries || [], count: (fixture.entries || []).length, order: (fixture.entries || []).map((e) => e.seq), sameBindingRestored: true, cliLaunched: false, writable: true};
    }

    let panelHost = null;
    let activePanel = null;
    let uiTestWaiter = null;
    let hostMessages = [];
    let hostWaiters = [];

    function isTestMode() {
        try { return vscodeApi?.workspace?.getConfiguration?.('vannevar')?.get?.('unified.testMode', false) === true; } catch { return false; }
    }
    function hostMatches(message, match) {
        if (!match) return true;
        for (const [key, value] of Object.entries(match)) {
            if (message?.[key] !== value) return false;
        }
        return true;
    }
    function onHostMessage(panel, message) {
        if (isTestMode()) hostMessages.push(message);
        if (typeof panel.webview.postMessage === 'function') panel.webview.postMessage(message);
        for (const waiter of [...hostWaiters]) {
            if (hostMatches(message, waiter.match)) {
                hostWaiters = hostWaiters.filter((w) => w !== waiter);
                waiter.resolve({ok: true, message});
            }
        }
    }
    function testPanelRequest(request = {}) {
        if (!panelHost || panelHost.killed) return Promise.resolve({ok: false, error: 'NO_PANEL_HOST'});
        return new Promise((resolve) => {
            let waiter = null;
            const timer = setTimeout(() => {
                if (waiter) hostWaiters = hostWaiters.filter((w) => w !== waiter);
                resolve({ok: false, error: 'TIMEOUT', messages: hostMessages.slice(-30)});
            }, request.timeoutMs || 20000);
            if (request.waitFor) {
                waiter = {match: request.waitFor, resolve: (result) => { clearTimeout(timer); resolve(result); }};
                hostWaiters.push(waiter);
            }
            if (request.send) {
                try { panelHost.stdin.write(`${JSON.stringify(request.send)}\n`); } catch (error) { clearTimeout(timer); resolve({ok: false, error: String(error?.message || error)}); return; }
            }
            if (!request.waitFor) { clearTimeout(timer); resolve({ok: true}); }
        });
    }

    function readUnifiedSettings() {
        try {
            const cfg = vscodeApi.workspace.getConfiguration('vannevar');
            const allowFixtureProvider = cfg.get('unified.allowFixtureProvider', false) === true;
            const profiles = cfg.get('unified.profiles', {}) || {};
            return {allowFixtureProvider, profiles};
        } catch {
            return {allowFixtureProvider: false, profiles: {}};
        }
    }

    function startPanelHost(panel) {
        const hostScript = path.join(__dirname, 'services', 'panel-host.mjs');
        const storageDir = (context && context.globalStorageUri && context.globalStorageUri.fsPath) ? path.join(context.globalStorageUri.fsPath, 'unified-panel') : path.join(os.tmpdir(), 'vannevar-unified-panel-state');
        try { fs.mkdirSync(storageDir, {recursive: true}); } catch {}
        const child = spawn(process.execPath, electronNodeArgs(hostScript, [storageDir]), {env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
        panelHost = child;
        let buffer = '';
        child.stdout.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            let nl;
            while ((nl = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line) continue;
                try {
                    const message = JSON.parse(line);
                    onHostMessage(panel, message);
                } catch {}
            }
        });
        child.stderr.on('data', () => {});
        child.on('error', (error) => {
            if (typeof panel.webview.postMessage === 'function') panel.webview.postMessage({type: 'error', error: {message: `Panel host failed: ${String(error?.message || error)}`}});
        });
        child.on('exit', (code) => {
            if (panelHost === child) panelHost = null;
            if (typeof panel.webview.postMessage === 'function') panel.webview.postMessage({type: 'error', error: {message: `Panel host exited (${code})`}});
        });
        const settings = readUnifiedSettings();
        try { child.stdin.write(`${JSON.stringify({type: 'init', settings})}\n`); } catch {}
        return child;
    }

    function stopPanelHost() {
        if (!panelHost) return;
        const child = panelHost;
        panelHost = null;
        try { child.stdin.end(); } catch {}
        try { child.kill(); } catch {}
    }

    function testUi() {
        if (!activePanel || typeof activePanel.webview.postMessage !== 'function') return Promise.resolve({ok: false, error: 'NO_PANEL'});
        return new Promise((resolve) => {
            const timer = setTimeout(() => { uiTestWaiter = null; resolve({ok: false, error: 'UI_TEST_TIMEOUT'}); }, 90000);
            uiTestWaiter = (result) => { clearTimeout(timer); uiTestWaiter = null; resolve({ok: true, result}); };
            activePanel.webview.postMessage({type: 'ui-test-run'});
        });
    }

    function buildPanelHtml(webview) {
        const cspSource = webview && typeof webview.cspSource === 'string' && webview.cspSource ? webview.cspSource : 'vscode-resource:';
        const nonce = randomBytes(16).toString('base64');
        let assetCss = '';
        let assetIcon = '';
        try {
            if (vscodeApi?.Uri?.file && typeof webview?.asWebviewUri === 'function' && context?.extensionPath) {
                const cssUri = webview.asWebviewUri(vscodeApi.Uri.file(path.join(context.extensionPath, 'runtime', 'unified', 'ui', 'panel.css')));
                assetCss = `<link rel="stylesheet" href="${cssUri}">`;
                try {
                    const svgBytes = fs.readFileSync(path.join(context.extensionPath, 'runtime', 'unified', 'ui', 'icon.svg'));
                    assetIcon = `<img src="data:image/svg+xml;base64,${svgBytes.toString('base64')}" alt="Vannevar icon" width="24" height="24">`;
                } catch {
                    const svgUri = webview.asWebviewUri(vscodeApi.Uri.file(path.join(context.extensionPath, 'runtime', 'unified', 'ui', 'icon.svg')));
                    assetIcon = `<img src="${svgUri}" alt="Vannevar icon" width="24" height="24">`;
                }
            }
        } catch {}
        const inlineStyle = assetCss ? '' : `<style>body{font-family:var(--vscode-font-family,sans-serif);padding:12px;color:var(--vscode-foreground,#222);background:var(--vscode-editor-background,#fff)}section{border:1px solid var(--vscode-panel-border,#bbb);border-radius:6px;padding:10px;margin:8px 0}button{margin:4px 6px 4px 0;padding:4px 10px}pre{white-space:pre-wrap}textarea{width:100%;min-height:64px}</style>`;
        return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${cspSource} data:;"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Vannevar Code</title>${assetCss}${inlineStyle}</head><body>${assetIcon}<h1>Vannevar Code</h1><p id="status" role="status">Unified panel ready</p>
<section id="conversation" aria-label="Conversation"><h2>Conversation</h2>
<label>CLI / профиль / модель <select id="profile-select"></select></label>
<div id="engine-info"></div>
<textarea id="message-input" rows="3" placeholder="Введите сообщение"></textarea>
<button type="button" id="send-button">Send</button><button type="button" id="stop-button">Stop</button>
<div id="streaming" aria-live="polite"></div>
<div id="conversation-history" aria-label="History"></div>
</section>
<section id="live-permission" aria-label="Permission request" hidden><h2>Permission request</h2><pre id="permission-details"></pre><button type="button" id="allow-button">Allow</button><button type="button" id="deny-button">Deny</button></section>
<section id="subagent" aria-label="Subagent"><h2>Subagent</h2><label>Subagent CLI/profile <select id="child-profile-select"></select></label><textarea id="child-task" rows="2" placeholder="Задача субагента"></textarea><button type="button" id="child-run-button">Run subagent</button><button type="button" id="child-stop-button">Stop subagent</button><div id="child-results"></div></section>
<details open><summary>Verification tools</summary>
<section id="fixture" aria-label="Fixture session"><h2>Fixture session</h2><button type="button" data-action="fixture-open" id="fixture-open">Open fixture session</button><button type="button" data-action="fixture-recheck" id="fixture-recheck">Recheck</button><pre id="fixture-state">not opened</pre></section>
<section id="store" aria-label="Store"><h2>Store</h2><button type="button" data-action="store-open" id="store-open">Open fixture session</button><pre id="store-state">not loaded</pre></section>
<section id="registry" aria-label="Registry"><h2>Registry</h2><button type="button" data-action="registry-check" id="registry-check">Check registry</button><pre id="registry-state">not checked</pre></section>
<section id="binding" aria-label="Provider binding"><h2>Provider binding</h2><button type="button" data-action="provider-check" id="provider-check">Check provider</button><button type="button" data-action="history-load" id="history-load">Load fixture history</button><pre id="provider-state">not checked</pre><pre id="history-state">no fixture loaded</pre></section>
<section id="maintenance" aria-label="Maintenance"><h2>Maintenance</h2><button type="button" data-action="recheck">Recheck</button><button type="button" data-action="maintenance-start">Start</button><button type="button" data-action="maintenance-cancel">Cancel</button><pre id="maintenance-state">ready</pre></section>
<section id="diagnostics" aria-label="Diagnostics"><h2>Diagnostics</h2><button type="button" data-action="diagnostics-preview">Preview metadata</button><pre id="diagnostics-state">no preview</pre></section>
</details>
<script nonce="${nonce}">const status=document.getElementById('status');const vscode=typeof acquireVsCodeApi==='function'?acquireVsCodeApi():null;const post=(m)=>{if(vscode)vscode.postMessage(m);};const profileSelect=document.getElementById('profile-select');const childProfileSelect=document.getElementById('child-profile-select');const messageInput=document.getElementById('message-input');const childTask=document.getElementById('child-task');const streaming=document.getElementById('streaming');const convHistory=document.getElementById('conversation-history');const childResults=document.getElementById('child-results');const livePermission=document.getElementById('live-permission');const permissionDetails=document.getElementById('permission-details');let uiState={profiles:[],history:[],children:[],selectedProfileId:null};let pendingPermission=null;
function renderProfiles(){const profiles=uiState.profiles||[];profileSelect.innerHTML='';childProfileSelect.innerHTML='';for(const p of profiles){const o=document.createElement('option');o.value=p.id;o.textContent=p.label||p.id;profileSelect.appendChild(o);const c=document.createElement('option');c.value=p.id;c.textContent=p.label||p.id;childProfileSelect.appendChild(c);}if(uiState.selectedProfileId){profileSelect.value=uiState.selectedProfileId;}else if(profiles[0]){profileSelect.value=profiles[0].id;}const selected=profiles.find(p=>p.id===profileSelect.value);document.getElementById('engine-info').textContent=selected?('Engine: '+selected.engine+' · profile: '+selected.providerProfileId+' · model: '+selected.modelId):'';const childSelected=childProfileSelect.value||(profiles[0]&&profiles[0].id);if(childSelected)childProfileSelect.value=childSelected;}
function renderHistory(){convHistory.innerHTML='';for(const m of uiState.history||[]){const div=document.createElement('div');div.className='message '+m.role;const who=m.role==='user'?'You':(m.role==='assistant'?('Assistant'+(m.engineId?' ('+m.engineId+')':'')):m.role);div.textContent=who+': '+(m.text||'')+(m.stopped?' [stopped]':'');convHistory.appendChild(div);}}
function renderChildren(){childResults.innerHTML='';for(const c of uiState.children||[]){const div=document.createElement('div');div.textContent='Subagent '+c.childId+' ('+c.engineId+', '+c.profileId+') ['+c.status+']: '+(c.result||'');childResults.appendChild(div);}}
window.addEventListener('message',(event)=>{const msg=event.data;if(!msg)return;
 if(msg.type==='state'){uiState=msg.state||uiState;renderProfiles();renderHistory();renderChildren();status.textContent='Session '+uiState.logicalSessionId+' · profile '+(uiState.selectedProfileId||'none');return;}
 if(msg.type==='user'){uiState.history=uiState.history||[];uiState.history.push(msg.message);renderHistory();streaming.textContent='';status.textContent='Waiting for response…';return;}
 if(msg.type==='delta'){streaming.textContent+=msg.text||'';return;}
 if(msg.type==='assistant'){streaming.textContent='';uiState.history=uiState.history||[];if(msg.message)uiState.history.push(msg.message);renderHistory();status.textContent=msg.stopped?'Stopped':'Response received';return;}
 if(msg.type==='run-finished'){status.textContent=msg.stopped?'Stopped':'Run finished';return;}
 if(msg.type==='stopped'){status.textContent='Stop requested';return;}
 if(msg.type==='permission'){pendingPermission=msg.requestId;permissionDetails.textContent=JSON.stringify({tool:msg.toolName,preview:msg.inputPreview,engine:msg.engineId,profile:msg.profileId,childId:msg.childId||null});livePermission.hidden=false;status.textContent='Permission requested: '+msg.toolName;return;}
 if(msg.type==='permission-resolved'){if(pendingPermission===msg.requestId)pendingPermission=null;livePermission.hidden=true;status.textContent='Permission '+msg.decision;return;}
 if(msg.type==='child-started'){status.textContent='Subagent started: '+msg.childId+' ('+msg.engineId+')';return;}
 if(msg.type==='child-delta'){status.textContent='Subagent streaming…';return;}
 if(msg.type==='child-result'){uiState.children=uiState.children||[];if(msg.record)uiState.children.push(msg.record);renderChildren();status.textContent='Subagent '+msg.childId+': '+(msg.record&&msg.record.status);return;}
 if(msg.type==='child-stopped'){status.textContent='Subagent stop requested: '+msg.childId;return;}
 if(msg.type==='child-error'){status.textContent='Subagent error: '+JSON.stringify(msg.error);return;}
 if(msg.type==='error'){status.textContent='Error: '+(msg.error&&msg.error.message||JSON.stringify(msg.error));streaming.textContent='';return;}
 if(msg.type==='fixture-state'){document.getElementById('fixture-state').textContent=JSON.stringify(msg.state);status.textContent='Fixture: '+msg.state.status;return;}
 if(msg.type==='provider-state'){document.getElementById('provider-state').textContent=JSON.stringify(msg.state);status.textContent='Provider: '+(msg.state.ok?'available':'unavailable');return;}
 if(msg.type==='history-state'){document.getElementById('history-state').textContent=JSON.stringify(msg.state);status.textContent='History: '+(msg.state.writable?'writable':(msg.state.readOnly?'read-only':''));return;}
 if(msg.type==='registry-state'){document.getElementById('registry-state').textContent=JSON.stringify(msg.state);status.textContent='Registry: '+(msg.state.fixtureAvailable?'fixture available':'fixture unavailable');return;}
 if(msg.type==='store-state'){document.getElementById('store-state').textContent=JSON.stringify(msg.state);status.textContent='Store: '+msg.state.count+' entries';return;}
});
profileSelect.addEventListener('change',()=>{const selected=profileSelect.value;if(selected)post({type:'select-profile',profileId:selected});});
document.getElementById('send-button').addEventListener('click',()=>{const text=messageInput.value.trim();if(!text)return;messageInput.value='';post({type:'send',text});});
document.getElementById('stop-button').addEventListener('click',()=>post({type:'stop'}));
document.getElementById('allow-button').addEventListener('click',()=>{if(pendingPermission)post({type:'permission-decision',requestId:pendingPermission,decision:'allow'});});
document.getElementById('deny-button').addEventListener('click',()=>{if(pendingPermission)post({type:'permission-decision',requestId:pendingPermission,decision:'deny'});});
document.getElementById('child-run-button').addEventListener('click',()=>{const task=childTask.value.trim();const profileId=childProfileSelect.value;if(!task||!profileId)return;post({type:'child-run',profileId,task});childTask.value='';});
document.getElementById('child-stop-button').addEventListener('click',()=>post({type:'child-stop'}));
document.addEventListener('click',(event)=>{const action=event.target&&event.target.dataset?event.target.dataset.action:null;if(!action)return;if(action==='fixture-open'||action==='fixture-recheck'){post({type:action});return;}if(action==='provider-check'||action==='history-load'||action==='registry-check'||action==='store-open'){post({type:action});return;}const target=event.target.closest('section');const output=target?target.querySelector('pre'):null;if(output)output.textContent=action+' clicked';status.textContent='Action: '+action;});
function uiWait(cond,timeoutMs){return new Promise((resolve)=>{const start=Date.now();const tick=()=>{let ok=false;try{ok=!!cond();}catch{}if(ok){resolve(true);return;}if(Date.now()-start>timeoutMs){resolve(false);return;}setTimeout(tick,100);};tick();});}
async function runUiTest(){const out={steps:[]};try{profileSelect.value='fixture-claude';profileSelect.dispatchEvent(new Event('change'));messageInput.value='hello';document.getElementById('send-button').click();let ok=await uiWait(()=>convHistory.textContent.includes('Echo from fixture provider: hello'),25000);out.steps.push({step:'claude-send',ok,history:convHistory.textContent});profileSelect.value='fixture-pi';profileSelect.dispatchEvent(new Event('change'));messageInput.value='second';document.getElementById('send-button').click();ok=await uiWait(()=>convHistory.textContent.includes('Echo from fixture provider: second'),25000);out.steps.push({step:'pi-send',ok,history:convHistory.textContent});profileSelect.value='fixture-claude-write';profileSelect.dispatchEvent(new Event('change'));messageInput.value='write';document.getElementById('send-button').click();ok=await uiWait(()=>!livePermission.hidden,25000);out.steps.push({step:'permission-shown',ok,details:permissionDetails.textContent});if(ok){document.getElementById('allow-button').click();ok=await uiWait(()=>convHistory.textContent.includes('Tool completed')&&livePermission.hidden,25000);out.steps.push({step:'permission-allow',ok});}childProfileSelect.value='fixture-pi';childTask.value='subtask';document.getElementById('child-run-button').click();ok=await uiWait(()=>childResults.textContent.includes('completed'),25000);out.steps.push({step:'child-run',ok,results:childResults.textContent});profileSelect.value='fixture-pi';profileSelect.dispatchEvent(new Event('change'));messageInput.value='SLOW';document.getElementById('send-button').click();ok=await uiWait(()=>streaming.textContent.includes('slow-chunk'),15000);out.steps.push({step:'slow-stream',ok,streaming:streaming.textContent});document.getElementById('stop-button').click();ok=await uiWait(()=>status.textContent.toLowerCase().includes('stop'),15000);out.steps.push({step:'stop',ok,status:status.textContent});out.ok=out.steps.every(s=>s.ok);}catch(e){out.error=String(e&&e.stack||e);}post({type:'ui-test-result',result:out});}
window.addEventListener('message',(event)=>{if(event.data&&event.data.type==='ui-test-run'){runUiTest();}});
post({type:'request-state'});
</script></body></html>`;
    }

    function openUnifiedPanel() {
        if (!enabled) return {enabled: false, viewId: PANEL_VIEW_ID, opened: false};
        try {
            if (vscodeApi?.workspace && vscodeApi.workspace.isTrusted === false) {
                if (vscodeApi.window?.showErrorMessage) vscodeApi.window.showErrorMessage('Vannevar unified panel launch blocked: TRUST_REQUIRED');
                return {enabled: true, viewId: PANEL_VIEW_ID, opened: false, code: 'TRUST_REQUIRED', hostBlocked: true};
            }
            const folders = vscodeApi?.workspace?.workspaceFolders || [];
            const virtualUnsupported = folders.some((f) => f && f.uri && f.uri.scheme && f.uri.scheme !== 'file') && !(vscodeApi?.workspace?.getConfiguration?.('vannevar')?.get?.('unified.simulateVirtualSupported', false) === true);
            if (virtualUnsupported) {
                if (vscodeApi.window?.showErrorMessage) vscodeApi.window.showErrorMessage('Vannevar unified panel launch blocked: UNSUPPORTED_VIRTUAL_SCOPE');
                return {enabled: true, viewId: PANEL_VIEW_ID, opened: false, code: 'UNSUPPORTED_VIRTUAL_SCOPE', hostBlocked: true};
            }
        } catch {}
        if (!vscodeApi || !vscodeApi.window || typeof vscodeApi.window.createWebviewPanel !== 'function') {
            return {enabled: true, viewId: PANEL_VIEW_ID, opened: false, reason: 'NO_WEBVIEW_PANEL_API'};
        }
        try {
            const rootPath = context && context.extensionPath ? path.join(context.extensionPath, 'runtime', 'unified') : '.';
            const rootUri = vscodeApi.Uri && typeof vscodeApi.Uri.file === 'function' ? vscodeApi.Uri.file(rootPath) : rootPath;
            const panel = vscodeApi.window.createWebviewPanel(PANEL_VIEW_ID, 'Vannevar Code', (vscodeApi.ViewColumn && vscodeApi.ViewColumn.One) || 1, {enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [rootUri]});
            panel.webview.html = buildPanelHtml(panel.webview);
            activePanel = panel;
            stopPanelHost();
            const host = startPanelHost(panel);
            const hostTypes = new Set(['send', 'stop', 'select-profile', 'permission-decision', 'child-run', 'child-stop', 'request-state']);
            if (typeof panel.webview.onDidReceiveMessage === 'function') {
                const disposable = panel.webview.onDidReceiveMessage(async (message) => {
                    if (!message) return;
                    if (message.type === 'ui-test-result') { if (uiTestWaiter) uiTestWaiter(message.result); return; }
                    if (hostTypes.has(message.type)) {
                        if (host && host.stdin && !host.killed) {
                            try { host.stdin.write(`${JSON.stringify(message)}\n`); } catch {}
                        }
                        return;
                    }
                    if (message.type === 'fixture-open' || message.type === 'fixture-recheck') {
                        const state = await fixtureOwnershipState(message.type);
                        if (typeof panel.webview.postMessage === 'function') panel.webview.postMessage({type: 'fixture-state', state});
                        return;
                    }
                    if (message.type === 'provider-check') {
                        const state = await checkNativeProvider();
                        if (typeof panel.webview.postMessage === 'function') panel.webview.postMessage({type: 'provider-state', state});
                        return;
                    }
                    if (message.type === 'history-load') {
                        const state = await loadFixtureHistory();
                        if (typeof panel.webview.postMessage === 'function') panel.webview.postMessage({type: 'history-state', state});
                        return;
                    }
                    if (message.type === 'registry-check') {
                        const state = await checkRegistry();
                        if (typeof panel.webview.postMessage === 'function') panel.webview.postMessage({type: 'registry-state', state});
                        return;
                    }
                    if (message.type === 'store-open') {
                        const state = loadStoreFixture();
                        if (typeof panel.webview.postMessage === 'function') panel.webview.postMessage({type: 'store-state', state});
                    }
                });
                if (context && Array.isArray(context.subscriptions)) context.subscriptions.push(disposable);
            }
            if (typeof panel.onDidDispose === 'function') {
                const disposeListener = panel.onDidDispose(() => {
                    if (activePanel === panel) activePanel = null;
                    stopPanelHost();
                    releaseFixtureLock();
                });
                if (context && Array.isArray(context.subscriptions)) context.subscriptions.push(disposeListener);
            }
            restoredPanel = serializePanel({});
            return {enabled: true, viewId: PANEL_VIEW_ID, opened: true};
        } catch (error) {
            return {enabled: true, viewId: PANEL_VIEW_ID, opened: false, reason: String(error && error.message || error)};
        }
    }

    process.once('exit', () => { releaseFixtureLock(); });

    function registerAll() {
        if (registerAll.done) return registrations;
        registerAll.done = true;
        register('webview', PANEL_VIEW_ID, {resolveWebviewView});
        register('webview', HISTORY_VIEW_ID, {resolveWebviewView});
        register('tree', TREE_VIEW_ID, {getTreeItem: (item) => item, getChildren: () => []});
        register('command', OPEN_COMMAND, openUnifiedPanel);
        if (isTestMode()) { register('command', 'vannevar.unified.testPanelRequest', testPanelRequest); register('command', 'vannevar.unified.testUi', testUi); }
        register('serializer', SERIALIZER_VIEW_TYPE, {deserializeWebviewPanel(panel) {
            restoredPanel = restoreView(panel?.state ?? serializePanel({}));
            return {restored: true, state: restoredPanel, cliLaunched: false};
        }});
        return registrations;
    }

    function activate() {
        const registrations = registerAll();
        const activeEnabled = readSetting();
        return {
            enabled: activeEnabled,
            registrations: [...registrations],
            historyScanned: activeEnabled ? historyScanned : false,
            probesRun: 0,
            cliLaunched: 0,
            claudeExtensionRequired: false,
            fixtureRegistered: (fixture?.manifest ?? fixture)?.testOnly === true && (fixture?.manifest ?? fixture)?.registration === 'test-build-only',
        };
    }

    return {
        activate,
        registerAll,
        resolveWebviewView,
        bindLogicalTab,
        checkScope,
        hostLaunch,
        restoreView,
        serializePanel,
        deserializeState(state = {}) {
            const restored = restoreView(state);
            if (restored.restored) restoredPanel = state;
            return restored;
        },
        get state() {
            return {enabled, historyScanned, probesRun, cliLaunched, registrations: [...registrations], restoredPanel: restoredPanel ? {...restoredPanel} : null};
        },
    };
}

function activateUnified(context, options = {}) {
    const bootstrap = createUnifiedBootstrap({context, ...options, config: {...(options.config ?? {}), enabled: true}});
    bootstrap.activate();
    return bootstrap;
}

module.exports = {
    FEATURE_SETTING,
    PANEL_VIEW_ID,
    HISTORY_VIEW_ID,
    TREE_VIEW_ID,
    OPEN_COMMAND,
    SERIALIZER_VIEW_TYPE,
    createUnifiedBootstrap,
    activateUnified,
};
