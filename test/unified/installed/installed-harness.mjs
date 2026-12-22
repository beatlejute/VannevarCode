// Installed-editor extension-host harness. Launches an editor with a test
// module via --extensionDevelopmentPath/--extensionTestsPath and waits for
// its JSON result file. Used for installed UI verification.
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function runInstalledHarness({editorPath, extensionPath, extensionsDir, userDataDir, testSource, resultFile, timeoutMs = 30000}) {
    const temp = path.join(os.tmpdir(), `vannevar-installed-harness-${Date.now()}`);
    mkdirSync(temp, {recursive: true});
    const testFile = path.join(temp, 'test.js');
    const outFile = resultFile || path.join(temp, 'result.json');
    writeFileSync(testFile, testSource, 'utf8');
    if (existsSync(outFile)) rmSync(outFile, {force: true});
    const args = [
        `--extensionDevelopmentPath=${extensionPath}`,
        `--extensionTestsPath=${testFile}`,
        `--extensions-dir=${extensionsDir}`,
        `--user-data-dir=${userDataDir}`,
        '--disable-gpu', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--no-sandbox', '--disable-extensions',
    ];
    const child = spawn(editorPath, args, {stdio: 'ignore', windowsHide: true});
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (existsSync(outFile)) {
            const text = readFileSync(outFile, 'utf8');
            try { return {ok: true, result: JSON.parse(text), durationMs: Date.now() - start}; } catch {}
        }
        if (child.exitCode !== null && !existsSync(outFile)) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    try { child.kill(); } catch {}
    return {ok: false, error: 'HARNESS_TIMEOUT_OR_NO_RESULT', durationMs: Date.now() - start};
}

export const HARNESS_TEST_TEMPLATE = `const vscode = require('vscode');
const fs = require('fs');
exports.run = async function () {
  const out = {started: true, extensions: [], commands: [], activated: false, commandResult: null, error: null};
  try {
    out.extensions = vscode.extensions.all.map(e => e.id).filter(id => id.toLowerCase().includes('vannevar') || id.toLowerCase().includes('claude'));
    const ext = vscode.extensions.getExtension('beatlejute.vannevarcode');
    if (!ext) throw new Error('extension not found');
    await ext.activate();
    out.activated = true;
    const cmds = await vscode.commands.getCommands(true);
    out.commands = cmds.filter(c => c.startsWith('vannevar.'));
    out.commandResult = await vscode.commands.executeCommand('vannevar.unified.openPanel');
  } catch (e) { out.error = String(e && e.stack || e); }
  fs.writeFileSync(RESULT_PATH, JSON.stringify(out, null, 2));
};
`.replace('RESULT_PATH', JSON.stringify('D:/tmp/vannevar-harness-result.json'));
