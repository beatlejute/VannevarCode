// Context projection from canonical source cut and ledger.

export const PROJECTION_SCHEMA_VERSION = 1;

function isRefIncluded(event, cutoffSeq) {
    return cutoffSeq === undefined || cutoffSeq === null || event.seq <= cutoffSeq;
}

export function buildContextProjection({
    events = [],
    cutoffSeq = null,
    queuedInputIds = [],
    activeGrants = [],
    unsupportedAttachmentRefs = [],
} = {}) {
    const queued = new Set(queuedInputIds);
    const unsupported = new Set(unsupportedAttachmentRefs);
    const messages = [];
    const ranges = [];
    const excludedAttachments = [];
    const summaryProvenance = [];
    const excludedEvents = [];
    let minSeq = null;
    let maxSeq = null;
    for (const item of events) {
        const event = item.event ?? item;
        const ref = item.ref ?? {seq: event.seq};
        if (!isRefIncluded(event, cutoffSeq)) {
            excludedEvents.push({seq: event.seq, reason: 'AFTER_CUTOFF'});
            continue;
        }
        const payload = event.payload ?? {};
        if (event.type === 'input_accepted' && queued.has(payload.inputId)) {
            excludedEvents.push({seq: event.seq, reason: 'FUTURE_QUEUED_INPUT'});
            continue;
        }
        if (['policy_grant', 'permission_grant', 'permission_decision', 'allow', 'deny'].includes(event.type)) {
            excludedEvents.push({seq: event.seq, reason: 'GRANTS_AND_PERMISSIONS_NOT_PROJECTED'});
            continue;
        }
        if (event.type === 'attachment_ref' || event.type === 'attachment') {
            const attachmentRef = payload.ref ?? payload.attachmentRef ?? null;
            if (attachmentRef && unsupported.has(attachmentRef)) {
                excludedAttachments.push({ref: attachmentRef, seq: event.seq, reason: 'UNSUPPORTED_ATTACHMENT'});
                excludedEvents.push({seq: event.seq, reason: 'UNSUPPORTED_ATTACHMENT'});
                continue;
            }
        }
        if (event.type === 'compaction_summary' || event.type === 'summary') {
            summaryProvenance.push({
                summaryRef: ref,
                sourceRanges: payload.sourceRanges ?? [],
                summaryText: payload.summary ?? null,
                historicalData: true,
                role: 'historical_summary',
                policyAuthority: false,
            });
        }
        if (
            ['message', 'user_message', 'assistant_message', 'tool_result', 'child_result', 'history_imported', 'input_accepted'].includes(event.type) ||
            event.visibility === 'conversation'
        ) {
            if (event.type === 'input_accepted' && !queued.has(payload.inputId)) {
                // Historical accepted input stays data only; active queued items are already excluded.
            }
            const historical = event.type === 'message' || event.type === 'history_imported' || event.type === 'child_result' || event.type === 'input_accepted';
            messages.push({
                role: 'historical',
                type: event.type,
                seq: event.seq,
                ref,
                text: payload.text ?? payload.summary ?? payload.result ?? null,
                content: payload,
                provenance: historical ? 'historical_data' : 'canonical_event',
                systemPolicy: false,
            });
            if (minSeq === null || event.seq < minSeq) minSeq = event.seq;
            if (maxSeq === null || event.seq > maxSeq) maxSeq = event.seq;
        }
    }
    ranges.push({fromSeq: minSeq, toSeq: maxSeq, cutoffSeq});
    for (const ref of activeGrants) {
        excludedEvents.push({grantRef: ref, reason: 'GRANT_NOT_PROJECTED'});
    }
    return Object.freeze({
        schemaVersion: PROJECTION_SCHEMA_VERSION,
        cutoffSeq,
        messages,
        ranges,
        excludedAttachments,
        summaryProvenance,
        excludedEvents,
        queuedInputsExcluded: [...queued],
        grantsProjected: [],
        historicalMessagesArePolicy: false,
        policyChangeFromTranscript: false,
        systemAuthorityChanged: false,
        selectedEngineUnchanged: true,
        fileBuiltFromSourceCut: true,
    });
}

export function projectChildResultCatchup({events = [], snapshotSeq, deliveryCutSeq} = {}) {
    const before = buildContextProjection({events, cutoffSeq: snapshotSeq});
    const after = buildContextProjection({events, cutoffSeq: deliveryCutSeq});
    return Object.freeze({
        snapshotSeq,
        deliveryCutSeq,
        snapshotIncludedChildResults: before.messages.filter((m) => m.type === 'child_result').length,
        subsequentProjectionIncludedChildResults: after.messages.filter((m) => m.type === 'child_result').length,
        subsequentMessages: after.messages,
        snapshotMessages: before.messages,
    });
}
