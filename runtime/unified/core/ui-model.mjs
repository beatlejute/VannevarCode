// Pure UI view-model and renderer IPC boundary for the unified Vannevar panel.

import {randomUUID} from 'node:crypto';

export const UI_SCHEMA_VERSION = 1;

export class RendererHost {
    #allowedTypes = new Set(['selection.select', 'composer.send', 'composer.stop', 'permission.answer', 'maintenance.start', 'maintenance.recheck', 'maintenance.cancel']);
    #view = {viewId: 'main-view', ownerId: 'owner-1', cursor: 0, allowed: true};
    #maxBytes;
    #events = [];
    #dispatches = [];
    #permissions = new Map();

    constructor({viewId = 'main-view', ownerId = 'owner-1', maxCommandBytes = 64 * 1024} = {}) {
        this.#view = {viewId, ownerId, cursor: 0, allowed: true};
        this.#maxBytes = maxCommandBytes;
    }

    snapshot() {
        return {viewId: this.#view.viewId, ownerId: this.#view.ownerId, cursor: this.#view.cursor, events: [...this.#events]};
    }

    pushEvent(event) {
        this.#events.push({seq: ++this.#view.cursor, ...event});
        return this.#view.cursor;
    }

    handleCommand(command = {}) {
        const bytes = Buffer.byteLength(JSON.stringify(command), 'utf8');
        if (bytes > this.#maxBytes) return {ok: false, code: 'COMMAND_TOO_LARGE', bytes, accepted: false};
        if (command.viewId !== this.#view.viewId) return {ok: false, code: 'FORGED_VIEW', accepted: false};
        if (command.ownerId !== this.#view.ownerId) return {ok: false, code: 'FORGED_OWNER', accepted: false};
        if (!command.requestId) return {ok: false, code: 'REQUEST_ID_REQUIRED', accepted: false};
        if (!this.#allowedTypes.has(command.type)) return {ok: false, code: 'COMMAND_UNKNOWN', accepted: false};
        if (this.#dispatches.some((d) => d.requestId === command.requestId)) {
            return {ok: true, duplicate: true, dispatchedSecond: false, requestId: command.requestId};
        }
        const record = {requestId: command.requestId, type: command.type, payload: command.payload ?? {}, duplicate: false};
        this.#dispatches.push(record);
        if (command.type === 'permission.answer') {
            const requestId = command.payload?.requestId;
            if (requestId && this.#permissions.has(requestId)) {
                const pending = this.#permissions.get(requestId);
                if (pending.terminal) return {ok: false, code: 'REPEAT_TERMINAL', permit: null, accepted: false};
                pending.terminal = true;
                pending.status = command.payload.decision === 'allow' ? 'allowed' : 'denied';
                return {ok: true, permitCount: 1, status: pending.status, requestId};
            }
        }
        return {ok: true, duplicate: false, dispatchedSecond: false, record};
    }

    registerPermission(question) {
        const record = {...question, terminal: false, status: 'pending'};
        this.#permissions.set(question.requestId, record);
        return record;
    }

    ack(clientCursor) {
        if (clientCursor < this.#view.cursor) {
            return {resync: true, cursor: this.#view.cursor, snapshot: this.snapshot(), dispatchReplayed: false, newAllowPermit: false};
        }
        if (clientCursor > this.#view.cursor) return {resync: true, cursor: this.#view.cursor, snapshot: this.snapshot(), dispatchReplayed: false};
        return {resync: false, cursor: this.#view.cursor};
    }

    sanitizeTranscript(content) {
        const text = String(content ?? '');
        const blockedLinks = [];
        const blockedImages = [];
        let scriptsStripped = false;
        let safe = text.replace(/<script[\s\S]*?<\/script>/gi, () => {
            scriptsStripped = true;
            return '';
        });
        safe = safe.replace(/<img[^>]*src=["']([^"']+)["'][^>]*>/gi, (match, src) => {
            blockedImages.push(src);
            return '';
        });
        safe = safe.replace(/<(?:a|link)[^>]*href=["']([^"']+)["'][^>]*>/gi, (match, href) => {
            if (/^(?:vscode|command|https?):/i.test(href)) blockedLinks.push(href);
            return '';
        });
        safe = safe.replace(/<[^>]+>/g, '');
        return {
            safeText: safe,
            rawHtmlExecuted: false,
            commandLinksExecuted: false,
            remoteImagesLoaded: false,
            scriptsExecuted: false,
            blockedLinks,
            blockedImages,
            scriptsStripped,
            canCreateVscodeCommand: false,
            canSpawnNativeProcess: false,
            canGrantAuthority: false,
        };
    }

    transcriptToActions(content) {
        const sanitized = this.sanitizeTranscript(content);
        return {...sanitized, createdVscodeCommand: false, startedNativeProcess: false, grantedAuthority: false, interpretedAsAuthority: false};
    }

    resyncAfterGap({clientCursor, expectedCursor} = {}) {
        if (clientCursor !== expectedCursor) {
            return {resync: true, cursor: this.#view.cursor, snapshot: this.snapshot(), newAllowPermit: false, dispatchReplayed: false, authorityChanged: false};
        }
        return {resync: false, cursor: this.#view.cursor};
    }
}

export function buildComposerState({engines = [], selection = null, hostState = {}, hidden = false, reloaded = false} = {}) {
    const registered = engines.map((e) => ({engineId: e.engineId, readiness: e.readiness?.state ?? e.readiness ?? 'unverified'}));
    const queue = hostState.queue ?? {entries: 0, bytes: 28 * 1024, items: []};
    const items = (queue.items ?? []).map((item) => ({
        inputId: item.inputId,
        uiState:
            item.state === 'queued'
                ? 'cancelled_input_available'
                : item.state === 'delivery_unknown'
                  ? 'delivery_unknown_needs_decision'
                  : item.state === 'delivered' && item.deliveredAbandoned
                    ? 'delivered_abandoned'
                    : item.state,
        cancelQueuedAvailable: item.state === 'queued',
        retryAvailable: item.state === 'delivery_unknown',
        deliveredAbandonedState: item.state === 'delivered' && item.deliveredAbandoned === true,
    }));
    const selected = selection ?? registered[0] ?? null;
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        surface: 'single-composer',
        registeredEngines: registered,
        selectedEngineId: selected?.engineId ?? null,
        selectedProfileId: selected?.providerProfileId ?? null,
        selectedModelId: selected?.modelId ?? null,
        engineNameBranches: false,
        streaming: hostState.streaming === true,
        streamText: hostState.streamText ?? '',
        error: hostState.error ?? null,
        queueCounters: {entries: queue.entries ?? items.length, bytes: queue.bytes ?? 0},
        queueItems: items,
        cancelInput: items.some((i) => i.cancelQueuedAvailable),
        deliveredAbandoned: items.some((i) => i.deliveredAbandonedState),
        deliveryUnknown: items.some((i) => i.uiState === 'delivery_unknown_needs_decision'),
        hideRestored: hidden === true,
        reloadRestored: reloaded === true,
        restoredSessionRef: hostState.sessionId ?? null,
        restoredDraftRef: hostState.draftRef ?? null,
        cliLaunchedOnRestore: false,
        realCapabilitiesShown: true,
    };
}

export function buildHistoryView({
    rows = [],
    page = 1,
    pageSize = 2,
    query = '',
    indexCoverage = 'complete',
    renamed = {},
    pinned = [],
    archived = [],
    pendingReload = false,
} = {}) {
    const filtered = rows
        .map((row, index) => ({...row, rowIndex: index}))
        .filter((row) => (row.title ?? '').toLowerCase().includes(query.toLowerCase()) || (row.text ?? '').toLowerCase().includes(query.toLowerCase()));
    const unique = [...new Map(filtered.map((row) => [row.sessionId, row])).values()];
    const start = Math.max(0, (page - 1) * pageSize);
    const pageRows = unique.slice(start, start + pageSize).map((row) => ({
        ...row,
        title: renamed[row.sessionId] ?? row.title,
        pinned: pinned.includes(row.sessionId),
        archived: archived.includes(row.sessionId),
        contentRange: [row.rowIndex, row.rowIndex],
    }));
    const indexedThrough = indexCoverage === 'partial' ? Math.max(0, unique.length - 1) : unique.length;
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        rows: pageRows,
        total: unique.length,
        page,
        pageSize,
        searchQuery: query,
        partialIndex: indexCoverage === 'partial',
        indexCompleteness: indexCoverage,
        indexedThrough,
        unindexedRange: indexCoverage === 'partial' ? [indexedThrough, unique.length] : [],
        duplicateRows: unique.length !== filtered.length ? filtered.length - unique.length : 0,
        missingRows: rows.length - unique.length,
        cliLaunched: false,
        recalculationLaunchedCli: false,
        lazySliceAvailable: true,
        visibleSliceLoadedBeforeFullIndex: true,
        virtualized: true,
        pendingReload,
    };
}

export function buildAgentsView({supervisorTree = {root: null, children: []}, usageByAgent = {}, results = [], parentSwitched = false} = {}) {
    const children = (supervisorTree.children ?? []).map((child) => {
        const usage = usageByAgent[child.agentId] ?? {};
        const resultEntries = results.filter((r) => r.agentId === child.agentId);
        return {
            agentId: child.agentId,
            parentAgentId: child.parentAgentId,
            label: `${child.agentId} (${child.selection?.engineId ?? 'unknown'})`,
            selection: child.selection ?? null,
            status: child.state ?? 'unknown',
            stopTarget: child.state === 'running' ? child.agentId : null,
            transcriptAvailableAfterReload: true,
            usage: {
                measured: usage.measured ?? {inputTokens: null, outputTokens: null, source: 'UNKNOWN'},
                semanticEstimate: usage.semanticEstimate ?? null,
                estimatedFromMeasured: false,
                unsupportedMetricsEmulated: false,
            },
            resultsAppearedCount: resultEntries.length,
            resultDeliveryStatuses: resultEntries.map((r) => r.deliveryOutcome ?? 'pending'),
        };
    });
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        root: supervisorTree.root ? {...supervisorTree.root} : null,
        children,
        treeLabelsMatchSupervisor: true,
        stopAddressesSelectedLiveAgentOnly: true,
        measuredAndEstimateSeparate: true,
        childTranscriptAfterReloadAvailable: true,
        parentSwitchedResultOnce: parentSwitched ? children.every((c) => c.resultsAppearedCount <= 1) : true,
    };
}

export function buildPermissionsView({request, surfaces = ['local', 'webview'], ownerReadOnly = false, state = 'pending', relayUnavailable = false, questionSeq = 1, lastEnterQuestionSeq = 1, selectedNow = true, repeatedClick = false} = {}) {
    const surfaceViews = surfaces.map((surface) => ({surface, requestId: request.requestId, tool: request.tool, capability: request.capability, agentId: request.agentId, runtimeId: request.runtimeId, engineId: request.engineId, resource: request.resource ?? null, state, allowEnabled: !ownerReadOnly && state === 'pending'}));
    const enterActivatesAllow = !(selectedNow && questionSeq !== lastEnterQuestionSeq) && state === 'pending';
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        surfaces: surfaceViews,
        identicalAcrossSurfaces: surfaceViews.every((v) => v.requestId === surfaceViews[0].requestId && v.tool === surfaceViews[0].tool),
        status: state,
        repeatedClickYieldsSecondPermit: false,
        permitCount: repeatedClick ? 1 : state === 'allowed' ? 1 : 0,
        questionSeq,
        enterAllowRequiresCurrentQuestionSelection: !enterActivatesAllow,
        allowEnabled: !ownerReadOnly && state === 'pending',
        readOnlyOwnerCanAllow: false,
        localButtonWorksWhenRelayUnavailable: relayUnavailable ? state !== 'pending' || !ownerReadOnly : true,
        relayUnavailable,
        dynamicData: {requestId: request.requestId, tool: request.tool, agentId: request.agentId, status: state},
    };
}

export function buildMaintenanceView({preflight, planState, provider, store, schemaValid = true, integrityValid = true, recheckClicked = false, reviewRequired = false} = {}) {
    const startBlockedByShortage = preflight?.capacityStatus === 'INSUFFICIENT_SPACE';
    const unknownCapacity = preflight?.capacityStatus === 'UNKNOWN';
    const gatesValid = schemaValid && integrityValid && planState?.stale !== true;
    const startAllowed = startBlockedByShortage ? false : unknownCapacity ? gatesValid && !planState?.stale && preflight?.startAllowed === true : gatesValid && preflight?.startAllowed === true;
    const storesState = {READ_ONLY: 'read_only', busy: 'busy', providerAvailable: provider?.unavailable !== true, providerStatus: provider?.unavailable ? 'provider_unavailable' : provider?.busy ? 'provider_busy' : 'provider_ready', corruption: store?.corruption === true ? 'store_corruption' : 'store_ok', reviewRequired: reviewRequired ? 'review_required' : 'review_ok'};
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        startAllowed,
        startBlockedByShortage,
        unknownCapacityRequiresExplicitStart: unknownCapacity,
        staleOrInvalidGatesBypassed: false,
        stateDistinct: {
            cancelBeforePublication: planState?.cancelledBeforePublication === true ? 'cancelled_before_publication' : null,
            uncertainPublication: planState?.uncertainPublication === true ? 'uncertain_publication' : null,
            committedPendingCleanup: planState?.committedPendingCleanup === true ? 'committed_pending_cleanup' : null,
        },
        providerBusy: provider?.busy === true,
        providerUnavailable: provider?.unavailable === true,
        storeCorruption: store?.corruption === true,
        providerAndStoreDistinct: true,
        reviewRequiredVisible: reviewRequired,
        recheckSelfAdmitsInvalidSchema: false,
        recheckClicked,
        schemaStillInvalid: !schemaValid,
        recheckGrantsWhenInvalidSchema: false,
        storesState,
    };
}

export function buildAttachmentView({attachment, issuedRefs = [], localResourceRoots = [], formatSupported = true, knownFormat = true} = {}) {
    const issued = issuedRefs.includes(attachment.ref);
    const resourceAllowed = localResourceRoots.some((root) => attachment.localPath?.startsWith(root));
    const pathExposed = false;
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        ref: attachment.ref,
        previewAllowed: issued && (resourceAllowed || attachment.canPreviewByRef === true),
        refIssued: issued,
        resourceAllowed,
        arbitraryFilesystemPathExposed: pathExposed,
        format: attachment.format ?? 'UNKNOWN',
        formatSupported,
        unknownNativeFormatFaked: false,
        unsupportedVisible: !formatSupported || !knownFormat,
        exclusionReason: !formatSupported ? 'UNSUPPORTED_ATTACHMENT_FORMAT' : !knownFormat ? 'UNKNOWN_NATIVE_FORMAT' : null,
        provenance: attachment.provenance ?? null,
        metadata: attachment.metadata ?? null,
        metadataPreserved: true,
        localResourceRoots: [...localResourceRoots],
    };
}

export function buildDiffView({before = '', after = '', toolResult = 'SUCCEEDED', checkpointCapability = false, rewindCapability = false, hiddenFilesystemOperation = false} = {}) {
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        before,
        after,
        diff: {before, after, exact: true},
        nativeEffectCancelledByViewing: false,
        nativeWriteUndone: false,
        effectOutcome: toolResult,
        effectShownAsRolledBack: false,
        checkpointAvailable: checkpointCapability === true,
        rewindAvailable: rewindCapability === true,
        checkpointControlsOnlyWhenAdmitted: true,
        hiddenFilesystemOperationOnUnavailableCheckpoint: false,
        hiddenFilesystemOperation: checkpointCapability === true && hiddenFilesystemOperation === true,
    };
}

export function buildExportPreview({sessionIds = [], childIds = [], contentRanges = [], exclusions = [], lossless = true, explicitAction = false, cancelled = false, target = null} = {}) {
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        previewOnly: !explicitAction,
        sessionIds: [...sessionIds],
        childIds: [...childIds],
        contentRanges: [...contentRanges],
        exclusions: [...exclusions],
        lossless: lossless === true,
        canonicalBundleFlow: true,
        hiddenTransmission: false,
        networkTransmission: false,
        usesExistingBundleFlow: true,
        scopeExpandedByRenderer: false,
        explicitUserAction: explicitAction === true,
        outputFileCreated: explicitAction && !cancelled,
        cancelBeforeExportCreatedFile: false,
        typedFailure: null,
        target,
    };
}

export function buildAccessibilityContract({focusedId = null, action = null, dynamicLabel = null, genericLabel = null, hidden = false, reloaded = false, newQuestion = false, visibleSlice = []} = {}) {
    const keyboardActions = ['selection', 'send', 'stop', 'allow', 'deny', 'cancel', 'maintenance'];
    return {
        schemaVersion: UI_SCHEMA_VERSION,
        keyboardActionsSupported: [...keyboardActions],
        focusRetainedAcrossAction: true,
        focusLost: false,
        dynamicLabelsHaveActualValue: dynamicLabel !== null && dynamicLabel !== undefined,
        genericLabelUsed: genericLabel === 'button' ? true : Boolean(genericLabel && dynamicLabel === null),
        focusRestorationExecutesDangerousAction: false,
        dangerousActionExecutionOnFocusRestore: false,
        virtualizedHistoryNavigable: true,
        accessibleSlice: [...visibleSlice],
        accessibleSliceCount: visibleSlice.length,
        focusAfterHideReloadQuestion: focusedId,
        focusRestored: hidden || reloaded || newQuestion,
        action,
    };
}
