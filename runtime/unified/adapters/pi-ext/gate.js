// Fail-closed pre-execution gate for the Pi coding agent.
//
// Pi has no built-in permission system. Its only way to stop a tool before the
// tool runs is a `tool_call` hook that returns `{ block: true, reason }`. This
// extension is that hook.
//
// The hook asks the client for a decision through `ctx.ui.confirm`. In RPC mode
// that call becomes an `extension_ui_request { method: "confirm" }` record on
// stdout and resolves only when the client sends an `extension_ui_response`
// with the same id. Only an explicit `true` allows the tool: no client, a
// dismissed dialog, a timeout, a throwing handler and an unparsable answer all
// block.
//
// The client needs the structured call, but `confirm` carries only two strings.
// The payload therefore travels as the last line of the message, prefixed with
// PAYLOAD_MARKER and documented in adapters/pi.mjs. A client that ignores the
// payload still behaves correctly: it sees a yes/no question and its silence or
// refusal blocks the call.
//
// Configuration (environment of the Pi process):
//   PI_SPIKE_GATE_TIMEOUT_MS  confirm dialog timeout in ms; 0 (default) means
//                             no engine-side timeout, leaving the whole
//                             deadline to the client.
//   PI_SPIKE_GATE_LOG         path to a JSONL audit file. One line per observed
//                             tool call, written before the decision is
//                             requested. The file proves the gate ran before
//                             the tool did.
//   PI_SPIKE_GATE_ALLOW       comma-separated tool names that skip the gate.

import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PAYLOAD_MARKER = 'PI-GATE-V1 ';

const GATED_TOOLS = new Set(['bash', 'powershell', 'write', 'edit', 'read', 'grep', 'find', 'ls']);

function digestOf(toolName, input) {
    const canonical = JSON.stringify(sortDeep(input));
    return createHash('sha256').update(`${toolName}\u0000${canonical}`).digest('hex');
}

// Stable key order so the same call always digests the same, whatever order the
// model happened to emit the arguments in.
function sortDeep(value) {
    if (Array.isArray(value)) return value.map(sortDeep);
    if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key]);
        return out;
    }
    return value;
}

function previewOf(toolName, input) {
    const text = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
    if (toolName === 'bash' || toolName === 'powershell') return text(input?.command);
    if (toolName === 'write') {
        const body = typeof input?.content === 'string' ? input.content : '';
        return `${text(input?.file_path ?? input?.path)} (${body.length} bytes)`;
    }
    if (toolName === 'edit') return text(input?.file_path ?? input?.path);
    if (toolName === 'read') return text(input?.file_path ?? input?.path);
    if (toolName === 'grep') return `${text(input?.pattern)} in ${text(input?.path ?? '.')}`;
    if (toolName === 'find') return text(input?.pattern);
    if (toolName === 'ls') return text(input?.path ?? '.');
    return text(input);
}

function auditLog() {
    const path = process.env.PI_SPIKE_GATE_LOG;
    if (!path) return () => {};
    return (record) => {
        try {
            appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
        } catch {
            // An audit write must never turn into an allow.
        }
    };
}

export default function gateExtension(pi) {
    const audit = auditLog();
    const timeoutMs = Number(process.env.PI_SPIKE_GATE_TIMEOUT_MS || 0) || undefined;
    const allowlist = new Set(
        (process.env.PI_SPIKE_GATE_ALLOW || '')
            .split(',')
            .map((name) => name.trim())
            .filter(Boolean),
    );
    const restricted = process.env.PI_SPIKE_WRITE_OPERATION ? JSON.parse(process.env.PI_SPIKE_WRITE_OPERATION) : null;
    const matches = (input) => input && Object.keys(input).sort().join(',') === 'content,path'
        && input.path === restricted?.path && input.content === restricted?.content;
    let restrictedAttempt = false;
    let seq = 0;

    // Recorded so a run can show that this extension was loaded at all, and from
    // which agent home, before any model call happens.
    audit({
        at: new Date().toISOString(),
        phase: 'extension_loaded',
        extensionFile: fileURLToPath(import.meta.url),
        agentDir: process.env.PI_CODING_AGENT_DIR || null,
    });

    pi.on('session_start', (event, ctx) => {
        if (restricted) {
            const tools = pi.getActiveTools();
            if (tools.length !== 1 || tools[0] !== 'write' || typeof restricted.path !== 'string' || typeof restricted.content !== 'string')
                throw new Error('WRITE_SCOPE_BLOCKED');
            ctx.ui.notify('PI-WRITE-GATE-READY', 'info');
        }
        let sessionDir = null;
        let sessionId = null;
        let sessionFile = null;
        try {
            sessionDir = ctx.sessionManager.getSessionDir();
            sessionId = ctx.sessionManager.getSessionId();
            sessionFile = ctx.sessionManager.getSessionFile() ?? null;
        } catch {
            // Older or reduced session managers may not expose these.
        }
        audit({
            at: new Date().toISOString(),
            phase: 'session_start',
            reason: event?.reason ?? null,
            mode: ctx?.mode ?? null,
            hasUI: ctx?.hasUI ?? null,
            cwd: ctx?.cwd ?? null,
            sessionDir,
            sessionId,
            sessionFile,
        });
    });

    pi.on('tool_call', async (event, ctx) => {
        const toolName = event.toolName;
        if (restricted) {
            if (restrictedAttempt || toolName !== 'write' || !matches(event.input)) return { block: true, reason: 'WRITE_SCOPE_BLOCKED' };
            restrictedAttempt = true;
            Object.freeze(event.input);
        } else if (!GATED_TOOLS.has(toolName) || allowlist.has(toolName)) return undefined;

        seq += 1;
        const input = event.input ?? {};
        const digest = digestOf(toolName, input);
        const preview = previewOf(toolName, input);
        const requestId = `pi-gate-${event.toolCallId || seq}-${digest.slice(0, 12)}`;

        // Written before the client is asked, so the audit trail shows the gate
        // ran even when the call is refused afterwards.
        audit({
            at: new Date().toISOString(),
            phase: 'gate_entered',
            requestId,
            seq,
            toolName,
            toolCallId: event.toolCallId,
            digest,
            preview,
        });

        if (!ctx.hasUI) {
            // No dialog channel at all: nothing can approve, so nothing runs.
            audit({ at: new Date().toISOString(), phase: 'blocked', requestId, reason: 'no_ui' });
            return { block: true, reason: 'pi gate: no UI available for approval' };
        }

        const payload = PAYLOAD_MARKER + JSON.stringify({
            requestId,
            toolName,
            toolCallId: event.toolCallId,
            digest,
            preview,
            input,
            cwd: ctx.cwd,
            seq,
        });

        let allowed = false;
        let note = 'denied';
        try {
            const answer = await ctx.ui.confirm(
                `pi-gate:${toolName}`,
                `${preview}\n\n${payload}`,
                timeoutMs ? { timeout: timeoutMs } : undefined,
            );
            allowed = answer === true;
            if (allowed) note = 'allowed';
            else if (answer === undefined) note = 'dialog_dismissed';
            else if (answer === false) note = 'answered_false';
            else note = `unexpected_answer:${JSON.stringify(answer)}`;
        } catch (error) {
            note = `error:${error instanceof Error ? error.message : String(error)}`;
        }

        audit({ at: new Date().toISOString(), phase: 'decision', requestId, allowed, note });

        if (!allowed) return { block: true, reason: `pi gate: ${note}` };
        if (restricted && (!matches(event.input) || digestOf(toolName, event.input) !== digest))
            return { block: true, reason: 'WRITE_ARGUMENTS_CHANGED' };
        return undefined;
    });
}
