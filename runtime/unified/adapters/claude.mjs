// Adapter: Claude Code CLI, driven as a child process over stdin/stdout.
//
// The CLI is not driven through its SDK. It is started with
// `--input-format stream-json --output-format stream-json` and answers with one
// JSON frame per line, so the adapter owns the process and can point it at its
// own configuration home (see the isolation note in core/CONTRACT.md).
//
// Two undocumented details were established by experiment against the installed
// CLI and are load-bearing here:
//
//   * A host permission prompt surface is only opened by
//     `--permission-prompt-tool stdio`. Without it the CLI never emits a
//     `can_use_tool` control request: an "ask" decision is terminal and the
//     tool is denied. `--permission-prompts host` alone is not enough.
//   * The control stream must stay open for the whole run. A stdin EOF makes
//     every pending prompt fail with `AbortError: Stream closed`.
//
// Frames observed and mapped (evidence/exp*.raw.txt):
//   system/init              -> session_bound
//   assistant (text)         -> text_done
//   stream_event(text_delta) -> text_delta      (with --include-partial-messages)
//   assistant (tool_use)     -> held, then tool_start. The CLI announces a call
//                               before it asks, so the announcement waits for the
//                               allow that releases it — or for the call's own
//                               end, when no gate saw it (contract rule 5)
//   user      (tool_result)  -> tool_end
//   control_request/can_use_tool -> permission_request
//   system/permission_denied -> permission_resolved (deny, no host involved)
//   result                   -> run_finished
//
// `fatal` on an `error` is claimed only when there is no engine left to speak:
// a spawn that produced no process, or an exit without a result frame.
// Everything else — stderr noise, an unparsable frame, an unsupported control
// request, a failed stdin write — is a diagnostic (`fatal: false`), because the
// end of a run is the engine's to announce and a host that tears a session down
// on a diagnostic destroys healthy sessions.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { createEventLog } from '../core/canonical.mjs';
import { assertIsolatedLaunch, childEnvironment } from '../core/isolation.mjs';

export const ENGINE_ID = 'anthropic/claude';
// The revision of core/CONTRACT.md this adapter implements: `inheritedContext`
// is delivered as an appended system prompt at launch and acknowledged with a
// `context_inherited` event, which is revision 0.2.
export const ADAPTER_VERSION = '0.2.0';

const DEFAULT_PERMISSION_TIMEOUT_MS = 120_000;
const DEFAULT_CLOSE_GRACE_MS = 5_000;
const PREVIEW_CHARS = 400;

// `claude` on PATH is a POSIX sh shim. Node cannot spawn it on Windows without
// a shell, so resolve the native binary the shim forwards to.
function resolveCliPath() {
    if (process.env.SPIKE_CLAUDE_BIN) return process.env.SPIKE_CLAUDE_BIN;
    if (process.platform !== 'win32') return 'claude';
    const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
    for (const dir of dirs) {
        if (existsSync(join(dir, 'claude.exe'))) return join(dir, 'claude.exe');
    }
    for (const dir of dirs) {
        if (!existsSync(join(dir, 'claude.cmd'))) continue;
        const native = join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
        if (existsSync(native)) return native;
    }
    return 'claude';
}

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
    let canonical;
    try {
        canonical = JSON.stringify(input, Object.keys(input || {}).sort());
    } catch {
        canonical = String(input);
    }
    return createHash('sha256').update(`${toolName}\n${canonical}`).digest('hex');
}

export function writePermissionSpec({ path, content }) {
    if (typeof path !== 'string' || typeof content !== 'string') throw new Error('WRITE_SCOPE_BLOCKED');
    const input = Object.freeze({ file_path: path, content });
    return Object.freeze({
        engineId: ENGINE_ID,
        toolName: 'Write',
        input,
        digest: digestOf('Write', input),
        sideEffectGateRequirement: Object.freeze([
            Object.freeze({ capability: 'permission_gate.available', equals: true }),
        ]),
    });
}

