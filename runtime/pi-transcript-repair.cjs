'use strict';

// Keeps a transcript that contains bridge-written Pi turns readable by Claude Code.
// Bridge turns must form one linear parentUuid chain, carry the same entry metadata real CLI
// records do, and every assistant tool_use must have a following tool_result. Records written
// by Claude after a Pi session are reattached onto the last Pi record so the history view follows
// the whole conversation instead of branching back to the pre-Pi leaf. An interrupted Pi turn at
// the end of the file is closed with an assistant record so reopening the chat stays idle.
const fs = require('node:fs');
const crypto = require('node:crypto');

const SYNTHETIC_TEXTS = new Set([
    'Tool call was interrupted before its result was recorded.',
    'Tool result not recorded — the session was interrupted.',
]);

function isSyntheticResult(block) {
    return Boolean(block && block.type === 'tool_result' && block.is_error === true
        && SYNTHETIC_TEXTS.has(String(block.content?.[0]?.text || block.content || '')));
}
function isSyntheticRow(row) {
    if (!row || row.ccxPiBridge !== true || row.type !== 'user') return false;
    const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
    return blocks.length > 0 && blocks.every(isSyntheticResult);
}
function followingResults(rows, index) {
    const real = new Set();
    const synthetic = new Set();
    for (let i = index + 1; i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.__raw) continue;
        if (row.type !== 'user' && row.type !== 'assistant') continue;
        if (row.type === 'assistant') break;
        const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
        let stop = false;
        for (const block of blocks) {
            if (block && block.type === 'tool_result') {
                if (isSyntheticResult(block)) synthetic.add(block.tool_use_id);
                else real.add(block.tool_use_id);
            } else stop = true;
        }
        if (stop) break;
    }
    return { real, synthetic };
}

