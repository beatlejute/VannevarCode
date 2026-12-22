// Adapter for the Pi coding agent (@earendil-works/pi-coding-agent), for the
// engine-parity spike. Implements core/CONTRACT.md.
//
// Path used: RPC mode (`pi --mode rpc`) as a child process we own, plus a Pi
// extension (`./pi-ext/gate.js`) that the engine loads. Pi has no
// built-in permission system; the extension's `tool_call` hook is its only
// pre-execution blocking mechanism, and that hook asks the host for a decision
// through `ctx.ui.confirm`, which RPC mode forwards as an
// `extension_ui_request { method: "confirm" }` record. The adapter answers it
// with `extension_ui_response`, so the contract's permission flow maps onto one
// request/response round trip with no side channel.
//
// Two observed facts shape the code, and both are re-checked by
// adapters/pi.selftest.mjs rather than taken from the docs:
//   * `tool_execution_start` arrives BEFORE the gate. Treating it as "the tool
//     was authorised and began" would announce calls that are then blocked, so
//     starts are buffered and released by an allow (or, for a call no gate saw,
//     at its end).
//   * A confirm dialog that times out resolves `false` inside Pi, which the
//     extension cannot tell from an explicit deny. The adapter therefore runs
//     its own deadline (contract rule 4) and never relies on Pi's.
//
// `fatal` on an `error` is claimed only when there is no engine left to speak:
// an exit without a settled run. Everything else — an unparsable record, a
// provider error the engine may yet retry, an extension error, a failed stdin
// write — is a diagnostic (`fatal: false`), because the end of a run is the
// engine's own `agent_settled` to announce, and a host that tears a session
// down on a diagnostic destroys healthy sessions.
//
// Isolation:
//   * sessions live in `sessionDir`, never in `~/.pi/agent/sessions`;
//   * the gate extension is loaded by explicit path with discovery disabled, so
//     the user's own extensions never load;
//   * `agentDir` (PI_CODING_AGENT_DIR) is supported for a fully relocated agent
//     home, but that also relocates credentials, so the self-test does not pass
//     it for model runs and the default agent home is only read.

import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { createEventLog } from '../core/canonical.mjs';
import { assertIsolatedLaunch, assertScratchPath, childEnvironment } from '../core/isolation.mjs';

export function piModelBinding(requestedModel, baseUrl) {
    const mapped = requestedModel === 'GLM-5.3-Flash[1m]' && baseUrl === 'https://api.z.ai/api/anthropic';
    return { requestedModel, configuredModel: mapped ? 'GLM-5.3-Flash' : requestedModel,
        mappingRule: mapped ? 'GLM_FLASH_1M_ANTHROPIC_COMPAT' : 'IDENTITY' };
}

export const ENGINE_ID = 'earendil/pi';
// The revision of core/CONTRACT.md this adapter implements: `inheritedContext`
// is delivered as an appended system prompt at launch and acknowledged with a
// `context_inherited` event, which is revision 0.2.
export const ADAPTER_VERSION = '0.2.0';
export const GATE_EXTENSION = fileURLToPath(new URL('./pi-ext/gate.js', import.meta.url));
const GATE_PAYLOAD_MARKER = 'PI-GATE-V1 ';
const DEFAULT_PERMISSION_TIMEOUT_MS = 60_000;
const RPC_COMMAND_TIMEOUT_MS = 30_000;

export function manifest() {
    return {
        engineId: ENGINE_ID,
        displayName: 'Pi coding agent',
        adapterVersion: ADAPTER_VERSION,
        capabilities: {
            streaming: true,
            tools: true,
            native_resume: true,
            session_listing: false,
            // `prompt()` is a contract call, not a capability the engine grants,
            // so a rendered projection is always deliverable as ordinary text.
            // Only what the engine itself resumes is declared
            // (core/CONTRACT.md, "Context ingress").
            context_ingress: ['native_resume'],
            // Measured, not assumed. The engine has no permission system of its
            // own: the gate is the extension's tool_call hook, and it covers
            // every tool of the engine's built-in set — which is the whole set
            // this adapter launches it with, since MCP servers, the user's own
            // extensions and the remaining discovery are switched off. Nothing
            // is skipped, so everything, however harmless, becomes a question
            // unless the host supplies the policy the engine lacks. The decision
            // is the host's: the extension blocks anything that is not an
            // explicit allow.
            // `attestation: 'adapter_hook'` is the other half of the claim and
            // is not a weaker one: there is no engine mode to compare because
            // the engine has no mode, so the gate's existence is a fact about
            // the launch this adapter performs, and the adapter is the only
            // thing that can vouch for it. The alternative — declaring
            // `engine_mode` and comparing against an empty report — would make
            // every segment unattested and teach a caller to ignore the check.
            permission_gate: {
                available: true,
                coverage: 'every_tool_call',
                enforced_by: 'host',
                attestation: 'adapter_hook',
            },
        },
    };
}

// --- locating the engine -----------------------------------------------------

let cachedCli = null;

/** Resolve the installed pi CLI through `npm root -g`, never a hard-coded path. */
export function resolveCliPath() {
    if (cachedCli) return cachedCli;
    let pkgDir = process.env.PI_SPIKE_PI_PKG;
    if (!pkgDir) {
        // `npm` on Windows is a .cmd shim, which spawn() cannot execute directly.
        const globalRoot = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        pkgDir = join(globalRoot, '@earendil-works', 'pi-coding-agent');
    }
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pi;
    if (!bin) throw new Error(`no pi bin entry in ${pkgDir}/package.json`);
    cachedCli = resolve(pkgDir, bin);
    if (!existsSync(cachedCli)) throw new Error(`pi CLI entry missing: ${cachedCli}`);
    return cachedCli;
}

