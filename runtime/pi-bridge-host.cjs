'use strict';

// Host-side installer for the universal Pi session bridge. The Claude Code extension's SDK asks
// us for a child process speaking its session protocol; instead of the Claude CLI we start the
// bridge, which drives Pi either on the host or inside a Docker Sandbox.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
function bridgeLog(line) {
    try {
        const dir = path.join(os.homedir(), '.claude', 'vannevar');
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, 'pi-bridge.log'), `${new Date().toISOString()} ${line}\n`);
    } catch {}
}

function flagValues(args, name) {
    const values = [];
    for (let i = 0; i < (args || []).length; i++) {
        const arg = String(args[i]);
        if (arg === name) {
            if (i + 1 < args.length) values.push(String(args[i + 1]));
        } else if (arg.startsWith(name + '=')) values.push(arg.slice(name.length + 1));
    }
    return values;
}
function mcpServersFromArgs(args) {
    const servers = {};
    for (const raw of flagValues(args, '--mcp-config')) {
        let text = raw;
        if (!raw.trim().startsWith('{')) {
            try { text = fs.readFileSync(raw, 'utf8'); } catch { continue; }
        }
        try {
            const parsed = JSON.parse(text);
            for (const [name, config] of Object.entries(parsed.mcpServers || parsed || {})) {
                if (config && typeof config === 'object') servers[name] = config;
            }
        } catch {}
    }
    return servers;
}
function minimalSbxEnv(bin) {
    const win = process.platform === 'win32';
    const env = {};
    const keys = win
        ? ['SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'WINDIR', 'ComSpec', 'PATHEXT', 'OS']
        : ['HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TERM', 'XDG_RUNTIME_DIR'];
    for (const key of keys) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const system = win
        ? (process.env.SystemRoot ? [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot] : [])
        : ['/usr/bin', '/bin'];
    env.PATH = [bin ? path.dirname(bin) : '', ...system].filter(Boolean).join(path.delimiter);
    return env;
}
function bridgeEnv(config) {
    return {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PI_BRIDGE_CONFIG: Buffer.from(JSON.stringify(config), 'utf8').toString('base64'),
    };
}

function installPiBridge(opts, setup) {
    if (!opts || typeof opts !== 'object') return;
    const bridgeScript = path.join(setup.runtimeDir || __dirname, 'pi-session-bridge.mjs');
    opts.spawnClaudeCodeProcess = (spec = {}) => {
        const args = Array.isArray(spec.args) ? spec.args : [];
        const requestedSession = flagValues(args, '--session-id')[0] || null;
        const requestedResume = flagValues(args, '--resume')[0] || null;
        const sessionId = requestedResume || requestedSession || setup.sessionId || require('node:crypto').randomUUID();
        const permissionMode = flagValues(args, '--permission-mode').pop() || setup.permissionMode || 'default';
        const modelArg = flagValues(args, '--model').pop() || setup.model || '';
        const model = setup.model || modelArg;
        const mcpServers = mcpServersFromArgs(args);
        const config = {
            mode: setup.mode === 'sandbox' ? 'sandbox' : 'host',
            sessionId,
            resume: Boolean(requestedResume),
            cwd: setup.mode === 'sandbox' ? setup.selection.path : (spec.cwd || setup.cwd || process.cwd()),
            hostCwd: setup.hostCwd || spec.cwd || setup.cwd || process.cwd(),
            model,
            provider: setup.provider || '',
            thinking: setup.thinking || '',
            permissionMode,
            progress: setup.progress === true,
            mcpServers,
            gateSource: path.join(setup.runtimeDir || __dirname, 'unified', 'adapters', 'pi-ext', 'gate.js'),
            transcript: true,
        };
        if (setup.mode === 'sandbox') {
            const selection = setup.selection;
            const sbxFile = setup.sbxFile;
            if (!sbxFile || !selection || !selection.path) throw new Error('Sandbox Pi launch is missing its verified selection.');
            const prefix = ['exec', '--no-progress', '-i', '-w', selection.path, '--', selection.name];
            config.sandboxName = selection.name;
            config.guestBridgeDir = '/home/agent/.vannevar/pi-bridge';
            config.launch = {
                file: sbxFile,
                prefix,
                cwd: path.dirname(sbxFile),
                env: minimalSbxEnv(sbxFile),
            };
            config.sbxDeploy = {
                file: sbxFile,
                args: ['exec', '--no-progress', '-w', selection.path, '--', selection.name],
                env: minimalSbxEnv(sbxFile),
            };
        } else if (setup.piCommand) {
            config.piCommand = setup.piCommand;
        } else {
            let command;
            try {
                command = require('./pi-cli.cjs').piCommand([]);
            } catch (error) { throw new Error('Pi CLI not found: ' + error.message); }
            config.piCommand = { file: command.file, args: command.args || [], env: command.env || {} };
        }
        bridgeLog(`spawn mode=${config.mode} session=${sessionId} model=${model} provider=${config.provider}`);
        let child;
        try {
            child = spawn(process.execPath, [bridgeScript], {
                cwd: setup.cwd || process.cwd(),
                env: bridgeEnv(config),
                stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
                windowsHide: true,
            });
            if (typeof setup.onSpawn === 'function') {
                try { setup.onSpawn(child); } catch {}
            }
        } catch (error) {
            bridgeLog(`spawn threw: ${error && error.stack || error}`);
            throw error;
        }
        let stderrText = '';
        child.stderr?.on('data', (chunk) => {
            const text = String(chunk);
            stderrText = (stderrText + text).slice(-4000);
            bridgeLog(`stderr ${text.slice(-1500).trim()}`);
        });
        child.on('error', (error) => bridgeLog(`process error: ${error && error.stack || error}`));
        child.on('exit', (code, signal) => {
            if (code !== 0 || signal) bridgeLog(`exit code=${code} signal=${signal} stderr=${stderrText.slice(-1500)}`);
        });
        return child;
    };
}

module.exports = { installPiBridge };
