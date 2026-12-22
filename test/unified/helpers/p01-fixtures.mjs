import assert from 'node:assert/strict';
import bootstrap from '../../../runtime/unified/bootstrap.cjs';

const mockVscode = () => {
    const registered = [];
    const api = {
        workspace: {getConfiguration: () => ({get: (_k, d) => d})},
        commands: {registerCommand: (id, cb) => { registered.push({kind: 'command', id}); return {dispose() {}}; }, executeCommand: () => undefined},
        window: {
            registerWebviewViewProvider: (id) => { registered.push({kind: 'webview', id}); return {dispose() {}}; },
            registerTreeDataProvider: (id) => { registered.push({kind: 'tree', id}); return {dispose() {}}; },
            registerWebviewPanelSerializer: (id) => { registered.push({kind: 'serializer', id}); return {dispose() {}}; },
        },
        Uri: {file: (p) => ({fsPath: p})},
    };
    return {api, registered};
};

export function getBootstrapCases() {
    return [
        {
            expected: 'panel, history and fixture controller registration does not require the Claude extension',
            method: 'createUnifiedBootstrap activate with mock VS Code API and no extensions namespace',
            run() {
                const {api, registered} = mockVscode();
                const context = {subscriptions: [], extensionPath: 'C:/ext'};
                const controller = bootstrap.createUnifiedBootstrap({vscodeApi: api, context, config: {enabled: true}, fixture: {testOnly: true, registration: 'test-build-only'}});
                const active = controller.activate();
                assert.equal(active.enabled, true);
                assert.equal(active.claudeExtensionRequired, false);
                assert.equal(active.fixtureRegistered, true);
                const ids = registered.map((r) => `${r.kind}:${r.id}`);
                assert.ok(ids.includes('command:vannevar.unified.openPanel'));
                assert.ok(ids.includes('webview:vannevar.unified.panel'));
                assert.ok(ids.includes('webview:vannevar.unified.history'));
                assert.ok(ids.includes('tree:vannevar.unified.tree'));
                assert.ok(ids.includes('serializer:vannevar.unified.panel'));
                assert.equal(active.probesRun, 0);
                return {registrations: ids, claudeExtensionRequired: false, fixtureRegistered: true, probesRun: 0};
            },
        },
        {
            expected: 'feature off performs no history scan and launches no probe or CLI',
            method: 'createUnifiedBootstrap disabled activation and resolveWebviewView probe',
            run() {
                const {api} = mockVscode();
                let scans = 0;
                let launches = 0;
                const controller = bootstrap.createUnifiedBootstrap({vscodeApi: api, context: {subscriptions: [], extensionPath: 'C:/ext'}, config: {enabled: false}, historyProvider: () => { scans += 1; }, launch: () => { launches += 1; }});
                const active = controller.activate();
                assert.equal(active.enabled, false);
                assert.equal(active.historyScanned, false);
                assert.equal(active.probesRun, 0);
                const resolved = controller.resolveWebviewView({webview: {}});
                assert.equal(resolved.enabled, false);
                assert.equal(resolved.historyScanned, false);
                assert.equal(resolved.probesRun, 0);
                assert.equal(scans, 0);
                const launched = controller.hostLaunch({tabId: 't1', sessionId: 's1', scope: {trusted: true}});
                assert.equal(launched.ok, false);
                assert.equal(launched.code, 'FEATURE_DISABLED');
                assert.equal(launches, 0);
                assert.equal(controller.state.historyScanned, false);
                return {historyScanned: false, scans, probesRun: 0, launches, code: launched.code};
            },
        },
        {
            expected: 'restricted mode and unsupported virtual scope block launch on the host, not only in the button',
            method: 'createUnifiedBootstrap checkScope and hostLaunch policy probe',
            run() {
                let launches = 0;
                const controller = bootstrap.createUnifiedBootstrap({config: {enabled: true}, launch: () => { launches += 1; return {started: true}; }});
                controller.activate();
                const restricted = controller.hostLaunch({tabId: 't1', sessionId: 's1', scope: {trusted: false}});
                assert.equal(restricted.ok, false);
                assert.equal(restricted.code, 'TRUST_REQUIRED');
                assert.equal(restricted.hostBlocked, true);
                assert.equal(restricted.cliLaunched, false);
                assert.equal(restricted.restrictedMode, true);
                assert.equal(controller.checkScope({trusted: false}).hostBlocked, true);
                const virtualBlocked = controller.hostLaunch({tabId: 't1', sessionId: 's1', scope: {trusted: true, virtualWorkspace: true, virtualSupported: false}});
                assert.equal(virtualBlocked.ok, false);
                assert.equal(virtualBlocked.code, 'UNSUPPORTED_VIRTUAL_SCOPE');
                assert.equal(virtualBlocked.hostBlocked, true);
                assert.equal(virtualBlocked.cliLaunched, false);
                assert.equal(launches, 0);
                const allowed = controller.hostLaunch({tabId: 't1', sessionId: 's1', scope: {trusted: true}});
                assert.equal(allowed.ok, true);
                assert.equal(allowed.cliLaunched, true);
                assert.equal(launches, 1);
                return {restrictedCode: restricted.code, virtualCode: virtualBlocked.code, hostBlocked: true, launchesBeforeAllowed: 0, launchesAfterAllowed: launches};
            },
        },
        {
            expected: 'host serializer restores the same session/tab on view recreation without automatic CLI launch',
            method: 'createUnifiedBootstrap bindLogicalTab/serializePanel/deserializeWebviewPanel probe',
            run() {
                let launches = 0;
                const saved = [];
                const controller = bootstrap.createUnifiedBootstrap({config: {enabled: true}, stateStore: {save: (b) => saved.push(b)}, launch: () => { launches += 1; }});
                controller.activate();
                const binding = controller.bindLogicalTab({tabId: 'tab-7', sessionId: 'session-9', logicalTabId: 'logical-tab-7'});
                assert.equal(binding.logicalTabId, 'logical-tab-7');
                assert.equal(saved.length, 1);
                const serialized = controller.serializePanel({logicalTabId: 'logical-tab-7', sessionId: 'session-9', tabId: 'tab-7'});
                assert.equal(serialized.logicalTabId, 'logical-tab-7');
                assert.equal(serialized.sessionId, 'session-9');
                const restored = controller.deserializeState(serialized);
                assert.equal(restored.restored, true);
                assert.equal(restored.logicalTabId, 'logical-tab-7');
                assert.equal(restored.sessionId, 'session-9');
                assert.equal(restored.cliLaunched, false);
                assert.equal(restored.autoLaunched, false);
                const resolved = controller.resolveWebviewView({webview: {}});
                assert.equal(resolved.state.sessionId, 'session-9');
                assert.equal(resolved.cliLaunched, 0);
                assert.equal(launches, 0);
                return {logicalTabId: restored.logicalTabId, sessionId: restored.sessionId, restored: true, cliLaunched: false, launches};
            },
        },
    ];
}
