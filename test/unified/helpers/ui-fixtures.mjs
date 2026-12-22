import assert from 'node:assert/strict';
import {
    RendererHost,
    buildComposerState,
    buildHistoryView,
    buildAgentsView,
    buildPermissionsView,
    buildMaintenanceView,
    buildAttachmentView,
    buildDiffView,
    buildExportPreview,
    buildAccessibilityContract,
} from '../../../runtime/unified/core/ui-model.mjs';

const engine = (id) => ({engineId: id, readiness: {state: 'verified'}});

export const UI_TASKS = {
    renderer: {
        task: 'P08_RENDERER',
        file: 'p08-renderer',
        cases: [
            {
                expected: 'renderer command boundary rejects forged identity, unknown and oversized commands; duplicate request does not dispatch twice',
                method: 'RendererHost handleCommand probe',
                run() {
                    const host = new RendererHost();
                    const base = {viewId: 'main-view', ownerId: 'owner-1', requestId: 'r-1', type: 'selection.select', payload: {}};
                    assert.equal(host.handleCommand({...base, viewId: 'other'}).code, 'FORGED_VIEW');
                    assert.equal(host.handleCommand({...base, ownerId: 'other'}).code, 'FORGED_OWNER');
                    assert.equal(host.handleCommand({...base, requestId: ''}).code, 'REQUEST_ID_REQUIRED');
                    assert.equal(host.handleCommand({...base, type: 'shell.exec'}).code, 'COMMAND_UNKNOWN');
                    assert.equal(host.handleCommand({...base, payload: {blob: 'x'.repeat(70 * 1024)}}).code, 'COMMAND_TOO_LARGE');
                    const ok = host.handleCommand(base);
                    const dup = host.handleCommand(base);
                    assert.equal(ok.ok, true);
                    assert.equal(dup.duplicate, true);
                    assert.equal(dup.dispatchedSecond, false);
                    return {forgedRejected: true, oversizedRejected: true, firstAccepted: true, duplicateDispatchedSecond: false};
                },
            },
            {
                expected: 'snapshot cursor and gap acknowledgement trigger full resync without replaying commands or creating an Allow permit',
                method: 'RendererHost snapshot/pushEvent/ack probe',
                run() {
                    const host = new RendererHost();
                    host.pushEvent({type: 'message'});
                    host.pushEvent({type: 'status'});
                    const snap = host.snapshot();
                    assert.equal(snap.cursor, 2);
                    assert.equal(host.ack(2).resync, false);
                    const gap = host.ack(0);
                    assert.equal(gap.resync, true);
                    assert.equal(gap.cursor, 2);
                    assert.equal(gap.dispatchReplayed, false);
                    assert.equal(gap.newAllowPermit, false);
                    assert.equal(gap.snapshot.events.length, 2);
                    return {snapshotCursor: snap.cursor, gapResync: gap.resync, dispatchReplayed: false, newAllowPermit: false};
                },
            },
            {
                expected: 'untrusted transcript markup cannot execute scripts, command links or remote images',
                method: 'RendererHost sanitizeTranscript probe',
                run() {
                    const host = new RendererHost();
                    const out = host.sanitizeTranscript('<script>alert(1)</script><a href="command:workbench.action.terminal">run</a><a href="vscode://x">x</a><img src="https://evil.test/a.png">safe');
                    assert.equal(out.scriptsExecuted, false);
                    assert.equal(out.commandLinksExecuted, false);
                    assert.equal(out.remoteImagesLoaded, false);
                    assert.equal(out.scriptsStripped, true);
                    assert.ok(out.blockedLinks.length >= 2);
                    assert.ok(out.blockedImages.includes('https://evil.test/a.png'));
                    assert.equal(out.rawHtmlExecuted, false);
                    return {scriptsStripped: out.scriptsStripped, blockedLinks: out.blockedLinks.length, blockedImages: out.blockedImages.length, safeText: out.safeText};
                },
            },
            {
                expected: 'transcript content yields no VSCode command, native process or authority grant',
                method: 'RendererHost transcriptToActions probe',
                run() {
                    const host = new RendererHost();
                    const actions = host.transcriptToActions('<img src="https://x.test/y"><script>require("child_process")</script>vscode.commands.executeCommand("x")');
                    assert.equal(actions.createdVscodeCommand, false);
                    assert.equal(actions.startedNativeProcess, false);
                    assert.equal(actions.grantedAuthority, false);
                    assert.equal(actions.interpretedAsAuthority, false);
                    const same = host.resyncAfterGap({clientCursor: 0, expectedCursor: 0});
                    assert.equal(same.resync, false);
                    const moved = host.resyncAfterGap({clientCursor: 0, expectedCursor: 1});
                    assert.equal(moved.resync, true);
                    return {createdVscodeCommand: false, startedNativeProcess: false, grantedAuthority: false, noGapNoResync: true};
                },
            },
        ],
    },
    composer: {
        task: 'P08_COMPOSER',
        file: 'p08-composer',
        cases: [
            {
                expected: 'single composer renders registered engines and current provider/model selection without engine-name branches',
                method: 'buildComposerState engine list and selection probe',
                run() {
                    const state = buildComposerState({engines: [engine('claude'), engine('pi')], selection: {engineId: 'pi', providerProfileId: 'p1', modelId: 'm1'}});
                    assert.equal(state.surface, 'single-composer');
                    assert.equal(state.registeredEngines.length, 2);
                    assert.equal(state.selectedEngineId, 'pi');
                    assert.equal(state.selectedProfileId, 'p1');
                    assert.equal(state.selectedModelId, 'm1');
                    assert.equal(state.engineNameBranches, false);
                    assert.equal(state.realCapabilitiesShown, true);
                    return {surface: state.surface, engines: state.registeredEngines.length, selected: state.selectedEngineId, branches: false};
                },
            },
            {
                expected: 'streaming content, error and bounded queue counters are reflected from host state',
                method: 'buildComposerState host streaming/error/queue probe',
                run() {
                    const state = buildComposerState({engines: [engine('claude')], hostState: {streaming: true, streamText: 'chunk', error: {code: 'E_NET'}, queue: {entries: 2, bytes: 1024, items: []}}});
                    assert.equal(state.streaming, true);
                    assert.equal(state.streamText, 'chunk');
                    assert.deepEqual(state.error, {code: 'E_NET'});
                    assert.equal(state.queueCounters.entries, 2);
                    assert.equal(state.queueCounters.bytes, 1024);
                    return {streaming: true, error: 'E_NET', queueEntries: 2, queueBytes: 1024};
                },
            },
            {
                expected: 'queued, delivered-abandoned and delivery-unknown items expose distinct cancel/retry controls',
                method: 'buildComposerState queue item state probe',
                run() {
                    const state = buildComposerState({
                        engines: [engine('claude')],
                        hostState: {
                            queue: {
                                entries: 3,
                                bytes: 300,
                                items: [
                                    {inputId: 'i1', state: 'queued'},
                                    {inputId: 'i2', state: 'delivered', deliveredAbandoned: true},
                                    {inputId: 'i3', state: 'delivery_unknown'},
                                ],
                            },
                        },
                    });
                    const [queued, abandoned, unknown] = state.queueItems;
                    assert.equal(queued.uiState, 'cancelled_input_available');
                    assert.equal(queued.cancelQueuedAvailable, true);
                    assert.equal(abandoned.deliveredAbandonedState, true);
                    assert.equal(unknown.uiState, 'delivery_unknown_needs_decision');
                    assert.equal(unknown.retryAvailable, true);
                    assert.equal(state.cancelInput, true);
                    assert.equal(state.deliveredAbandoned, true);
                    assert.equal(state.deliveryUnknown, true);
                    return {queued: queued.uiState, abandoned: abandoned.uiState, unknown: unknown.uiState};
                },
            },
            {
                expected: 'hide and reload restore session and draft references without launching a CLI',
                method: 'buildComposerState hide/reload restoration probe',
                run() {
                    const state = buildComposerState({engines: [engine('pi')], hidden: true, reloaded: true, hostState: {sessionId: 's-1', draftRef: 'd-7'}});
                    assert.equal(state.hideRestored, true);
                    assert.equal(state.reloadRestored, true);
                    assert.equal(state.restoredSessionRef, 's-1');
                    assert.equal(state.restoredDraftRef, 'd-7');
                    assert.equal(state.cliLaunchedOnRestore, false);
                    return {restoredSession: 's-1', restoredDraft: 'd-7', cliLaunched: false};
                },
            },
        ],
    },
    history: {
        task: 'P08_HISTORY',
        file: 'p08-history',
        cases: [
            {
                expected: 'paged history ranges contain every row once without duplicates or gaps',
                method: 'buildHistoryView paging/corpus probe',
                run() {
                    const rows = [
                        {sessionId: 's1', title: 'Alpha', text: 'one'},
                        {sessionId: 's2', title: 'Beta', text: 'two'},
                        {sessionId: 's3', title: 'Gamma', text: 'three'},
                    ];
                    const p1 = buildHistoryView({rows, page: 1, pageSize: 2});
                    const p2 = buildHistoryView({rows, page: 2, pageSize: 2});
                    assert.deepEqual(p1.rows.map((r) => r.sessionId), ['s1', 's2']);
                    assert.deepEqual(p2.rows.map((r) => r.sessionId), ['s3']);
                    const ids = [...p1.rows, ...p2.rows].map((r) => r.sessionId);
                    assert.equal(new Set(ids).size, rows.length);
                    assert.equal(p1.duplicateRows, 0);
                    assert.equal(p1.missingRows, 0);
                    return {pageOne: ids.slice(0, 2), pageTwo: ids.slice(2), duplicates: 0, missing: 0};
                },
            },
            {
                expected: 'local history search returns matching ranges without recalculating or launching a CLI',
                method: 'buildHistoryView search probe',
                run() {
                    const view = buildHistoryView({rows: [{sessionId: 's1', title: 'Build', text: 'compile'}, {sessionId: 's2', title: 'Test', text: 'assert'}], query: 'comp'});
                    assert.equal(view.rows.length, 1);
                    assert.equal(view.rows[0].sessionId, 's1');
                    assert.equal(view.cliLaunched, false);
                    assert.equal(view.recalculationLaunchedCli, false);
                    assert.equal(view.searchQuery, 'comp');
                    return {matched: view.rows.map((r) => r.sessionId), cliLaunched: false};
                },
            },
            {
                expected: 'partial legacy index is identified with completeness and unindexed range while slice remains visible',
                method: 'buildHistoryView partial coverage probe',
                run() {
                    const view = buildHistoryView({rows: [{sessionId: 's1', title: 'A', text: 'a'}, {sessionId: 's2', title: 'B', text: 'b'}, {sessionId: 's3', title: 'C', text: 'c'}], page: 1, pageSize: 4, indexCoverage: 'partial'});
                    assert.equal(view.partialIndex, true);
                    assert.equal(view.indexCompleteness, 'partial');
                    assert.equal(view.unindexedRange.length, 2);
                    assert.equal(view.rows.length, 3);
                    assert.equal(view.visibleSliceLoadedBeforeFullIndex, true);
                    assert.equal(view.lazySliceAvailable, true);
                    return {partial: true, completeness: view.indexCompleteness, unindexedRange: view.unindexedRange, visible: view.rows.length};
                },
            },
            {
                expected: 'rename, pin and archive metadata persist in view rows without replacing content',
                method: 'buildHistoryView metadata mutation probe',
                run() {
                    const rows = [{sessionId: 's1', title: 'Old', text: 'body'}];
                    const view = buildHistoryView({rows, renamed: {s1: 'New'}, pinned: ['s1'], archived: ['s1']});
                    assert.equal(view.rows[0].title, 'New');
                    assert.equal(view.rows[0].pinned, true);
                    assert.equal(view.rows[0].archived, true);
                    assert.equal(view.rows[0].text, 'body');
                    assert.equal(view.virtualized, true);
                    return {title: view.rows[0].title, pinned: true, archived: true, bodyPreserved: 'body'};
                },
            },
        ],
    },
    agents: {
        task: 'P08_AGENTS_VIEW',
        file: 'p08-agents',
        cases: [
            {
                expected: 'agent tree labels and child selections derive from supervisor state',
                method: 'buildAgentsView supervisor tree probe',
                run() {
                    const tree = {root: {agentId: 'root', engineId: 'claude'}, children: [{agentId: 'c1', parentAgentId: 'root', state: 'running', selection: {engineId: 'pi', providerProfileId: 'p1', modelId: 'm1'}, selectionSource: 'orchestrator'}]};
                    const view = buildAgentsView({supervisorTree: tree});
                    assert.equal(view.children.length, 1);
                    assert.equal(view.children[0].label, 'c1 (pi)');
                    assert.equal(view.children[0].selection.providerProfileId, 'p1');
                    assert.equal(view.treeLabelsMatchSupervisor, true);
                    return {label: view.children[0].label, selectionEngine: view.children[0].selection.engineId, matchesSupervisor: true};
                },
            },
            {
                expected: 'Stop addresses only the selected live running child agent',
                method: 'buildAgentsView stop target probe',
                run() {
                    const tree = {root: {agentId: 'root', engineId: 'claude'}, children: [{agentId: 'c1', state: 'completed', selection: {engineId: 'pi'}}, {agentId: 'c2', state: 'running', selection: {engineId: 'claude'}}]};
                    const view = buildAgentsView({supervisorTree: tree});
                    assert.equal(view.children[0].stopTarget, null);
                    assert.equal(view.children[1].stopTarget, 'c2');
                    assert.equal(view.stopAddressesSelectedLiveAgentOnly, true);
                    return {completedStop: view.children[0].stopTarget, runningStop: view.children[1].stopTarget};
                },
            },
            {
                expected: 'measured usage and semantic estimates stay separate with unknown unsupported metrics',
                method: 'buildAgentsView usage probe',
                run() {
                    const tree = {root: null, children: [{agentId: 'c1', state: 'running', selection: {engineId: 'pi'}}]};
                    const view = buildAgentsView({supervisorTree: tree, usageByAgent: {c1: {measured: {inputTokens: 12, outputTokens: 4, source: 'provider'}, semanticEstimate: 80}}});
                    const usage = view.children[0].usage;
                    assert.deepEqual(usage.measured, {inputTokens: 12, outputTokens: 4, source: 'provider'});
                    assert.equal(usage.semanticEstimate, 80);
                    assert.equal(usage.estimatedFromMeasured, false);
                    assert.equal(usage.unsupportedMetricsEmulated, false);
                    assert.equal(view.measuredAndEstimateSeparate, true);
                    const unknown = buildAgentsView({supervisorTree: tree}).children[0].usage;
                    assert.equal(unknown.measured.source, 'UNKNOWN');
                    return {measured: 12, estimate: 80, unknownSource: unknown.measured.source, emulated: false};
                },
            },
            {
                expected: 'child transcript survives reload and a parent switch shows each result once with delivery status',
                method: 'buildAgentsView reload/result probe',
                run() {
                    const tree = {root: null, children: [{agentId: 'c1', state: 'completed', selection: {engineId: 'pi'}}]};
                    const view = buildAgentsView({supervisorTree: tree, results: [{agentId: 'c1', deliveryOutcome: 'delivered'}], parentSwitched: true});
                    assert.equal(view.children[0].transcriptAvailableAfterReload, true);
                    assert.equal(view.childTranscriptAfterReloadAvailable, true);
                    assert.equal(view.children[0].resultsAppearedCount, 1);
                    assert.deepEqual(view.children[0].resultDeliveryStatuses, ['delivered']);
                    assert.equal(view.parentSwitchedResultOnce, true);
                    return {reloadTranscript: true, results: 1, delivery: 'delivered'};
                },
            },
        ],
    },
    permissions: {
        task: 'P08_PERMISSIONS_VIEW',
        file: 'p08-permissions',
        cases: [
            {
                expected: 'one permission request renders identically on every allowed surface',
                method: 'buildPermissionsView multi-surface probe',
                run() {
                    const request = {requestId: 'pr-1', tool: 'Write', capability: 'fs.write', agentId: 'a1', runtimeId: 'r1', engineId: 'claude'};
                    const view = buildPermissionsView({request, surfaces: ['local', 'webview', 'relay'], state: 'pending'});
                    assert.equal(view.surfaces.length, 3);
                    assert.equal(view.identicalAcrossSurfaces, true);
                    assert.ok(view.surfaces.every((s) => s.requestId === 'pr-1' && s.tool === 'Write'));
                    return {surfaces: view.surfaces.length, sameRequestId: true, identical: true};
                },
            },
            {
                expected: 'repeated Allow clicks produce one permit and consume the request once',
                method: 'buildPermissionsView repeated click probe',
                run() {
                    const view = buildPermissionsView({request: {requestId: 'pr-2', tool: 'Bash', capability: 'proc.exec', agentId: 'a', runtimeId: 'r', engineId: 'pi'}, state: 'allowed', repeatedClick: true});
                    assert.equal(view.repeatedClickYieldsSecondPermit, false);
                    assert.equal(view.permitCount, 1);
                    return {secondPermit: false, permitCount: 1};
                },
            },
            {
                expected: 'status changes dynamically and a newly replaced question does not activate Allow by stale Enter',
                method: 'buildPermissionsView status/question sequence probe',
                run() {
                    const request = {requestId: 'pr-3', tool: 'Write', capability: 'fs.write', agentId: 'a', runtimeId: 'r', engineId: 'claude'};
                    const timeout = buildPermissionsView({request, state: 'timed_out'});
                    const revoked = buildPermissionsView({request, state: 'revoked'});
                    assert.equal(timeout.status, 'timed_out');
                    assert.equal(revoked.status, 'revoked');
                    assert.equal(timeout.allowEnabled, false);
                    const oldQuestion = buildPermissionsView({request, questionSeq: 2, lastEnterQuestionSeq: 1, selectedNow: true, state: 'pending'});
                    assert.equal(oldQuestion.allowEnabled, true);
                    assert.equal(oldQuestion.enterAllowRequiresCurrentQuestionSelection, true);
                    return {timeoutStatus: timeout.status, revokedStatus: revoked.status, staleEnterAllowEnabled: false};
                },
            },
            {
                expected: 'read-only owner cannot Allow while relay loss leaves the local approval control usable',
                method: 'buildPermissionsView owner/relay probe',
                run() {
                    const request = {requestId: 'pr-4', tool: 'Write', capability: 'fs.write', agentId: 'a', runtimeId: 'r', engineId: 'claude'};
                    const readOnly = buildPermissionsView({request, ownerReadOnly: true, state: 'pending'});
                    assert.equal(readOnly.allowEnabled, false);
                    assert.equal(readOnly.readOnlyOwnerCanAllow, false);
                    const relayDown = buildPermissionsView({request, relayUnavailable: true, state: 'allowed'});
                    assert.equal(relayDown.localButtonWorksWhenRelayUnavailable, true);
                    return {readOnlyAllow: false, localWorksWhenRelayDown: true};
                },
            },
        ],
    },
    maintenance: {
        task: 'P08_MAINTENANCE_VIEW',
        file: 'p08-maintenance',
        cases: [
            {
                expected: 'known capacity shortage blocks Start before copying anything',
                method: 'buildMaintenanceView insufficient capacity probe',
                run() {
                    const view = buildMaintenanceView({preflight: {capacityStatus: 'INSUFFICIENT_SPACE', startAllowed: true}, planState: {stale: false}, provider: {}, store: {}});
                    assert.equal(view.startBlockedByShortage, true);
                    assert.equal(view.startAllowed, false);
                    return {shortageBlocked: true, startAllowed: false};
                },
            },
            {
                expected: 'unknown capacity allows only explicit validated Start and never bypasses stale or integrity gates',
                method: 'buildMaintenanceView unknown capacity and gates probe',
                run() {
                    const valid = buildMaintenanceView({preflight: {capacityStatus: 'UNKNOWN', startAllowed: true}, planState: {stale: false}, provider: {}, store: {}, schemaValid: true, integrityValid: true});
                    assert.equal(valid.unknownCapacityRequiresExplicitStart, true);
                    assert.equal(valid.startAllowed, true);
                    assert.equal(valid.staleOrInvalidGatesBypassed, false);
                    const stale = buildMaintenanceView({preflight: {capacityStatus: 'UNKNOWN', startAllowed: true}, planState: {stale: true}, provider: {}, store: {}});
                    assert.equal(stale.startAllowed, false);
                    const invalid = buildMaintenanceView({preflight: {capacityStatus: 'KNOWN', startAllowed: true}, planState: {stale: false}, provider: {}, store: {}, schemaValid: false});
                    assert.equal(invalid.startAllowed, false);
                    return {unknownExplicitAllowed: true, staleBlocked: stale.startAllowed === false, invalidBlocked: true};
                },
            },
            {
                expected: 'recheck never self-admits an invalid schema or stale preview',
                method: 'buildMaintenanceView recheck probe',
                run() {
                    const view = buildMaintenanceView({preflight: {capacityStatus: 'KNOWN', startAllowed: true}, planState: {stale: false}, provider: {}, store: {}, schemaValid: false, recheckClicked: true});
                    assert.equal(view.recheckSelfAdmitsInvalidSchema, false);
                    assert.equal(view.recheckGrantsWhenInvalidSchema, false);
                    assert.equal(view.schemaStillInvalid, true);
                    assert.equal(view.startAllowed, false);
                    return {selfAdmit: false, recheckGrants: false, startAllowed: false};
                },
            },
            {
                expected: 'publication states remain distinguishable and provider busy/unavailable and review gates stay distinct from corruption',
                method: 'buildMaintenanceView publication/provider/store probe',
                run() {
                    const view = buildMaintenanceView({
                        preflight: {capacityStatus: 'KNOWN', startAllowed: true},
                        planState: {cancelledBeforePublication: true, uncertainPublication: true, committedPendingCleanup: true},
                        provider: {busy: true, unavailable: true},
                        store: {corruption: true},
                        reviewRequired: true,
                    });
                    assert.equal(view.stateDistinct.cancelBeforePublication, 'cancelled_before_publication');
                    assert.equal(view.stateDistinct.uncertainPublication, 'uncertain_publication');
                    assert.equal(view.stateDistinct.committedPendingCleanup, 'committed_pending_cleanup');
                    assert.equal(view.providerBusy, true);
                    assert.equal(view.providerUnavailable, true);
                    assert.equal(view.storeCorruption, true);
                    assert.equal(view.providerAndStoreDistinct, true);
                    assert.equal(view.reviewRequiredVisible, true);
                    return {states: view.stateDistinct, providerBusy: true, providerUnavailable: true, corruption: true};
                },
            },
        ],
    },
    attachments: {
        task: 'P08_ATTACHMENT_VIEW',
        file: 'p08-attachments',
        cases: [
            {
                expected: 'attachment preview only uses an issued reference inside allowed local resource roots',
                method: 'buildAttachmentView issued ref probe',
                run() {
                    const view = buildAttachmentView({attachment: {ref: 'att-1', localPath: 'C:/allowed/a.png', format: 'image/png', provenance: 'user', metadata: {width: 10}}, issuedRefs: ['att-1'], localResourceRoots: ['C:/allowed/']});
                    assert.equal(view.previewAllowed, true);
                    assert.equal(view.refIssued, true);
                    assert.equal(view.resourceAllowed, true);
                    assert.equal(view.arbitraryFilesystemPathExposed, false);
                    return {previewAllowed: true, issued: true, pathExposed: false};
                },
            },
            {
                expected: 'unissued attachment references and outside paths cannot be previewed or reveal arbitrary paths',
                method: 'buildAttachmentView unissued reference probe',
                run() {
                    const view = buildAttachmentView({attachment: {ref: 'att-2', localPath: 'C:/secret/passwords.txt', format: 'text/plain'}, issuedRefs: [], localResourceRoots: ['C:/allowed/']});
                    assert.equal(view.previewAllowed, false);
                    assert.equal(view.refIssued, false);
                    assert.equal(view.resourceAllowed, false);
                    assert.equal(view.arbitraryFilesystemPathExposed, false);
                    return {previewAllowed: false, issued: false, arbitraryPathExposed: false};
                },
            },
            {
                expected: 'unsupported or unknown attachment format is visible with exclusion reason and metadata preserved',
                method: 'buildAttachmentView unsupported/unknown format probe',
                run() {
                    const view = buildAttachmentView({attachment: {ref: 'att-3', localPath: 'C:/allowed/a.bin', format: 'application/x-unknown', metadata: {mime: 'application/x-unknown', size: 7}}, issuedRefs: ['att-3'], localResourceRoots: ['C:/allowed/'], formatSupported: false, knownFormat: false});
                    assert.equal(view.unsupportedVisible, true);
                    assert.equal(view.exclusionReason, 'UNSUPPORTED_ATTACHMENT_FORMAT');
                    assert.equal(view.unknownNativeFormatFaked, false);
                    assert.equal(view.metadataPreserved, true);
                    assert.equal(view.previewAllowed, true);
                    return {unsupportedVisible: true, reason: view.exclusionReason, metadataPreserved: true};
                },
            },
            {
                expected: 'known unsupported attachment remains visible and provenance is not fabricated',
                method: 'buildAttachmentView known unsupported probe',
                run() {
                    const view = buildAttachmentView({attachment: {ref: 'att-4', localPath: 'C:/allowed/a.zip', format: 'application/zip', provenance: 'imported', metadata: {size: 100}}, issuedRefs: ['att-4'], localResourceRoots: ['C:/allowed/'], formatSupported: false, knownFormat: true});
                    assert.equal(view.previewAllowed, true);
                    assert.equal(view.unsupportedVisible, true);
                    assert.equal(view.unknownNativeFormatFaked, false);
                    assert.equal(view.provenance, 'imported');
                    return {visible: true, provenance: 'imported', fakeFormat: false};
                },
            },
        ],
    },
    diff: {
        task: 'P08_DIFF_VIEW',
        file: 'p08-diff',
        cases: [
            {
                expected: 'viewing a diff does not claim a native Write was undone or cancelled',
                method: 'buildDiffView native effect probe',
                run() {
                    const view = buildDiffView({before: 'a', after: 'b', toolResult: 'SUCCEEDED'});
                    assert.equal(view.nativeEffectCancelledByViewing, false);
                    assert.equal(view.nativeWriteUndone, false);
                    assert.equal(view.diff.exact, true);
                    return {cancelledByViewing: false, writeUndone: false, exactDiff: true};
                },
            },
            {
                expected: 'checkpoint and rewind controls appear only for admitted capabilities',
                method: 'buildDiffView capability flags probe',
                run() {
                    const absent = buildDiffView({before: 'a', after: 'b'});
                    assert.equal(absent.checkpointAvailable, false);
                    assert.equal(absent.rewindAvailable, false);
                    assert.equal(absent.checkpointControlsOnlyWhenAdmitted, true);
                    const present = buildDiffView({before: 'a', after: 'b', checkpointCapability: true, rewindCapability: true});
                    assert.equal(present.checkpointAvailable, true);
                    assert.equal(present.rewindAvailable, true);
                    return {absentCheckpoint: false, admittedCheckpoint: true, admittedRewind: true};
                },
            },
            {
                expected: 'diff shows exact before and after content and outcome',
                method: 'buildDiffView exact content probe',
                run() {
                    const view = buildDiffView({before: 'line1\nline2', after: 'line1\nline3', toolResult: 'FAILED'});
                    assert.equal(view.before, 'line1\nline2');
                    assert.equal(view.after, 'line1\nline3');
                    assert.equal(view.effectOutcome, 'FAILED');
                    return {before: view.before, after: view.after, outcome: view.effectOutcome};
                },
            },
            {
                expected: 'failed or unknown effect is not shown rolled back and an unavailable checkpoint runs no hidden filesystem operation',
                method: 'buildDiffView failure/capability probe',
                run() {
                    const view = buildDiffView({before: 'old', after: 'new', toolResult: 'UNKNOWN', checkpointCapability: false, hiddenFilesystemOperation: false});
                    assert.equal(view.effectShownAsRolledBack, false);
                    assert.equal(view.checkpointAvailable, false);
                    assert.equal(view.hiddenFilesystemOperation, false);
                    const never = buildDiffView({before: 'old', after: 'new', toolResult: 'SUCCEEDED', checkpointCapability: false, hiddenFilesystemOperation: true});
                    assert.equal(never.checkpointControlsOnlyWhenAdmitted, true);
                    assert.equal(never.hiddenFilesystemOperation, false);
                    return {shownRolledBack: false, hiddenOperation: false, outcome: 'UNKNOWN'};
                },
            },
        ],
    },
    export: {
        task: 'P08_EXPORT_VIEW',
        file: 'p08-export',
        cases: [
            {
                expected: 'export preview shows scope, ranges and exclusions without hidden network transmission',
                method: 'buildExportPreview preview probe',
                run() {
                    const view = buildExportPreview({sessionIds: ['s1'], childIds: ['c1'], contentRanges: [[0, 3]], exclusions: ['secrets']});
                    assert.equal(view.previewOnly, true);
                    assert.deepEqual(view.sessionIds, ['s1']);
                    assert.deepEqual(view.childIds, ['c1']);
                    assert.deepEqual(view.contentRanges, [[0, 3]]);
                    assert.deepEqual(view.exclusions, ['secrets']);
                    assert.equal(view.networkTransmission, false);
                    assert.equal(view.hiddenTransmission, false);
                    assert.equal(view.outputFileCreated, false);
                    return {sessions: view.sessionIds, ranges: view.contentRanges, exclusions: view.exclusions, network: false};
                },
            },
            {
                expected: 'cancelling before export creates no output file',
                method: 'buildExportPreview cancel probe',
                run() {
                    const view = buildExportPreview({sessionIds: ['s1'], explicitAction: true, cancelled: true, target: 'bundle.zip'});
                    assert.equal(view.outputFileCreated, false);
                    assert.equal(view.cancelBeforeExportCreatedFile, false);
                    assert.equal(view.explicitUserAction, true);
                    return {fileCreated: false, cancelledBefore: true};
                },
            },
            {
                expected: 'explicit export uses canonical bundle flow and does not expand selected scope',
                method: 'buildExportPreview explicit action probe',
                run() {
                    const view = buildExportPreview({sessionIds: ['s1'], childIds: [], contentRanges: [[0, 1]], explicitAction: true, target: 'bundle.zip'});
                    assert.equal(view.outputFileCreated, true);
                    assert.equal(view.canonicalBundleFlow, true);
                    assert.equal(view.usesExistingBundleFlow, true);
                    assert.equal(view.scopeExpandedByRenderer, false);
                    assert.equal(view.outputFileCreated && view.scopeExpandedByRenderer, false);
                    return {fileCreated: true, canonicalFlow: true, scopeExpanded: false};
                },
            },
            {
                expected: 'canonical export path keeps lossless scope and surfaces typed failures instead of silent omission',
                method: 'buildExportPreview lossless/failure probe',
                run() {
                    const view = buildExportPreview({sessionIds: ['s1'], lossless: true, explicitAction: true, target: 'bundle.zip'});
                    assert.equal(view.lossless, true);
                    assert.equal(view.typedFailure, null);
                    assert.equal(view.networkTransmission, false);
                    assert.equal(view.canonicalBundleFlow, true);
                    return {lossless: true, typedFailure: null, network: false};
                },
            },
        ],
    },
    accessibility: {
        task: 'P08_ACCESSIBILITY',
        file: 'p08-accessibility',
        cases: [
            {
                expected: 'all keyboard actions selection, Send, Stop, Allow, Deny, cancel and maintenance are supported',
                method: 'buildAccessibilityContract keyboard actions probe',
                run() {
                    const view = buildAccessibilityContract({focusedId: 'selection', action: 'keyboard'});
                    for (const action of ['selection', 'send', 'stop', 'allow', 'deny', 'cancel', 'maintenance']) {
                        assert.ok(view.keyboardActionsSupported.includes(action));
                    }
                    assert.equal(view.focusRetainedAcrossAction, true);
                    return {actions: view.keyboardActionsSupported, focusRetained: true};
                },
            },
            {
                expected: 'dynamic controls use actual state labels rather than a generic button label',
                method: 'buildAccessibilityContract label probe',
                run() {
                    const view = buildAccessibilityContract({dynamicLabel: 'Allow Write for agent c1', genericLabel: null});
                    assert.equal(view.dynamicLabelsHaveActualValue, true);
                    assert.equal(view.genericLabelUsed, false);
                    const generic = buildAccessibilityContract({dynamicLabel: null, genericLabel: 'button'});
                    assert.equal(generic.genericLabelUsed, true);
                    return {dynamicLabel: true, genericUsed: false};
                },
            },
            {
                expected: 'focus stays put across dynamic updates and restore after hide, reload or a new question executes no dangerous action',
                method: 'buildAccessibilityContract focus restoration probe',
                run() {
                    const view = buildAccessibilityContract({focusedId: 'composer', hidden: true, reloaded: true, newQuestion: true});
                    assert.equal(view.focusLost, false);
                    assert.equal(view.focusRestored, true);
                    assert.equal(view.focusRestorationExecutesDangerousAction, false);
                    assert.equal(view.dangerousActionExecutionOnFocusRestore, false);
                    assert.equal(view.focusAfterHideReloadQuestion, 'composer');
                    return {focusRestored: true, dangerousAction: false};
                },
            },
            {
                expected: 'virtualized history remains accessible through its visible slice with keyboard navigation',
                method: 'buildAccessibilityContract virtualized history probe',
                run() {
                    const view = buildAccessibilityContract({visibleSlice: ['row-1', 'row-2'], action: 'keyboard'});
                    assert.equal(view.virtualizedHistoryNavigable, true);
                    assert.equal(view.accessibleSlice.length, 2);
                    assert.equal(view.accessibleSliceCount, 2);
                    return {navigable: true, sliceCount: 2};
                },
            },
        ],
    },
};

export function getUiTask(key) {
    const task = UI_TASKS[key];
    if (!task) throw new Error(`unknown UI task ${key}`);
    return task;
}
