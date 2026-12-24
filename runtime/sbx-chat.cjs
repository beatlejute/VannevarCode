'use strict';

// Chat transport for a tab bound to a Docker Sandbox (sbx). The SDK's ProcessTransport asks this
// hook to start the CLI; instead of the host executable it starts the guest CLI through
// `sbx exec`, with host credentials, host MCP servers and host session state withheld. The guest
// authenticates with its own configuration, and its transcript store lives on its own filesystem.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const win = process.platform === 'win32';

// Host state that must not reach the guest. `--resume`/`--session-id` name host transcripts,
// `--mcp-config`/`--settings` carry host paths and host server definitions, `--cwd` and
// `--debug-file` name host locations. Each drops its inline (`--flag=value`) and separate-value
// form; everything else the SDK built — the stream protocol and the permission prompt channel —
// passes through unchanged, because it travels over the same stdin/stdout pipes.
const DROPPED_FLAGS = ['--resume', '--session-id', '--mcp-config', '--settings', '--cwd', '--debug-file'];

function validSelection(selection) {
    return selection && typeof selection === 'object' &&
        typeof selection.name === 'string' && selection.name &&
        typeof selection.path === 'string' && selection.path.startsWith('/') &&
        typeof selection.claudeAvailable === 'boolean' &&
        typeof selection.piAvailable === 'boolean' &&
        (selection.cli === 'claude' || selection.cli === 'pi');
}

function filterArgs(args) {
    const out = [];
    let resume = null;
    const list = Array.isArray(args) ? args : [];
    for (let i = 0; i < list.length; i++) {
        const token = String(list[i]);
        const flag = DROPPED_FLAGS.find((f) => token === f || token.startsWith(f + '='));
        if (!flag) { out.push(token); continue; }
        const inline = token.startsWith(flag + '=') ? token.slice(flag.length + 1) : null;
        if (flag === '--resume' && inline) resume = inline;
        if (inline === null && i + 1 < list.length) {
            if (flag === '--resume') resume = String(list[i + 1]);
            i++;
        }
    }
    return { args: out, resume };
}

// The minimal environment the sbx executable itself needs. Nothing from the chat's spawn
// environment is forwarded: no provider keys, no Vannevar capabilities, no host paths.
function transportEnv(bin) {
    const env = {};
    for (const key of win
        ? ['SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'OS']
        : ['HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TERM', 'XDG_RUNTIME_DIR']) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const system = win
        ? (env.SystemRoot ? [path.join(env.SystemRoot, 'System32'), env.SystemRoot] : [])
        : ['/usr/bin', '/bin'];
    env.PATH = [path.dirname(bin), ...system].filter(Boolean).join(path.delimiter);
    return env;
}

// Best-effort conversation continuation: the host transcript is copied into the guest's own
// projects directory so `--resume` finds it there. The slug mirrors the CLI's path encoding
// (every non-alphanumeric character becomes a dash). A mismatch or a failed copy drops the
// resume — the chat starts fresh inside the sandbox rather than failing the launch, and says so
// in the log rather than silently pretending the history travelled.
function copyTranscript(helpers, selection, resume) {
    if (!resume || typeof helpers.transcriptPath !== 'function') return null;
    let hostFile;
    try { hostFile = helpers.transcriptPath(resume); } catch { return null; }
    if (!hostFile || !fs.existsSync(hostFile)) return null;
    const guestHome = typeof helpers.guestHome === 'string' && helpers.guestHome ? helpers.guestHome : '/home/agent';
    const slug = selection.path.replace(/[^a-zA-Z0-9]/g, '-');
    const dir = `${guestHome}/.claude/projects/${slug}`;
    const target = `${dir}/${resume}.jsonl`;
    const root = selection.hostCwd || helpers.hostRoot;
    const run = (argv, input) => {
        const { file, args } = helpers.sandboxCommand(selection.name, selection.path, argv, root);
        return spawnSync(file, args, { cwd: path.dirname(file), env: transportEnv(file), input,
            timeout: 30000, windowsHide: true });
    };
    try {
        if (run(['mkdir', '-p', dir]).status !== 0) throw Error('mkdir failed');
        if (run(['tee', target], fs.readFileSync(hostFile)).status !== 0) throw Error('copy failed');
        return resume;
    } catch {
        console.log(`ccx: could not carry the conversation into sandbox "${selection.name}" — starting fresh there`);
        return null;
    }
}

function installSandboxChat(opts, selection, helpers) {
    if (!validSelection(selection)) throw new Error('A verified sandbox selection is required.');
    if (!helpers || typeof helpers.sandboxCommand !== 'function') throw new Error('A sandbox command builder is required.');
    if (selection.claudeAvailable !== true) {
        // This transport fronts the chat with Claude Code inside the sandbox. A Pi profile uses
        // the universal Pi bridge instead; without Claude Code here this Claude path refuses
        // rather than routing the conversation to the host.
        throw new Error(`Chatting inside the "${selection.name}" sandbox needs Claude Code installed there.`);
    }
    if (opts && typeof opts === 'object') {
        // Host MCP servers name host executables and host paths; removed rather than left to
        // fail inside the sandbox.
        delete opts.mcpServers;
    }
    function spawnGuest(spec) {
        const request = spec || {};
        const filtered = filterArgs(request.args);
        const resume = copyTranscript(helpers, selection, filtered.resume);
        // Inside the guest the user may choose bypass permissions at any time during the chat;
        // allow the CLI to accept that mode even though the host-wide setting stays off.
        if (!filtered.args.includes('--allow-dangerously-skip-permissions')
            && !filtered.args.includes('--dangerously-skip-permissions')) {
            filtered.args.push('--allow-dangerously-skip-permissions');
        }
        const argv = ['claude', ...filtered.args];
        if (resume) argv.push('--resume', resume);
        const { file, args } = helpers.sandboxCommand(selection.name, selection.path, argv,
            selection.hostCwd || helpers.hostRoot, selection.profileEnv || {});
        const child = spawn(file, args, {
            cwd: path.dirname(file),
            env: transportEnv(file),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            signal: request.signal,
        });
        return child;
    }
    if (opts && typeof opts === 'object') opts.spawnClaudeCodeProcess = spawnGuest;
    return spawnGuest;
}

module.exports = { installSandboxChat };