// --- canonical log sharing ---------------------------------------------------

// `seq` is monotonic per logical session, so segments of one logical session
// share a log instead of each restarting at 1.
const logsByLogicalSession = new Map();

function logFor(logicalSessionId) {
    let log = logsByLogicalSession.get(logicalSessionId);
    if (!log) {
        log = createEventLog({ logicalSessionId });
        logsByLogicalSession.set(logicalSessionId, log);
    }
    return log;
}

// --- helpers -----------------------------------------------------------------

const PREVIEW_CHARS = 400;

/** A bounded, printable view of anything, for a diagnostic that must not grow. */
function preview(value) {
    let text;
    if (typeof value === 'string') text = value;
    else {
        try {
            text = JSON.stringify(value);
        } catch {
            text = String(value);
        }
    }
    if (text === undefined) text = '';
    return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function digestOf(toolName, input) {
    return createHash('sha256')
        .update(`${toolName}\u0000${JSON.stringify(input ?? null)}`)
        .digest('hex');
}

export function writePermissionSpec({ path, content }) {
    if (typeof path !== 'string' || typeof content !== 'string') throw new Error('WRITE_SCOPE_BLOCKED');
    const input = Object.freeze({ path, content });
    const digest = createHash('sha256')
        .update(`write\u0000${JSON.stringify({ content: input.content, path: input.path })}`)
        .digest('hex');
    return Object.freeze({ engineId: ENGINE_ID, toolName: 'write', input, digest });
}

function readCliVersion(cli) {
    let dir = dirname(cli);
    for (let depth = 0; depth < 6; depth += 1) {
        try {
            const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
            if (typeof pkg.version === 'string' && pkg.name === '@earendil-works/pi-coding-agent') return pkg.version;
        } catch {
            /* keep walking towards the package root */
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

/** Split the payload the gate appends to its confirm message. */
function parseGatePayload(message) {
    const at = typeof message === 'string' ? message.lastIndexOf(GATE_PAYLOAD_MARKER) : -1;
    if (at === -1) return null;
    try {
        return JSON.parse(message.slice(at + GATE_PAYLOAD_MARKER.length).trim());
    } catch {
        return null;
    }
}

function textOfMessage(message) {
    if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return null;
    const parts = message.content.filter((c) => c.type === 'text').map((c) => c.text);
    return parts.length ? parts.join('') : null;
}

function firstTextOf(result) {
    const block = result?.content?.find?.((c) => c.type === 'text');
    return block ? block.text.slice(0, 400) : null;
}

function assertOpen(handle) {
    if (handle.closed) throw new Error('adapter: handle is closed');
    if (handle.exited) throw new Error('adapter: engine process has exited');
}

// --- adapter -----------------------------------------------------------------

export const adapter = {
    manifest,

    /**
     * Start one segment of a logical session.
     *
     * selection.providerProfileId / selection.modelId select the engine model.
     * nativeSessionRef is a Pi session id or session file path for resume.
     */
    async start({
        logicalSessionId,
        segmentId,
        cwd,
        selection = {},
        nativeSessionRef,
        inheritedContext = null,
        contextAcceptancePreflight = false,
        textOnlySmoke = false,
        textOnlySession = false,
        restrictedWrite = null,
        runtimePath = process.execPath,
        onSpawn = null,
        sessionDir,
        agentDir,
        onEvent = () => {},
        permissionTimeoutMs = DEFAULT_PERMISSION_TIMEOUT_MS,
        engineConfirmTimeoutMs,
        extraArgs = [],
        env = {},
        cliPath,
        stderr = 'capture',
        /**
         * Optional debug tap: called with every parsed protocol record, before
         * interpretation. Used by the self-test to keep the wire verbatim.
         */
        onRawRecord = null,
        /** Optional debug tap: called with every record written to the engine. */
        onRawCommand = null,
    }) {
        if (!logicalSessionId) throw new Error('start: logicalSessionId is required');
        if (!segmentId) throw new Error('start: segmentId is required');
        if (!cwd) throw new Error('start: an isolated cwd is required');
        if (!sessionDir) throw new Error('start: an isolated sessionDir is required');
        if (!agentDir) throw new Error('start: an isolated agentDir is required');
        assertIsolatedLaunch({ cwd, piSessionDir: sessionDir, piAgentDir: agentDir });
        if (typeof nativeSessionRef === 'string' && isAbsolute(nativeSessionRef)) {
            assertScratchPath(nativeSessionRef, 'Pi native session reference');
        }
        if (!Array.isArray(extraArgs)) throw new Error('start: extraArgs must be an array');
        if (textOnlySmoke && (extraArgs.length || nativeSessionRef || inheritedContext?.text)) {
            throw new Error('start: text-only smoke refuses extra arguments, resume, and inherited context');
        }
        const forbiddenFlags = new Set(['--session-dir', '--agent-dir', '--cwd', '--no-extensions', '--mcp', '--mcp-config', '--approve']);
        for (let index = 0; index < extraArgs.length; index += 1) {
            const arg = String(extraArgs[index]);
            const flag = arg.split('=', 1)[0];
            if (forbiddenFlags.has(flag)) throw new Error('start: extraArgs attempted to override isolated engine policy');
            if (flag === '-e' || flag === '--extension') {
                const extensionPath = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : String(extraArgs[++index] ?? '');
                assertScratchPath(extensionPath, 'Pi extension path');
            }
        }

        const log = logFor(logicalSessionId);
        const emit = (type, payload) => {
            const event = log.emit(segmentId, ENGINE_ID, type, payload);
            onEvent(event);
            return event;
        };

        if (sessionDir) mkdirSync(sessionDir, { recursive: true });

        if (!textOnlySmoke && !textOnlySession) {
            const extDir = join(agentDir, 'extensions');
            mkdirSync(extDir, { recursive: true });
            const gatePath = join(extDir, 'pi-gate.js');
            if (resolve(gatePath) !== resolve(GATE_EXTENSION)) {
                writeFileSync(gatePath, readFileSync(GATE_EXTENSION));
            }
        }

        const cli = cliPath || resolveCliPath();
        const cliVersion = readCliVersion(cli);
        const args = [
            '--mode', 'rpc',
            '--no-context-files', '--no-skills', '--no-prompt-templates',
            '--no-themes', '--no-mcp', '--no-approve',
        ];
        args.push('--session-dir', sessionDir);
        if (restrictedWrite) {
            assertScratchPath(restrictedWrite.path, 'restricted write target');
            if (textOnlySmoke || textOnlySession || typeof restrictedWrite.content !== 'string' || extraArgs.length)
                throw new Error('WRITE_SCOPE_BLOCKED');
            args.push('--no-extensions', '--no-tools', '--tools', 'write', '--extension', join(agentDir, 'extensions', 'pi-gate.js'));
        } else if (textOnlySmoke || textOnlySession) args.push('--no-extensions', '--no-tools');
        else if (contextAcceptancePreflight) args.push('--no-tools');
        if (selection.providerProfileId) args.push('--provider', selection.providerProfileId);
        if (selection.modelId) args.push('--model', selection.modelId);
        if (nativeSessionRef) args.push('--session', nativeSessionRef);
        args.push(...extraArgs);

        const childEnv = childEnvironment({
            homeDir: agentDir,
            tempDir: join(agentDir, 'tmp'),
            extraEnv: {
                PI_OFFLINE: env.PI_OFFLINE ?? '1',
                PI_SKIP_VERSION_CHECK: '1',
                // Backstop only: the engine's dialog deadline sits past the
                // adapter's, so the adapter remains the one owning the timeout.
                PI_SPIKE_GATE_TIMEOUT_MS: String(
                    engineConfirmTimeoutMs ?? permissionTimeoutMs + 5_000,
                ),
                ...env,
                ...(restrictedWrite ? { PI_SPIKE_WRITE_OPERATION: JSON.stringify(restrictedWrite), PI_SPIKE_GATE_ALLOW: '', PI_SPIKE_GATE_LOG: '' } : {}),
            },
        });
        childEnv.PI_CODING_AGENT_DIR = agentDir;
        childEnv.PI_CODING_AGENT_SESSION_DIR = sessionDir;

        const handle = {
            logicalSessionId,
            segmentId,
            cwd,
            command: runtimePath,
            cliPath: cli,
            cliVersion,
            args: [cli, ...args],
            child: null,
            nativeSessionRef: nativeSessionRef ?? null,
            nativeSessionId: null,
            sessionFile: null,
            /** Live view of the canonical journal for this logical session. */
            get events() {
                return log.events;
            },
            busy: false,
            closed: false,
            /** True while no run is in flight: `agent_start` clears it, `agent_settled` sets it. */
            runSettled: true,
            // Context this segment inherits, delivered with the first turn it is
            // given and not before (core/CONTRACT.md, `inheritedContext`).
            pendingInheritance: inheritedContext && inheritedContext.text ? { ...inheritedContext } : null,
            inheritanceDelivered: null,
            /**
             * The last assistant message's own stop reason, and whether it said
             * the turn ended in an error. The engine's `agent_settled` says only
             * that the loop stopped, so this is the one record that says *how*
             * the turn ended, and it is where `run_finished.ok` comes from.
             */
            lastStopReason: null,
            runFailed: false,
            exited: null,
            stderrText: '',
            permissionTimeoutMs,
            emit,
            onRawCommand,
            waiters: new Map(),
            pending: new Map(),   // requestId -> permission entry
            bufferedStarts: new Map(), // toolCallId -> args seen before the gate
            decided: new Map(),   // toolCallId -> decision already taken
        };

        // The CLI entry is a .js file, so it is run through the current node
        // binary rather than spawned directly (spawning a .js fails with EFTYPE).
        const child = spawn(runtimePath, [cli, ...args], {
            cwd,
            env: childEnv,
            stdio: ['pipe', 'pipe', stderr === 'inherit' ? 'inherit' : 'pipe'],
            shell: false,
            windowsHide: true,
        });
        handle.child = child;
        if (typeof onSpawn === 'function') child.once('spawn', () => onSpawn(child));

        // Strict JSONL framing: split on LF only, decode with a StringDecoder so
        // a multi-byte character split across chunks cannot corrupt a record.
        const decoder = new StringDecoder('utf8');
        let buffer = '';
        child.stdout.on('data', (chunk) => {
            buffer += decoder.write(chunk);
            let at;
            while ((at = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, at).replace(/\r$/, '');
                buffer = buffer.slice(at + 1);
                if (!line.trim()) continue;
                let record;
                try {
                    record = JSON.parse(line);
                } catch {
                    emit('error', {
                        stage: 'stdout_parse',
                        message: 'a line on stdout was not a JSON record',
                        fatal: false,
                        line: preview(line),
                    });
                    continue;
                }
                if (onRawRecord) {
                    try {
                        onRawRecord(record);
                    } catch {
                        /* a debug tap must not break the run */
                    }
                }
                onRecord(handle, record, emit);
            }
        });

        if (stderr !== 'inherit') {
            child.stderr.on('data', (chunk) => {
                handle.stderrText += chunk.toString('utf8');
            });
        }

        handle.exit = new Promise((resolveExit) => {
            child.on('exit', (code, signal) => {
                handle.exited = { code, signal };
                // A dead engine can never carry out an approved call, so every
                // pending permission resolves to deny (contract rule 2).
                for (const entry of [...handle.pending.values()]) {
                    settlePermission(handle, entry, 'deny', 'engine_exited');
                }
                // A closed handle is a deliberate shutdown; a handle with no run
                // in flight has nothing to end. Anything else is an engine that
                // stopped without settling its run: nobody is left to announce
                // the end, so the adapter says it and marks it fatal.
                if (!handle.closed && !handle.runSettled) {
                    emit('error', {
                        stage: 'engine_exit',
                        message: 'engine exited without settling its run',
                        fatal: true,
                        code,
                        signal,
                    });
                    handle.runSettled = true;
                }
                resolveExit({ code, signal });
            });
        });

        // Ask for the engine's own session id, so `session_bound` carries a real
        // resume hint and the session file can be reported and checked.
        const state = await request(handle, 'get_state');
        if (restrictedWrite && !handle.writeGateReady) {
            await adapter.close(handle);
            throw new Error('WRITE_GATE_NOT_ATTESTED');
        }
        if (textOnlySession || restrictedWrite) {
            await request(handle, { id: randomUUID(), type: 'set_auto_retry', enabled: false });
            await request(handle, { id: randomUUID(), type: 'set_auto_compaction', enabled: false });
        }
        const data = state.data ?? {};
        handle.nativeSessionId = data.sessionId ?? null;
        handle.sessionFile = data.sessionFile ?? null;
        handle.nativeSessionRef = nativeSessionRef ?? data.sessionId ?? null;
        emit('session_bound', {
            nativeSessionRef: handle.nativeSessionRef,
            nativeSessionId: handle.nativeSessionId,
            sessionFile: handle.sessionFile,
            cwd,
        });

        return handle;
    },

    async prompt(handle, text) {
        assertOpen(handle);
        if (typeof text !== 'string' || !text.length) throw new Error('prompt: text is required');
        // The inherited context goes into this turn, ahead of the host's own
        // text, and the acknowledgement is written first: the contract asks for
        // the delivery to be visible before the turn it belongs to
        // (core/CONTRACT.md, `inheritedContext`). The turn is the channel
        // because it is the one that always works — Pi accepts an appended
        // system prompt, but nothing about a launch-time channel survives an
        // engine that restores its own session, so a delivery that a resumed
        // segment cannot receive is not a delivery.
        const inheritance = handle.pendingInheritance;
        if (inheritance) {
            handle.pendingInheritance = null;
            handle.inheritanceDelivered = {
                fromSeq: inheritance.fromSeq ?? null,
                toSeq: inheritance.toSeq ?? null,
                bytes: inheritance.text.length,
                method: 'first_turn_prefix',
            };
            handle.emit('context_inherited', {
                fromSeq: handle.inheritanceDelivered.fromSeq,
                toSeq: handle.inheritanceDelivered.toSeq,
                bytes: handle.inheritanceDelivered.bytes,
                method: handle.inheritanceDelivered.method,
            });
        }
        const delivered = inheritance ? `${inheritance.text}\n\n${text}` : text;
        const command = { id: randomUUID(), type: 'prompt', message: delivered };
        // Pi rejects a prompt sent during a run unless it says whether to steer
        // or to follow. The host drives one turn at a time, so follow-up is right.
        if (handle.busy) command.streamingBehavior = 'followUp';
        const response = await request(handle, command);
        const disposition = response.data?.disposition ?? null;
        if (disposition !== 'handled') {
            handle.busy = true;
            handle.runSettled = false;
            // The engine names no turn on the wire, so the host assigns the run
            // id — and uses the id of the RPC command the engine acknowledges,
            // which is the one identifier both sides hold for this turn.
            handle.emit('run_started', {
                runId: command.id,
                // The user's side of the turn, under the contract's own field
                // name and whole: Pi echoes the prompt back over the wire, so
                // there is nothing to shorten.
                text,
                disposition,
                native: { messageId: command.id, inheritedChars: inheritance ? inheritance.text.length : 0 },
            });
        }
        return { disposition };
    },

    /**
     * What this adapter can say about the engine it is driving.
     *
     * `ok` is liveness, and this engine announces its session before it is
     * given anything, so the two coincide here — but they are answered
     * separately all the same, because an adapter that had it the other way
     * round would break every switch to an engine that speaks only when spoken
     * to (core/CONTRACT.md, `ready`).
     *
     * `permissionMode` is `null`, and that is the engine's answer rather than
     * this adapter's: Pi has no permission system, so its own state reports no
     * mode (the fields it does report are model, thinking level, streaming,
     * session and queue state). It is `null` and not absent: the engine has
     * reported, and what it reports is that there is no mode. There is
     * therefore nothing about the engine to check a gate against — the gate is
     * this adapter's own extension hook, loaded by explicit path with the
     * user's own extensions switched off, so it exists exactly as long as the
     * handle does and cannot be silently off while the engine runs
     * (core/CONTRACT.md, "A gate is a launch, not an engine").
     */
    async ready(handle) {
        if (!handle) throw new Error('adapter: no handle');
        const gone = handle.closed || handle.exited !== null;
        return {
            ok: !gone,
            reason: gone ? 'the engine is no longer running' : null,
            permissionMode: null,
        };
    },

    async interrupt(handle) {
        assertOpen(handle);
        await request(handle, 'abort');
        return { interrupted: true };
    },

    /**
     * Ask the engine to compact its own history. Not part of the contract every
     * adapter must support — it is this engine's own command, exposed so a host
     * can draw a boundary before a switch when it wants one. The boundary
     * arrives as an `entry_appended` event and is journalled like any other.
     */
    async compact(handle, options = {}) {
        assertOpen(handle);
        const command = options.customInstructions
            ? { customInstructions: options.customInstructions }
            : {};
        return request(handle, 'compact', command);
    },

    /**
     * Answer one permission request. Unknown ids, ids already answered, and
     * answers arriving after the deadline have no effect (contract rule 3).
     */
    async resolvePermission(handle, requestId, decision) {
        if (decision !== 'allow' && decision !== 'deny') {
            throw new Error(`resolvePermission: decision must be allow|deny, got ${decision}`);
        }
        const entry = handle.pending.get(requestId);
        if (!entry) return { accepted: false, applied: false, reason: 'unknown_or_already_answered' };
        settlePermission(handle, entry, decision, 'host');
        return { accepted: true, applied: true };
    },

    permissionWrite(handle, requestId) {
        const entry = handle?.pending?.get(requestId);
        if (!entry || typeof entry.toolName !== 'string') return null;
        return { toolName: entry.toolName, input: entry.native?.input, digest: entry.digest };
    },

    runtimeInfo(handle) {
        return {
            engineId: ENGINE_ID,
            cliVersion: handle?.cliVersion ?? null,
            permissionMode: null,
            launchedPermissionMode: null,
        };
    },

    async close(handle) {
        if (handle.closed) return;
        handle.closed = true;
        for (const entry of [...handle.pending.values()]) {
            settlePermission(handle, entry, 'deny', 'adapter_closed');
        }
        try {
            handle.child.stdin.end();
        } catch {
            /* already gone */
        }
        const exited = await Promise.race([
            handle.exit.then(() => true),
            new Promise((r) => setTimeout(() => r(false), 5_000)),
        ]);
        if (!exited) {
            handle.child.kill();
            await handle.exit;
        }
    },

    /** The canonical journal of a logical session, for the caller's assertion. */
    eventsOf(handle) {
        return logsByLogicalSession.get(handle.logicalSessionId)?.events ?? [];
    },

    /** Test hook: forget a logical session's journal. */
    forget(logicalSessionId) {
        logsByLogicalSession.delete(logicalSessionId);
    },
};

// --- record handling ---------------------------------------------------------

function onRecord(handle, record, emit) {
    if (record.type === 'response') {
        const waiter = handle.waiters.get(record.id);
        if (waiter) {
            handle.waiters.delete(record.id);
            waiter(record);
        }
        return;
    }
    if (record.type === 'extension_ui_request') return onExtensionUI(handle, record, emit);
    if (record.type === 'extension_error') {
        return emit('error', {
            stage: 'extension',
            fatal: false,
            extension: record.extensionPath,
            event: record.event,
            message: record.error,
        });
    }
    return onSessionEvent(handle, record, emit);
}

// Only fixed diagnostics cross the adapter boundary; provider text stays in memory.
export function classifyPiFailure(value, { errorOrigin = 'ENGINE_EVENT' } = {}) {
    const outer = value && typeof value === 'object' ? value : {};
    const inner = outer.error && typeof outer.error === 'object' ? outer.error : {};
    const message = typeof value === 'string' ? value
        : [outer.errorMessage, outer.message, inner.errorMessage, inner.message].find((v) => typeof v === 'string') ?? '';
    let embedded = {};
    const at = message.indexOf('{');
    if (at >= 0 && message.length <= 65536) {
        try {
            const parsed = JSON.parse(message.slice(at));
            if (parsed?.error && typeof parsed.error === 'object') embedded = parsed.error;
        } catch { /* Invalid provider text is never rendered. */ }
    }
    const httpStatus = [outer.httpStatus, outer.status, outer.statusCode, inner.status, inner.statusCode]
        .find((v) => Number.isInteger(v) && v >= 100 && v <= 599) ?? null;
    const codes = new Set(['1211', 'model_not_found', 'invalid_model', 'authentication_error', 'invalid_api_key',
        'insufficient_quota', 'rate_limit_error', 'invalid_request_error', 'ENOTFOUND', 'ECONNREFUSED',
        'ECONNRESET', 'ETIMEDOUT', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT']);
    const nativeCode = [outer.code, inner.code, inner.type, outer.type].find((v) => codes.has(String(v)));
    const embeddedCode = [embedded.code, embedded.type].find((v) => codes.has(String(v)));
    const engineErrorCode = nativeCode != null ? String(nativeCode) : embeddedCode != null ? String(embeddedCode) : null;
    let normalizedReason = 'UNKNOWN', classificationBasis = errorOrigin === 'LOCAL_VALIDATION' ? 'LOCAL_VALIDATION' : 'ENGINE_EVENT';
    let classificationInterpretation = false;
    const codeReason = {
        '1211': 'MODEL_MAPPING', model_not_found: 'MODEL_MAPPING', invalid_model: 'MODEL_MAPPING',
        authentication_error: 'AUTH', invalid_api_key: 'AUTH', insufficient_quota: 'QUOTA',
        rate_limit_error: 'RATE_LIMIT', invalid_request_error: 'REQUEST_FORMAT',
        ENOTFOUND: 'NETWORK', ECONNREFUSED: 'NETWORK', ECONNRESET: 'NETWORK', ETIMEDOUT: 'NETWORK',
        CERT_HAS_EXPIRED: 'TLS', UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS', DEPTH_ZERO_SELF_SIGNED_CERT: 'TLS',
    };
    if (engineErrorCode) {
        normalizedReason = codeReason[engineErrorCode];
        classificationInterpretation = nativeCode == null;
    } else if (httpStatus === 401 || httpStatus === 403) { normalizedReason = 'AUTH'; classificationBasis = 'HTTP'; }
    else if (httpStatus === 402) { normalizedReason = 'QUOTA'; classificationBasis = 'HTTP'; }
    else if (httpStatus === 429) { normalizedReason = 'RATE_LIMIT'; classificationBasis = 'HTTP'; }
    else {
        const rules = [
            ['MODEL_MAPPING', /model.{0,80}(?:not found|invalid|unknown|unsupported|does not exist)|(?:invalid|unknown|unsupported).{0,80}model/i],
            ['QUOTA', /quota|insufficient.balance|credit.balance/i],
            ['RATE_LIMIT', /rate.limit|too.many.requests/i],
            ['AUTH', /unauthorized|unauthenticated|authentication|invalid.api.key|no.api.key/i],
            ['TLS', /certificate|\bTLS\b|\bSSL\b/i],
            ['NETWORK', /ECONN|ENOTFOUND|ETIMEDOUT|fetch failed/i],
            ['REQUEST_FORMAT', /invalid.request|malformed.request|invalid.parameter/i],
        ];
        const matched = rules.find(([, pattern]) => pattern.test(message));
        if (matched) { normalizedReason = matched[0]; classificationInterpretation = true; }
    }
    return { errorOrigin, normalizedReason, classificationBasis, classificationInterpretation,
        httpStatus, httpStatusSource: httpStatus === null ? 'UNKNOWN' : 'ENGINE_FIELD', engineErrorCode };
}

function retainFailure(previous, next) {
    if (!previous) return next;
    if (next.normalizedReason === 'UNKNOWN' && previous.normalizedReason !== 'UNKNOWN') return previous;
    return { ...next, httpStatus: next.httpStatus ?? previous.httpStatus,
        httpStatusSource: next.httpStatus === null ? previous.httpStatusSource : next.httpStatusSource };
}

export function onSessionEvent(handle, record, emit) {
    switch (record.type) {
        case 'compaction_end': {
            // The engine's own account of the boundary, result included: the
            // summary text, what the context held before the cut and which
            // entry it kept first. An aborted or failed compaction leaves no
            // `result` and draws no boundary, so nothing is written for it.
            // Measured: the RPC stream forwards this event but not the session
            // `entry_appended` for the compaction, so the result is the source.
            if (record.aborted || !record.result) return;
            const result = record.result;
            emit('compaction_checkpoint', {
                // The entry id is not on this event; the first kept entry is a
                // different fact and is not made to stand in for it.
                summaryRef: null,
                summary: typeof result.summary === 'string' ? result.summary : null,
                trigger: record.reason ?? null,
                preTokens: result.tokensBefore ?? null,
                native: {
                    firstKeptEntryId: result.firstKeptEntryId ?? null,
                    estimatedTokensAfter: result.estimatedTokensAfter ?? null,
                },
            });
            return;
        }
        case 'message_update': {
            const update = record.assistantMessageEvent;
            if (update?.type === 'text_delta') {
                emit('text_delta', { text: update.delta ?? '', native: { contentIndex: update.contentIndex } });
            } else if (update?.type === 'error') {
                handle.lastFailure = retainFailure(handle.lastFailure, classifyPiFailure(update.error));
                emit('error', { stage: 'provider', fatal: false, ...handle.lastFailure });
            }
            return;
        }
        case 'message_end': {
            const message = record.message;
            if (message?.role === 'assistant') {
                // An answer with content arrived. A message that carries none —
                // no text, no tool call — did not answer the user's request and
                // must not count as a successful turn.
                if (Array.isArray(message.content) && message.content.length > 0) handle.sawAssistant = true;
                // The engine's own word for how this message ended. Replaced on
                // every assistant message rather than accumulated, so an answer
                // that arrives after a refused attempt is an answer, not a
                // failure that a retry has already recovered from.
                handle.lastStopReason = message.stopReason ?? null;
                handle.runFailed = message.stopReason === 'error';
                if (message.stopReason === 'error') {
                    handle.lastFailure = retainFailure(handle.lastFailure, classifyPiFailure(message));
                    emit('error', { stage: 'assistant', fatal: false, ...handle.lastFailure });
                }
                const text = textOfMessage(message);
                if (text !== null) {
                    emit('text_done', { text, stopReason: message.stopReason ?? null });
                }
            }
            return;
        }
        case 'tool_execution_start': {
            // Arrives BEFORE the gate: hold it until a decision says otherwise.
            handle.bufferedStarts.set(record.toolCallId, {
                toolName: record.toolName,
                args: record.args,
            });
            return;
        }
        case 'tool_execution_end': {
            const buffered = handle.bufferedStarts.get(record.toolCallId);
            handle.bufferedStarts.delete(record.toolCallId);
            let decision = handle.decided.get(record.toolCallId) ?? null;
            handle.decided.delete(record.toolCallId);
            // A tool only ends after its gate returned, and the gate can only
            // return once the dialog is answered. A permission still pending here
            // means Pi resolved the dialog itself (its own deadline, or an abort)
            // and treated the call as not approved. Nothing is written back:
            // the engine has already moved on.
            if (buffered) {
                for (const entry of [...handle.pending.values()]) {
                    if (entry.toolCallId === record.toolCallId) {
                        decision = 'deny';
                        settlePermission(handle, entry, 'deny', 'engine_resolved', { silent: true });
                    }
                }
            }
            // A call no gate saw really ran, so its buffered start can be
            // released now. A gated call was already released by its allow.
            if (!decision && buffered) {
                emit('tool_start', {
                    operationId: record.toolCallId,
                    name: record.toolName ?? null,
                    // The contract's field for the call's arguments, whole; null
                    // when Pi reported none.
                    input: buffered.args ?? null,
                    gated: false,
                });
            }
            emit('tool_end', {
                // The engine's own call id, verbatim, and the same value the
                // matching start carried, so the two pair up in the journal.
                operationId: record.toolCallId,
                name: record.toolName ?? null,
                // The contract's names for a result: the outcome as a boolean,
                // and the result as a bounded rendering. The engine's own
                // spelling of its own field stays under `native`; whether a
                // refusal or a failure produced this outcome is in the journal
                // already, as the `permission_resolved` that preceded it.
                ok: record.isError !== true,
                preview: firstTextOf(record.result),
                // Absent when the tool never ran: Pi's own signal that a blocked
                // call was not executed.
                durationMs: record.durationMs ?? null,
                native: { isError: record.isError === true },
            });
            return;
        }
        case 'agent_start':
            handle.busy = true;
            handle.runSettled = false;
            // A new run carries its own outcome; nothing from the last one may
            // colour it.
            handle.lastStopReason = null;
            handle.runFailed = false;
            handle.lastFailure = null;
            handle.sawAssistant = false;
            return;
        case 'agent_settled': {
            handle.busy = false;
            handle.runSettled = true;
            const aborted = record.aborted === true;
            // The engine's own end signal, and the only thing that ends a run in
            // this adapter: a crash produces no run_finished at all.
            //
            // `agent_settled` says the loop stopped, not how the turn went, so
            // the outcome is carried from the last assistant message's own stop
            // reason: a turn whose message ended in an error produced no answer,
            // and a host that saw only "settled" would record the refusal as a
            // completed run with nothing in it (CONTRACT.md, `run_finished.ok`).
            emit('run_finished', {
                reason: aborted ? 'aborted' : (!handle.sawAssistant ? 'no_answer' : (handle.runFailed ? 'error' : 'settled')),
                // The engine's own word for the stop, kept alongside the
                // adapter's summary of it.
                stopReason: handle.lastStopReason ?? null,
                // An engine that settled without producing an assistant
                // message did not answer: it may have dropped the request or
                // refused it without a message, and the record must not turn
                // either into a completed turn.
                ok: !handle.runFailed && handle.sawAssistant,
                failureDiagnosis: handle.runFailed ? handle.lastFailure ?? null : null,
                aborted,
            });
            return;
        }
        case 'auto_retry_end': {
            if (record.success === false) {
                handle.lastFailure = retainFailure(handle.lastFailure, classifyPiFailure(record.finalError));
                emit('error', { stage: 'retry', fatal: false, ...handle.lastFailure });
            }
            return;
        }
        default:
            return;
    }
}

function onExtensionUI(handle, record, emit) {
    if (record.method === 'notify' && record.message === 'PI-WRITE-GATE-READY') {
        handle.writeGateReady = true;
        return;
    }
    if (record.method !== 'confirm') {
        // notify / setStatus / setWidget and friends are fire-and-forget.
        return;
    }
    const payload = parseGatePayload(record.message);
    if (!payload) {
        // A confirm this adapter did not open. Nothing can approve it, so the
        // dialog is dismissed, which Pi reads as "no".
        write(handle, { type: 'extension_ui_response', id: record.id, cancelled: true });
        return;
    }

    const requestId = record.id; // the wire id is the only id we can answer
    const entry = {
        requestId,
        wireId: record.id,
        toolName: payload.toolName ?? record.title ?? 'unknown',
        toolCallId: payload.toolCallId ?? null,
        inputPreview: payload.preview ?? '',
        digest: payload.digest ?? digestOf(payload.toolName, payload.input),
        native: {
            engineRequestId: record.id,
            extensionRequestId: payload.requestId ?? null,
            input: payload.input ?? null,
            cwd: payload.cwd ?? null,
            title: record.title ?? null,
            timeoutHintMs: record.timeout ?? null,
        },
        settled: false,
        timer: null,
    };
    handle.pending.set(requestId, entry);

    emit('permission_request', {
        requestId,
        // The engine's own id for the call this question is about, matching the
        // `operationId` its released `tool_start` will carry — see the same
        // field in the Claude adapter for why a host needs it.
        operationId: entry.toolCallId ?? null,
        toolName: entry.toolName,
        inputPreview: entry.inputPreview,
        digest: entry.digest,
        native: entry.native,
    });

    // The adapter owns the deadline: silence from the host is a deny.
    entry.timer = setTimeout(() => {
        settlePermission(handle, entry, 'deny', 'adapter_timeout');
    }, handle.permissionTimeoutMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
}

function settlePermission(handle, entry, decision, reason, { silent = false } = {}) {
    if (entry.settled) return; // rule 3: one decision per request
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    handle.pending.delete(entry.requestId);

    // Pi reads `confirmed: true` as allow and anything else as deny. An explicit
    // deny is sent as `confirmed: false`; an unanswered request is cancelled.
    if (!silent) {
        const body = decision === 'allow'
            ? { type: 'extension_ui_response', id: entry.wireId, confirmed: true }
            : reason === 'host'
                ? { type: 'extension_ui_response', id: entry.wireId, confirmed: false }
                : { type: 'extension_ui_response', id: entry.wireId, cancelled: true };
        write(handle, body);
    }

    handle.emit('permission_resolved', {
        requestId: entry.requestId,
        decision,
        reason,
        toolName: entry.toolName,
    });

    // Released last, so the journal always reads
    // permission_request -> permission_resolved -> tool_start -> tool_end.
    if (entry.toolCallId && decision === 'allow') {
        handle.decided.set(entry.toolCallId, decision);
        const buffered = handle.bufferedStarts.get(entry.toolCallId);
        handle.bufferedStarts.delete(entry.toolCallId);
        if (buffered) {
            handle.emit('tool_start', {
                operationId: entry.toolCallId,
                name: entry.toolName,
                // The contract's field for the call's arguments, whole; null
                // when Pi reported none.
                input: buffered.args ?? null,
                gated: true,
            });
        }
    } else if (entry.toolCallId) {
        handle.decided.set(entry.toolCallId, decision);
    }
}

// --- request/response plumbing ----------------------------------------------

function write(handle, record) {
    if (handle.exited) return;
    try {
        handle.child.stdin.write(`${JSON.stringify(record)}\n`);
        if (handle.onRawCommand) {
            try {
                handle.onRawCommand(record);
            } catch {
                /* a debug tap must not break the run */
            }
        }
    } catch (error) {
        handle.emit('error', { stage: 'stdin_write', message: String(error), fatal: false });
    }
}

/** Send one command and await its matching `response` record. */
function request(handle, typeOrCommand, extra = {}) {
    const command = typeof typeOrCommand === 'string'
        ? { id: randomUUID(), type: typeOrCommand, ...extra }
        : typeOrCommand;
    return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
            handle.waiters.delete(command.id);
            rejectPromise(new Error(`pi rpc: no response to ${command.type} within ${RPC_COMMAND_TIMEOUT_MS}ms`));
        }, RPC_COMMAND_TIMEOUT_MS);
        handle.waiters.set(command.id, (record) => {
            clearTimeout(timer);
            if (record.success === false) {
                const error = new Error('pi_rpc_rejected');
                error.smokeDiagnosis = classifyPiFailure(record.error, { errorOrigin: 'LOCAL_VALIDATION' });
                rejectPromise(error);
                return;
            }
            resolvePromise(record);
        });
        write(handle, command);
    });
}

export function createAdapter() {
    return adapter;
}

export function createProfileAdapter({ connection, env, agentDir, sessionDir, runtimePath, cliPath, textDelegation = null, restrictedWrite = null }) {
    if (restrictedWrite && textDelegation) throw new Error('WRITE_SCOPE_BLOCKED');
    if (textDelegation) {
        assertScratchPath(textDelegation.extensionPath, 'Pi text delegation extension');
        if (typeof textDelegation.endpoint !== 'string' || !textDelegation.endpoint.startsWith('\\\\.\\pipe\\vannevar-')) throw new Error('delegation_binding_refused');
    }
    const config = connection.executionBinding.piProviderConfig;
    if (!config || connection.profile !== 'glm') throw new Error('profile_binding_refused');
    assertScratchPath(agentDir, 'Pi profile home');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { anthropic: config } }), { flag: 'wx' });
    return {
        ...adapter,
        requiresDelegationAvailability: Boolean(textDelegation),
        start: (options) => adapter.start({ ...options, agentDir, sessionDir, runtimePath, cliPath,
            env: { ...env, ...(textDelegation ? { VANNEVAR_DELEGATION_PIPE: textDelegation.endpoint } : {}) },
            extraArgs: textDelegation ? ['--extension', textDelegation.extensionPath, '--tools', 'mcp__delegator__run_agent'] : [],
            textOnlySession: !restrictedWrite, restrictedWrite,
            selection: { providerProfileId: 'anthropic', modelId: config.models[0].id },
        }),
    };
}

export default adapter;
