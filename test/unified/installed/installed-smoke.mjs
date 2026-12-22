// Installed-artifact smoke check: verifies an installed extension directory
// against the final release inventory and loads its unified bootstrap with an
// in-process VS Code API stub. This is not a Webview click or installed UI run.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';

const extensionPath = process.argv[2];
const inventoryPath = process.argv[3];
if (!extensionPath || !inventoryPath) {
    console.error('usage: node installed-smoke.mjs <installedExtensionPath> <final-inventory.json>');
    process.exit(2);
}
const sha = (b) => createHash('sha256').update(b).digest('hex');
const pkg = JSON.parse(readFileSync(path.join(extensionPath, 'package.json'), 'utf8'));
const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
assert.equal(pkg.version, inventory.packaging.expectedVersion);
const checked = [];
for (const asset of inventory.assets) {
    const abs = path.join(extensionPath, asset.name);
    assert.ok(existsSync(abs), `missing installed asset ${asset.name}`);
    if (asset.name !== 'package.json') assert.equal(sha(readFileSync(abs)), asset.sha256, `digest mismatch ${asset.name}`);
    checked.push(asset.name);
}
const require = createRequire(path.join(extensionPath, 'runtime/unified/bootstrap.cjs'));
const bootstrap = require(path.join(extensionPath, 'runtime/unified/bootstrap.cjs'));
const registrations = [];
let historyScans = 0;
const api = {
    workspace: {getConfiguration: () => ({get: () => true})},
    commands: {registerCommand: (id) => {registrations.push(`command:${id}`); return {dispose() {}};}},
    window: {
        registerWebviewViewProvider: (id) => {registrations.push(`webview:${id}`); return {dispose() {}};},
        registerTreeDataProvider: (id) => {registrations.push(`tree:${id}`); return {dispose() {}};},
        registerWebviewPanelSerializer: (id) => {registrations.push(`serializer:${id}`); return {dispose() {}};},
    },
    Uri: {file: (p) => ({fsPath: p})},
};
const controller = bootstrap.createUnifiedBootstrap({vscodeApi: api, context: {subscriptions: [], extensionPath}, config: {enabled: true}, historyProvider: () => {historyScans += 1;}});
const active = controller.activate();
const view = {webview: {}};
controller.resolveWebviewView(view);
assert.equal(active.enabled, true);
assert.ok(registrations.includes('command:vannevar.unified.openPanel'));
assert.ok(registrations.includes('webview:vannevar.unified.panel'));
assert.ok(view.webview.html.includes("default-src 'none'"));
assert.equal(historyScans, 1);
assert.equal(pkg.contributes.commands.some((c) => c.command === 'vannevar.unified.openPanel'), true);
console.log(JSON.stringify({installedPath: extensionPath, version: pkg.version, checkedAssets: checked.length, registrations, historyScans, webviewCsp: "default-src 'none'", claudeExtensionPresent: false, webviewClickPerformed: false}));
