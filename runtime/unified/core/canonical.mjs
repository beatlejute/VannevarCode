// Canonical engine events.
//
// One shape for every engine, so the UI and the journal never learn a
// vendor's format. The set is deliberately small: only what the first
// vertical slice needs. Engine-specific detail goes into `payload.native`,
// which nothing outside the owning adapter may interpret.

export const CANONICAL_EVENT_TYPES = Object.freeze([
    'session_bound',      // the engine announced its own session id
    'run_started',        // a user turn began
    'text_delta',         // streaming assistant text
    'text_done',          // assistant text for this turn is complete
    'context_inherited',  // context from an earlier segment was delivered to the engine
    'tool_start',         // a tool call was authorised and began
    'tool_end',           // a tool call finished
    'permission_request', // an engine is waiting for an allow/deny decision
    'permission_resolved',
    'compaction_checkpoint', // history was summarised; nothing was deleted
    'attachment',
    // A delegated run. Its own lifecycle, because a child outlives the parent
    // turn that started it and must stay readable after the parent is gone.
    'agent_start',
    'agent_update',
    'agent_end',
    'run_finished',
    'error',
    // Anything an adapter or an importer meets that has no canonical meaning
    // yet. It must round-trip through storage and replay untouched, so that a
    // richer producer does not need a schema change to be readable.
    'vendor_event',
]);

// Monotonic per logical session. `seq` is the ordering the journal and the UI
// rely on; timestamps are for humans and must never be used to sort.
export function createEventLog({ logicalSessionId }) {
    let seq = 0;
    const events = [];

    return {
        emit(segmentId, engineId, type, payload = {}) {
            if (!CANONICAL_EVENT_TYPES.includes(type)) {
                throw new Error(`unknown canonical event type: ${type}`);
            }
            seq += 1;
            const event = Object.freeze({
                seq,
                ts: new Date().toISOString(),
                logicalSessionId,
                segmentId,
                engineId,
                type,
                payload: Object.freeze(payload),
            });
            events.push(event);
            return event;
        },
        get lastSeq() {
            return seq;
        },
        get events() {
            return events.slice();
        },
    };
}
