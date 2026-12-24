import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { installSandboxChat } = require('../runtime/sbx-chat.cjs');

// The stand-in for the sbx executable prints what the guest actually received: the protocol
// traffic handed to the CLI, and whether any host credential survived the environment rebuild.
const guestScript = `
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
    console.log(JSON.stringify({
        echo: input.trim(),
        apiKey: process.env.ANTHROPIC_API_KEY || 'clean',
        authToken: process.env.ANTHROPIC_AUTH_TOKEN || 'clean',
        hasPath: typeof process.env.PATH === 'string',
    }));
});
`;

function helpers(calls = []) {
    return {
        hostRoot: 'D:\\work',
        sandboxCommand(name, guestCwd, argv, hostRoot) {
            calls.push({ name, guestCwd, argv, hostRoot });
            return { file: process.execPath, args: ['-e', guestScript] };
        },
    };
}
const selection = { name: 'lab', path: '/workspace', claudeAvailable: true, piAvailable: false, hostCwd: 'D:\\work', cli: 'claude' };
const spec = (args) => ({ command: 'C:\\tools\\claude.exe', args, cwd: 'D:\\work',
    env: { ANTHROPIC_API_KEY: 'host-secret', ANTHROPIC_AUTH_TOKEN: 'host-token', PATH: process.env.PATH } });

test('the chat spawn is replaced with a guest CLI launch that carries no host credentials', async () => {
    const calls = [], opts = { mcpServers: { someHostServer: { type: 'stdio', command: 'C:\\tools\\node.exe' } } };
    installSandboxChat(opts, selection, helpers(calls));
    assert.equal(typeof opts.spawnClaudeCodeProcess, 'function');
    // Host MCP servers are host executables the guest CLI cannot start; they are removed rather
    // than left to fail inside the sandbox.
    assert.equal(opts.mcpServers, undefined);
    const child = opts.spawnClaudeCodeProcess(spec(['--output-format', 'stream-json', '--verbose']));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'lab');
    assert.equal(calls[0].guestCwd, '/workspace');
    assert.equal(calls[0].hostRoot, 'D:\\work');
    assert.equal(calls[0].argv[0], 'claude', 'the guest CLI is resolved by the sandbox, not by the host path');
    assert.deepEqual(calls[0].argv.slice(1), ['--output-format', 'stream-json', '--verbose', '--allow-dangerously-skip-permissions']);
    assert(!calls[0].argv.includes('C:\\tools\\claude.exe'));
    assert.equal(typeof child.stdin.write, 'function');
    assert.equal(typeof child.stdout.on, 'function');
    child.stdin.write('ping');
    child.stdin.end();
    const out = await new Promise((resolve, reject) => {
        let text = '';
        child.stdout.on('data', (d) => { text += d; });
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve(JSON.parse(text)) : reject(new Error('guest exited ' + code))));
    });
    assert.equal(out.echo, 'ping');
    assert.equal(out.apiKey, 'clean');
    assert.equal(out.authToken, 'clean');
    assert.equal(out.hasPath, true);
});

test('host session flags are dropped: the guest transcript store is its own', async () => {
    const calls = [], opts = {};
    installSandboxChat(opts, selection, helpers(calls));
    const child = opts.spawnClaudeCodeProcess(spec(['--resume', 'host-session', '--session-id', 'another', '-p']));
    const argv = calls[0].argv;
    assert(!argv.includes('--resume'));
    assert(!argv.includes('host-session'));
    assert(!argv.includes('--session-id'));
    assert(!argv.includes('another'));
    assert.deepEqual(argv, ['claude', '-p', '--allow-dangerously-skip-permissions']);
    child.stdin.end();
    await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('guest exited ' + code))));
    });
});

test('a sandbox without Claude Code refuses the chat instead of falling back to the host', () => {
    const opts = {};
    assert.throws(() => installSandboxChat(opts, { ...selection, claudeAvailable: false }, helpers()), /"lab".*sandbox/i);
    assert.equal(opts.spawnClaudeCodeProcess, undefined);
});

test('the Claude sandbox transport uses claude even when the environment preferred Pi for an earlier pick', () => {
    const opts = {};
    installSandboxChat(opts, { ...selection, cli: 'pi', piAvailable: true }, helpers());
    assert.equal(typeof opts.spawnClaudeCodeProcess, 'function');
});

test('missing pieces fail closed instead of installing a partial hook', () => {
    assert.throws(() => installSandboxChat({}, selection, undefined), /sandbox command/i);
    assert.throws(() => installSandboxChat({}, null, helpers()), /selection/i);
    assert.throws(() => installSandboxChat({}, { name: 'lab', path: 'D:\\work' }, helpers()), /selection/i);
});