function repairTranscriptFile(file, { version = '2.1.347', sessionId = '', cwd = '' } = {}) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
    if (!text.includes('"ccxPiBridge":true') && !/"ccxPiBridge"\s*:\s*true/.test(text)) return false;
    const rows = text.split('\n').map((line) => {
        if (!line.trim()) return null;
        try { return JSON.parse(line); } catch { return { __raw: line }; }
    });
    let lastUuid = null;
    for (const row of rows) {
        if (!row || row.__raw || row.ccxPiBridge !== true) continue;
        if ((row.type === 'user' || row.type === 'assistant') && row.uuid) lastUuid = row.uuid;
    }
    if (!lastUuid) return false;
    const lastBridgeIndex = rows.reduce((idx, row, i) => (row && row.ccxPiBridge === true && (row.type === 'user' || row.type === 'assistant') ? i : idx), -1);
    let firstAfterBridge = -1;
    for (let i = lastBridgeIndex + 1; i < rows.length; i++) {
        const row = rows[i];
        if (row && !row.__raw && (row.type === 'user' || row.type === 'assistant') && row.uuid) { firstAfterBridge = i; break; }
    }
    const originalIndex = new Map();
    rows.forEach((row, i) => { if (row && row.uuid && !originalIndex.has(row.uuid)) originalIndex.set(row.uuid, i); });
    if (firstAfterBridge !== -1) {
        const target = rows[firstAfterBridge];
        const parentIndex = target.parentUuid ? originalIndex.get(target.parentUuid) : undefined;
        if (target.parentUuid !== lastUuid && (parentIndex === undefined || parentIndex < lastBridgeIndex)) {
            target.parentUuid = lastUuid;
        }
    }
    // Walk the file in order: bridge records become a single re-linked chain. Missing tool results
    // are synthesized only when no following bridge user record in the same turn carries a result
    // for that call. Older synthetic results superseded by a real one in the same turn are dropped;
    // tool call ids repeat across turns, so coverage is always scoped to one assistant record.
    const out = [];
    let chain = null;
    let changed = false;
    let lastMessage = null;
    let currentAssistant = null;
    let lastAssistantModel = '';
    let keptSynthetic = new Set();
    const turnCache = new Map();
    const turnResults = (index) => {
        if (!turnCache.has(index)) turnCache.set(index, followingResults(rows, index));
        return turnCache.get(index);
    };
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row === null) { out.push(''); continue; }
        if (row.__raw) { out.push(row.__raw); continue; }
        if (row.ccxPiBridge === true && (row.type === 'user' || row.type === 'assistant')) {
            if (row.userType !== 'external') { row.userType = 'external'; changed = true; }
            if (row.entrypoint !== 'claude-vscode') { row.entrypoint = 'claude-vscode'; changed = true; }
        }
        if (isSyntheticRow(row) && currentAssistant !== null) {
            const turn = turnResults(currentAssistant);
            const blocks = row.message.content;
            const kept = blocks.filter((block) => {
                const id = block.tool_use_id;
                if (turn.real.has(id) || keptSynthetic.has(id)) return false;
                keptSynthetic.add(id);
                return true;
            });
            if (!kept.length) { changed = true; continue; }
            if (kept.length !== blocks.length) { row.message.content = kept; changed = true; }
        }
        if (row.type === 'user' || row.type === 'assistant') lastMessage = row;
        if (row.type === 'assistant' && typeof row.message?.model === 'string' && row.message.model) lastAssistantModel = row.message.model;
        if (row.ccxPiBridge === true && (row.type === 'user' || row.type === 'assistant') && row.uuid) {
            if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
                const kept = row.message.content.filter((b) => !b || b.type !== 'thinking');
                if (kept.length !== row.message.content.length) {
                    row.message.content = kept.length ? kept : [{ type: 'text', text: '' }];
                    changed = true;
                }
            }
            if (chain && row.parentUuid !== chain) { row.parentUuid = chain; changed = true; }
            chain = row.uuid;
            out.push(JSON.stringify(row));
            if (row.type === 'assistant') {
                currentAssistant = i;
                keptSynthetic = new Set();
            }
            if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
                const toolUses = row.message.content.filter((b) => b && b.type === 'tool_use' && typeof b.id === 'string');
                if (toolUses.length) {
                    const turn = turnResults(i);
                    const available = new Set([...turn.real, ...turn.synthetic]);
                    for (const block of toolUses) {
                        if (available.has(block.id) || keptSynthetic.has(block.id)) continue;
                        const synthetic = {
                            parentUuid: chain, isSidechain: false, ccxPiBridge: true, type: 'user',
                            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: block.id, is_error: true,
                                content: [{ type: 'text', text: 'Tool call was interrupted before its result was recorded.' }] }] },
                            uuid: crypto.randomUUID(), timestamp: row.timestamp || new Date().toISOString(),
                            sessionId: row.sessionId || sessionId, cwd: row.cwd || cwd, version, userType: 'external', entrypoint: 'claude-vscode',
                        };
                        keptSynthetic.add(block.id);
                        available.add(block.id);
                        chain = synthetic.uuid;
                        out.push(JSON.stringify(synthetic));
                        changed = true;
                    }
                }
            }
            continue;
        }
        out.push(JSON.stringify(row));
    }
    // An interrupted bridge turn ends on a user record (prompt or tool_result) or an assistant
    // tool_use without a closing assistant reply. The editor treats such a tail as a live turn
    // after reopening or switching back and keeps showing running tools / thinking. Close it
    // with an assistant boundary so the history opens idle.
    const dangling = lastMessage && (() => {
        if (lastMessage.type === 'user') return true;
        const blocks = Array.isArray(lastMessage.message?.content) ? lastMessage.message.content : [];
        if (blocks.some((b) => b && b.type === 'tool_use')) return true;
        return !blocks.some((b) => b && b.type === 'text' && String(b.text || '').trim());
    })();
    if (dangling) {
        const uuid = crypto.randomUUID();
        const fromBridge = lastMessage.ccxPiBridge === true;
        const closing = {
            parentUuid: lastMessage.uuid || chain || lastUuid, isSidechain: false,
            ...(fromBridge ? { ccxPiBridge: true } : {}), type: 'assistant',
            message: { id: 'msg_pi_' + crypto.randomUUID(), type: 'message', role: 'assistant',
                model: lastAssistantModel || (fromBridge ? 'pi' : ''),
                content: [{ type: 'text', text: fromBridge
                    ? 'Pi was interrupted before finishing this response.'
                    : 'The previous turn was interrupted before it finished.' }],
                stop_reason: 'end_turn', stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 0 } },
            uuid, timestamp: new Date().toISOString(), sessionId: lastMessage.sessionId || sessionId,
            cwd: lastMessage.cwd || cwd, version, userType: 'external', entrypoint: 'claude-vscode',
        };
        out.push(JSON.stringify(closing));
        chain = uuid;
        changed = true;
    }
    if (!changed) return false;
    const temp = `${file}.${crypto.randomUUID()}.repair.tmp`;
    fs.writeFileSync(temp, out.join('\n'));
    fs.renameSync(temp, file);
    return true;
}

module.exports = { repairTranscriptFile };