export function createAdapter(options = {}) {
    const cliPath = options.cliPath || resolveCliPath();
    const permissionTimeoutMs = options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    const closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
    const rawSink = options.rawSink || null; // (direction, line) => void, for evidence capture
    const spawnImpl = options.spawnImpl ?? spawn;
    const restrictedWrite = options.restrictedWrite ?? null;
    if (restrictedWrite && (restrictedWrite.toolName !== 'Write' || restrictedWrite.engineId !== ENGINE_ID
        || !restrictedWrite.input || Object.keys(restrictedWrite.input).sort().join(',') !== 'content,file_path')) {
        throw new Error('WRITE_SCOPE_BLOCKED');
    }

    return {
        manifest() {
            return {
                engineId: ENGINE_ID,
                displayName: 'Claude Code CLI',
                adapterVersion: ADAPTER_VERSION,
                capabilities: {
                    streaming: true,
                    tools: true,
                    native_resume: true,
                    session_listing: false,
                    // `prompt()` is a contract call, not a capability the engine
                    // grants, so a rendered projection is always deliverable as
                    // ordinary text. Only what the engine itself resumes is
                    // declared (core/CONTRACT.md, "Context ingress").
                    context_ingress: ['native_resume'],
                    // Optional, from the deployment: the largest projection this
                    // adapter's engine should be handed, in characters. The
                    // window belongs to the model the engine actually runs,
                    // which the host's environment can override, so the adapter
                    // does not derive a number it would be guessing at; a
                    // caller that knows the window supplies it.
                    ...(options.contextBudgetChars ? { context_budget: options.contextBudgetChars } : {}),
                    // Measured, not assumed: the gate exists only under
                    // --permission-prompt-tool stdio, and the CLI consults the
                    // host only for the calls its own permission layer
                    // classifies as "ask". A call its policy already allows
                    // never reaches the host, so this is not a fail-closed gate
                    // over side effects and a real guarantee needs an explicit
                    // launch policy on top of it. Which calls are "ask" follows
                    // from the permission mode the CLI is launched in: its
                    // `auto` mode resolves them itself and asks nothing, so a
                    // host that wants the gate has to name a mode — and check
                    // the mode the engine reports it is in, which `ready()`
                    // returns (core/CONTRACT.md, "A gate is a launch, not an
                    // engine"). This declaration on its own says nothing about
                    // whether a gate was switched on.
                    //
                    // `attestation: 'engine_mode'` is what turns that from a
                    // caveat into a check: the gate belongs to the engine's own
                    // permission layer here, so the engine's report of the mode
                    // it is running in is the evidence, and a host compares it
                    // against `gatedModes` rather than against the mode it
                    // asked for — the two do not even spell the same.
                    //
                    // The list is short because it is measured. A `manual`
                    // launch was measured to ask (one request, no side effect)
                    // and to report `default`; a launch with no mode flag was
                    // measured to ask nothing and to report `auto`, and the
                    // side effect landed. Modes nobody has measured are not on
                    // the list, and a mode that is not on it fails the check —
                    // which is the correct direction for a gate: an assumption
                    // that a mode asks is exactly the assumption this finding
                    // was made of.
                    permission_gate: {
                        available: true,
                        coverage: 'engine_classified',
                        enforced_by: 'combination',
                        attestation: 'engine_mode',
                        gatedModes: ['default'],
                    },
                },
            };
        },

        async start({
            logicalSessionId,
            segmentId,
            cwd,
            selection = {},
            nativeSessionRef,
            inheritedContext = null,
            contextAcceptancePreflight = false,
            onSpawn = null,
            onEvent = () => {},
        }) {
            if (!options.configDir) throw new Error('adapter: isolated Claude configDir is required');
            if (!cwd) throw new Error('adapter: isolated Claude cwd is required');
            assertIsolatedLaunch({ cwd, claudeConfigDir: options.configDir });
            const log = createEventLog({ logicalSessionId });
            const emit = (type, payload) => {
                const event = log.emit(segmentId, ENGINE_ID, type, payload);
                onEvent(event);
                return event;
            };

            const args = [
                '--print',
                '--verbose',
                '--input-format', 'stream-json',
                '--output-format', 'stream-json',
                '--include-partial-messages',
                '--permission-prompts', 'host',
                // The only way to make the CLI route an ask to the host over
                // stdio; the SDK passes exactly this when canUseTool is set.
                '--permission-prompt-tool', 'stdio',
            ];
            if (selection.modelId) args.push('--model', selection.modelId);
            if (options.extraArgs && !Array.isArray(options.extraArgs)) throw new Error('adapter: extraArgs must be an array');
            const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs.slice() : [];
            if (restrictedWrite) {
                const forbidden = new Set([
                    '--allowedTools', '--allowed-tools', '--dangerously-skip-permissions',
                    '--allow-dangerously-skip-permissions', '--permission-mode', '--permission-prompt-tool',
                    '--permission-prompts',
                ]);
                const cleaned = [];
                for (let index = 0; index < extraArgs.length; index += 1) {
                    const arg = String(extraArgs[index]);
                    const flag = arg.split('=', 1)[0];
                    if (flag === '--bare') continue;
                    if (flag === '--tools' || flag === '--max-turns') {
                        if (!arg.includes('=')) index += 1;
                        continue;
                    }
                    if (forbidden.has(flag)) throw new Error('WRITE_SCOPE_BLOCKED');
                    cleaned.push(extraArgs[index]);
                }
                args.push(...cleaned, '--tools', 'Write', '--permission-mode', 'manual');
            } else {
                args.push(...extraArgs);
            }
            if (contextAcceptancePreflight) args.push('--tools', '');
            if (nativeSessionRef) args.push(`--resume=${nativeSessionRef}`);
            if (!options.persistSessions) args.push('--no-session-persistence');

            const env = childEnvironment({
                homeDir: options.configDir,
                tempDir: options.tempDir ?? join(options.configDir, 'tmp'),
                passThrough: options.passThroughEnv ?? [],
                extraEnv: options.env ?? {},
            });
            env.CLAUDE_CONFIG_DIR = options.configDir;
            for (const marker of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT']) delete env[marker];

            const child = spawnImpl(cliPath, args, {
                cwd,
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
                shell: false,
            });
            if (typeof onSpawn === 'function') child.once('spawn', () => onSpawn(child));

            const handle = {
                logicalSessionId,
                segmentId,
                cwd,
                child,
                args,
                log,
                emit,
                closed: false,
                exited: false,
                exitInfo: null,
                nativeSessionRef: nativeSessionRef ?? null,
                // Context this segment inherits, delivered with the first turn
                // it is given and not before (core/CONTRACT.md,
                // `inheritedContext`). Nothing is said to the engine at launch:
                // this CLI restores the system prompt of the session it resumes,
                // so a launch-time channel cannot carry anything into a resumed
                // segment at all — measured, both with `--append-system-prompt`
                // and with `--append-system-prompt-file`. The turn is the only
                // channel that always works.
                pendingInheritance: inheritedContext && inheritedContext.text ? { ...inheritedContext } : null,
                // The engine's own report of the mode it is running in, from its
                // init frame, and whether that frame has arrived at all. Never
                // filled in from the arguments this adapter passed, and the two
                // are kept apart because "the engine reports no mode" and "the
                // engine has not said yet" are different answers (see `ready`).
                permissionMode: null,
                permissionModeKnown: false,
                launchedPermissionMode: args.includes('--permission-mode')
                    ? (args[args.indexOf('--permission-mode') + 1] ?? null) : null,
                cliVersion: null,
                pending: new Map(), // requestId -> { timer, settled, promise, resolve }
                controlWaiters: new Map(), // requestId -> resolve for adapter-sent control requests
                answered: new Set(), // requestIds already decided, to tell a second answer from an unknown one
                // The CLI announces a tool call in the assistant frame before it
                // asks the host, so the announcement is held here and published
                // only when the call is released — by an allow, or by its own end
                // when no gate saw it. Publishing it on arrival would make the
                // journal say a tool started and then say it was denied.
                held: new Map(), // operationId -> the tool_use block waiting for a decision
                settledStarts: new Set(), // operationIds whose start is already decided
                currentTurn: null,
                textSeenThisMessage: false,
                seqOfLastEvent: () => log.lastSeq,
            };

            const onLine = (raw) => {
                if (rawSink) rawSink('out', raw);
                let frame;
                try {
                    frame = JSON.parse(raw);
                } catch {
                    emit('error', {
                        kind: 'unparsable_frame',
                        message: 'a line on stdout was not a JSON frame',
                        fatal: false,
                        preview: preview(raw),
                    });
                    return;
                }
                mapFrame(handle, frame);
            };

            let stdoutBuf = '';
            child.stdout.on('data', (chunk) => {
                stdoutBuf += chunk.toString('utf8');
                let idx;
                while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
                    const line = stdoutBuf.slice(0, idx);
                    stdoutBuf = stdoutBuf.slice(idx + 1);
                    if (line.trim()) onLine(line);
                }
            });

            child.stderr.on('data', (chunk) => {
                const text = chunk.toString('utf8');
                if (rawSink) rawSink('err', text);
                // The CLI writes diagnostics here that do not end the run
                // (deprecations, model notices). Surfaced as a diagnostic so a
                // host can journal it without treating the run as dead.
                emit('error', { kind: 'stderr', message: preview(text), fatal: false });
            });

            child.on('error', (err) => {
                handle.exited = true;
                emit('error', { kind: 'spawn_failed', message: err.message, fatal: true });
            });

            child.on('exit', (code, signal) => {
                handle.exited = true;
                handle.exitInfo = { code, signal };
                for (const requestId of [...handle.pending.keys()]) {
                    settle(handle, requestId, 'deny', { reason: 'engine_exit' });
                }
                if (handle.closed) return;
                emit('error', {
                    kind: 'unexpected_exit',
                    message: 'engine exited without a result frame',
                    fatal: true,
                    code,
                    signal,
                });
                handle.closed = true;
            });

            if (restrictedWrite) {
                const requestId = randomId();
                let mode;
                try {
                    const response = await new Promise((resolve, reject) => {
                        const timer = setTimeout(() => {
                            handle.controlWaiters.delete(requestId);
                            reject(new Error('PERMISSION_MODE_UNAVAILABLE'));
                        }, 10_000);
                        if (timer.unref) timer.unref();
                        handle.controlWaiters.set(requestId, (frame) => {
                            clearTimeout(timer);
                            resolve(frame);
                        });
                        if (!writeStdin(handle, { type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } })) {
                            clearTimeout(timer);
                            handle.controlWaiters.delete(requestId);
                            reject(new Error('PERMISSION_MODE_UNAVAILABLE'));
                        }
                    });
                    mode = response?.response?.response?.current_permission_mode;
                } catch (error) {
                    try { handle.child.kill(); } catch { /* already gone */ }
                    handle.closed = true;
                    throw error;
                }
                if (typeof mode !== 'string') {
                    try { handle.child.kill(); } catch { /* already gone */ }
                    handle.closed = true;
                    throw new Error('PERMISSION_MODE_UNAVAILABLE');
                }
                handle.permissionMode = mode;
                handle.permissionModeKnown = true;
            }

            return handle;
        },

        async prompt(handle, text) {
            assertOpen(handle);
            // The engine names no turn on the wire before it starts one, so the
            // host assigns the run id and records the engine's own turn
            // identifiers under `payload.native` when they arrive (the assistant
            // message id, the result frame's uuid). `runId` is therefore the
            // host's join key for the turn, not a value the engine supplies.
            const runId = randomId();
            // The inherited context goes into this turn, ahead of the host's own
            // text, and the acknowledgement is written first: the contract asks
            // for the delivery to be visible before the turn it belongs to, so a
            // reader can see the turn had the context rather than infer it
            // (core/CONTRACT.md, `inheritedContext`).
            const inheritance = handle.pendingInheritance;
            if (inheritance) {
                handle.pendingInheritance = null;
                handle.pendingInheritanceDelivered = {
                    fromSeq: inheritance.fromSeq ?? null,
                    toSeq: inheritance.toSeq ?? null,
                    bytes: inheritance.text.length,
                    method: 'first_turn_prefix',
                };
                handle.emit('context_inherited', {
                    fromSeq: handle.pendingInheritanceDelivered.fromSeq,
                    toSeq: handle.pendingInheritanceDelivered.toSeq,
                    bytes: handle.pendingInheritanceDelivered.bytes,
                    method: handle.pendingInheritanceDelivered.method,
                });
            }
            const delivered = inheritance ? `${inheritance.text}\n\n${text}` : text;
            handle.currentTurn = { runId, textPreview: preview(text) };
            handle.emit('run_started', {
                runId,
                // The user's side of the turn, under the contract's own field
                // name. A host hands this call arbitrary text — a handoff
                // projection can be tens of kilobytes — so only a bounded form
                // is stored, and `truncated` says which of the two a reader has
                // rather than a second field name saying it.
                text: preview(text),
                truncated: text.length > PREVIEW_CHARS,
                // The turn the engine was given is longer than the host's text
                // when this segment inherited something, and that is a fact
                // about the turn, so it is stated here rather than inferred
                // from the copy of the projection in another record.
                native: { textChars: delivered.length, inheritedChars: inheritance ? inheritance.text.length : 0 },
            });
            writeStdin(handle, {
                type: 'user',
                message: { role: 'user', content: [{ type: 'text', text: delivered }] },
            });
        },

        /**
         * What this adapter can say about the engine it is driving, in two
         * answers that are not the same question.
         *
         * `ok` is whether the target is alive and usable, and it is answered
         * from the process alone. It must not be answered from `system/init`,
         * for a measured reason: this CLI announces nothing until it is given
         * something on stdin, so a freshly started target is usable while it is
         * still silent, and a host that took the silence for death would refuse
         * every switch to a Claude target (CONTRACT.md, `ready`).
         *
         * `permissionMode` is the engine's own report of the mode it is actually
         * running in, taken from its init frame and carried out verbatim. It is
         * the only evidence a host has that the gate it asked for exists: the
         * same binary resolves permission questions itself in its `auto` mode
         * and never asks the host, and an ungated run ends with the same exit
         * code, and the same kind of journal, as a gated one
         * (core/CONTRACT.md, "A gate is a launch, not an engine").
         *
         * The key is present only once that frame has arrived. Until then the
         * honest answer is that the adapter does not know, and it says so by
         * leaving the key out rather than by answering `null` — which would be
         * the engine's own claim that it reports no mode at all, and this
         * adapter must not make that claim on the engine's behalf.
         */
        async ready(handle) {
            assertHandle(handle);
            const alive = !handle.exited && !handle.closed;
            const answer = {
                ok: alive,
                reason: alive ? null : 'the engine process is no longer running',
            };
            if (handle.permissionModeKnown) answer.permissionMode = handle.permissionMode ?? null;
            return answer;
        },

        permissionWrite(handle, requestId) {
            const entry = handle?.pending?.get(requestId);
            if (!entry || typeof entry.toolName !== 'string') return null;
            return { toolName: entry.toolName, input: entry.input, digest: entry.digest };
        },

        runtimeInfo(handle) {
            return {
                engineId: ENGINE_ID,
                cliVersion: handle?.cliVersion ?? null,
                permissionMode: handle?.permissionModeKnown ? (handle.permissionMode ?? null) : null,
                launchedPermissionMode: handle?.launchedPermissionMode ?? null,
            };
        },

        async resolvePermission(handle, requestId, decision) {
            assertHandle(handle);
            const entry = handle.pending.get(requestId);
            if (!entry) {
                // Never allow. A decision is valid once and only for the
                // requestId it answers, so an unknown or already-decided id is
                // refused and recorded rather than silently dropped.
                const reason = handle.answered.has(requestId)
                    ? 'second_answer_ignored'
                    : 'unknown_request_id';
                handle.emit('permission_resolved', {
                    requestId,
                    decision: 'deny',
                    reason,
                });
                return { accepted: false, decision: 'deny', reason };
            }
            const normalized = decision === 'allow' ? 'allow' : 'deny';
            settle(handle, requestId, normalized, { reason: 'host_answer' });
            return { accepted: true, decision: normalized };
        },

        async interrupt(handle) {
            assertOpen(handle);
            const requestId = randomId();
            for (const pendingId of [...handle.pending.keys()]) {
                settle(handle, pendingId, 'deny', { reason: 'interrupted' });
            }
            writeStdin(handle, {
                type: 'control_request',
                request_id: requestId,
                request: { subtype: 'interrupt' },
            });
            return requestId;
        },

        async close(handle) {
            if (!handle || handle.closed) return;
            // Settle first: closing the handle would make the deny unwritable
            // and leave the engine waiting on a prompt nobody will answer.
            for (const requestId of [...handle.pending.keys()]) {
                settle(handle, requestId, 'deny', { reason: 'adapter_closed' });
            }
            handle.closed = true;
            try {
                handle.child.stdin.end();
            } catch {
                /* already gone */
            }
            if (handle.exited) return;
            await new Promise((resolve) => {
                const timer = setTimeout(() => {
                    try {
                        handle.child.kill();
                    } catch {
                        /* already gone */
                    }
                    resolve();
                }, closeGraceMs);
                handle.child.once('exit', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        },
    };

    // ---- internals -------------------------------------------------------

    function settle(handle, requestId, decision, { reason }) {
        const entry = handle.pending.get(requestId);
        if (!entry || entry.settled) return;
        entry.settled = true;
        clearTimeout(entry.timer);
        handle.pending.delete(requestId);
        handle.answered.add(requestId);

        const response = decision === 'allow'
            ? { behavior: 'allow', updatedInput: entry.input, toolUseID: entry.toolUseId }
            : {
                behavior: 'deny',
                message: `denied (${reason})`,
                interrupt: false,
                toolUseID: entry.toolUseId,
            };
        // Observed accepted shape: the request_id sits inside `response`, not at
        // the frame's top level. A flat frame is silently dropped by the CLI.
        writeStdin(handle, {
            type: 'control_response',
            response: { subtype: 'success', request_id: requestId, response },
        });
        entry.resolve({ requestId, decision, reason });
        handle.emit('permission_resolved', { requestId, decision, reason });

        // Released last, so the journal always reads
        // permission_request -> permission_resolved -> tool_start -> tool_end.
        // A denied call is never published at all: a start followed by a denial
        // is a journal nobody can trust.
        if (decision === 'allow') publishHeldStart(handle, entry.toolUseId);
        else withholdHeldStart(handle, entry.toolUseId);
    }

    /**
     * A tool_use announcement held until its call is released. `settledStarts`
     * is what keeps a repeated announcement of the same call — the CLI sends the
     * assistant frame more than once — from publishing a second start.
     */
    function holdStart(handle, block, frame) {
        const operationId = block.id ?? null;
        if (operationId === null || handle.settledStarts.has(operationId)) return;
        handle.held.set(operationId, {
            name: block.name ?? null,
            input: block.input,
            messageId: frame.message?.id,
            model: frame.message?.model,
            frameUuid: frame.uuid,
        });
    }

    function publishHeldStart(handle, operationId) {
        if (operationId == null) return;
        const held = handle.held.get(operationId);
        if (!held) return;
        handle.held.delete(operationId);
        handle.settledStarts.add(operationId);
        handle.emit('tool_start', {
            // The engine's own call id, verbatim: the same value the matching
            // tool_result names, which is what pairs a start with its end.
            operationId,
            name: held.name,
            // The call's arguments, whole, under the contract's own field: what
            // a projection needs to describe what the call did. The engine's own
            // spelling of the same fact stays under `native`, where nothing
            // outside this adapter may read it.
            input: held.input ?? null,
            inputPreview: preview(held.input),
            native: { input: held.input, model: held.model, messageId: held.messageId, frameUuid: held.frameUuid },
        });
    }

    function withholdHeldStart(handle, operationId) {
        if (operationId == null) return;
        handle.held.delete(operationId);
        handle.settledStarts.add(operationId);
    }

    function writeStdin(handle, object) {
        if (handle.exited || handle.closed) return false;
        try {
            handle.child.stdin.write(`${JSON.stringify(object)}\n`);
            return true;
        } catch (err) {
            handle.emit('error', { kind: 'stdin_write_failed', message: err.message, fatal: false });
            return false;
        }
    }

    function openPermission(handle, frame) {
        const request = frame.request || {};
        const requestId = frame.request_id;
        const toolName = request.tool_name || 'unknown';
        const input = request.input;
        const digest = digestOf(toolName, input);

        if (handle.pending.has(requestId)) {
            // Duplicate request for an id we are already holding: deny the new
            // one immediately rather than letting two answers race.
            withholdHeldStart(handle, request.tool_use_id);
            handle.emit('permission_resolved', {
                requestId,
                decision: 'deny',
                reason: 'duplicate_request_id',
            });
            return;
        }

        // The timeout is the adapter's own; the host is never trusted to answer.
        const timer = setTimeout(() => {
            settle(handle, requestId, 'deny', { reason: 'timeout' });
        }, permissionTimeoutMs);
        if (timer.unref) timer.unref();

        let resolveDecision;
        const decisionPromise = new Promise((resolve) => {
            resolveDecision = resolve;
        });

        handle.pending.set(requestId, {
            timer,
            settled: false,
            toolName,
            input,
            digest,
            toolUseId: request.tool_use_id,
            promise: decisionPromise,
            resolve: resolveDecision,
        });

        handle.emit('permission_request', {
            requestId,
            // The engine's own id for the call this question is about, which is
            // the same id the released call will carry into its `tool_start`.
            // Without it a host cannot tell which call an allow released, and
            // therefore cannot tell a call it released from one nobody asked
            // about — which is the only way a session that requires a gate can
            // notice an engine running without one.
            operationId: request.tool_use_id ?? null,
            toolName,
            inputPreview: preview(input),
            digest,
            native: {
                displayName: request.display_name,
                description: request.description,
                blockedPath: request.blocked_path,
                permissionSuggestions: request.permission_suggestions,
                toolUseId: request.tool_use_id,
            },
        });
    }

    function mapFrame(handle, frame) {
        switch (frame.type) {
            case 'system': {
                if (frame.subtype === 'init') {
                    handle.nativeSessionRef = frame.session_id ?? null;
                    handle.permissionMode = frame.permissionMode ?? null;
                    handle.cliVersion = frame.claude_code_version ?? null;
                    // The engine has now spoken, so its report of the mode is a
                    // report and not a guess; `ready` may carry it from here on.
                    handle.permissionModeKnown = true;
                    handle.emit('session_bound', {
                        // The engine's own id, from what the engine announced:
                        // never a value the host chose, and the only one safe to
                        // hand back as a resume hint.
                        nativeSessionRef: frame.session_id ?? null,
                        native: {
                            sessionId: frame.session_id,
                            model: frame.model,
                            permissionMode: frame.permissionMode,
                            cwd: frame.cwd,
                            claudeCodeVersion: frame.claude_code_version,
                            apiKeySource: frame.apiKeySource,
                            capabilities: frame.capabilities,
                        },
                    });
                    return;
                }
                if (frame.subtype === 'permission_denied') {
                    handle.emit('permission_resolved', {
                        requestId: null,
                        decision: 'deny',
                        reason: 'engine_denied_without_asking_host',
                        toolName: frame.tool_name,
                        native: { message: frame.message, toolUseId: frame.tool_use_id },
                    });
                    return;
                }
                if (frame.subtype === 'compact_boundary') {
                    // The engine's own decision about what it will keep sending.
                    // Without this record the journal describes a conversation
                    // that silently forgot its earlier turns, and a projection
                    // into another engine replays exactly what this one dropped.
                    // `summaryRef` is the boundary's own id: the engine sends no
                    // summary text on the stream, and the host does not invent
                    // one (core/CONTRACT.md, `compaction_checkpoint`).
                    const metadata = frame.compact_metadata ?? {};
                    handle.emit('compaction_checkpoint', {
                        summaryRef: typeof frame.uuid === 'string' ? frame.uuid : null,
                        trigger: metadata.trigger ?? null,
                        preTokens: metadata.pre_tokens ?? null,
                        native: {
                            postTokens: metadata.post_tokens ?? null,
                            cumulativeDroppedTokens: metadata.cumulative_dropped_tokens ?? null,
                            durationMs: metadata.duration_ms ?? null,
                            preservedMessages: metadata.preserved_messages ?? null,
                            preservedSegment: metadata.preserved_segment ?? null,
                            sessionId: frame.session_id ?? null,
                            parentUuid: frame.logical_parent_uuid ?? null,
                        },
                    });
                    return;
                }
                return; // hook_started/hook_response/thinking_tokens: not canonical
            }

            case 'stream_event': {
                const event = frame.event || {};
                if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
                    handle.emit('text_delta', { text: event.delta.text });
                }
                return;
            }

            case 'assistant': {
                const content = frame.message?.content || [];
                for (const block of content) {
                    if (block.type === 'tool_use') {
                        // Held, not published: see `holdStart`.
                        holdStart(handle, block, frame);
                    } else if (block.type === 'text' && block.text) {
                        handle.emit('text_done', {
                            text: block.text,
                            native: { messageId: frame.message?.id, frameUuid: frame.uuid, model: frame.message?.model },
                        });
                    }
                }
                return;
            }

            case 'user': {
                const content = frame.message?.content || [];
                for (const block of content) {
                    if (block.type !== 'tool_result') continue;
                    // A call no gate saw really ran, and its end is the proof: its
                    // held start is published here, immediately before the end, so
                    // the pair is complete in the journal and no start is ever
                    // invented for a call that was withheld.
                    publishHeldStart(handle, block.tool_use_id ?? null);
                    handle.emit('tool_end', {
                        operationId: block.tool_use_id ?? null,
                        ok: !block.is_error,
                        preview: preview(block.content),
                        native: { isError: !!block.is_error, meta: frame.tool_result_meta },
                    });
                }
                return;
            }

            case 'control_request': {
                const subtype = frame.request?.subtype;
                if (subtype === 'can_use_tool') {
                    openPermission(handle, frame);
                    return;
                }
                // Nothing else is expected from this CLI in headless mode; answer
                // with an error so a pending request never blocks the stream.
                handle.emit('error', {
                    kind: 'unsupported_control_request',
                    message: `unsupported control request: ${subtype}`,
                    fatal: false,
                    subtype,
                    requestId: frame.request_id,
                });
                writeStdin(handle, {
                    type: 'control_response',
                    response: {
                        subtype: 'error',
                        request_id: frame.request_id,
                        error: `unsupported control request: ${subtype}`,
                    },
                });
                return;
            }

            case 'control_response': {
                // Acknowledgement of something we sent (interrupt, initialize).
                const responseId = frame.response?.request_id;
                const waiter = responseId ? handle.controlWaiters?.get(responseId) : null;
                if (waiter) {
                    handle.controlWaiters.delete(responseId);
                    waiter(frame);
                }
                return;
            }

            case 'result': {
                // A request refused for its size is the one error the host has
                // to classify rather than merely record: the projection was
                // delivered and acknowledged, and the engine still could not
                // take it, so retrying the same segment repeats the refusal.
                // The engine's own spelling of the condition, not a table of
                // model windows.
                const refusedForSize = frame.is_error === true
                    && /maximum context length|prompt is too long|context_length_exceeded|too many tokens/i.test(String(frame.result ?? ''));
                if (refusedForSize) {
                    handle.emit('error', {
                        kind: 'context_rejected',
                        fatal: false,
                        status: frame.api_error_status ?? null,
                        message: preview(frame.result),
                        native: { terminalReason: frame.terminal_reason ?? null },
                    });
                }
                handle.emit('run_finished', {
                    // The engine's own word for why the turn ended: its terminal
                    // reason when it gives one, else its stop reason.
                    reason: frame.terminal_reason ?? frame.stop_reason ?? null,
                    ok: !frame.is_error,
                    stopReason: frame.stop_reason,
                    result: preview(frame.result),
                    usage: frame.usage,
                    costUsd: frame.total_cost_usd,
                    permissionDenials: frame.permission_denials,
                    native: {
                        subtype: frame.subtype,
                        numTurns: frame.num_turns,
                        terminalReason: frame.terminal_reason,
                        uuid: frame.uuid,
                        sessionId: frame.session_id,
                    },
                });
                return;
            }

            default:
                return;
        }
    }

    function assertHandle(handle) {
        if (!handle) throw new Error('adapter: no handle');
    }

    function assertOpen(handle) {
        assertHandle(handle);
        if (handle.closed) throw new Error('adapter: handle is closed');
        if (handle.exited) throw new Error('adapter: engine process has exited');
    }

    function randomId() {
        return createHash('sha1')
            .update(`${Date.now()}-${Math.random()}`)
            .digest('hex')
            .slice(0, 24);
    }
}

export default createAdapter();
