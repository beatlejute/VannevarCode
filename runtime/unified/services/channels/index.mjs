// Channel routing, permission relay and the bundled MCP delegated-task facade.

import {randomUUID} from 'node:crypto';
import {ChildSupervisor} from '../../core/delegation.mjs';

export const SUPPORTED_ENVELOPE_VERSION = 1;

export class ChannelRouter {
    #principals;
    #rateLimit;
    #seenRequests = new Map();
    #queueItems = [];
    #rateHits = new Map();
    #links = new Map();
    #outbox = [];
    #notices = new Map();

    constructor({principals = {}, rateLimit = {max: 5, windowMs: 60_000}} = {}) {
        this.#principals = {...principals};
        this.#rateLimit = rateLimit;
    }

    get queueItems() {
        return [...this.#queueItems];
    }

    get outbox() {
        return [...this.#outbox];
    }

    routeInbound({envelope = {}, now = Date.now()} = {}) {
        if (envelope.envelopeVersion !== SUPPORTED_ENVELOPE_VERSION) {
            return {status: 'rejected', code: 'UNSUPPORTED_ENVELOPE_VERSION', supported: false, queueItem: null, notice: null};
        }
        const {sender, principal, verified, connectionId, logicalSessionId, requestId, payload, allowlist = []} = envelope;
        if (!verified || !principal || sender !== principal || !requestId) {
            return {status: 'rejected', code: 'SENDER_SPOOF', queueItem: null, notice: null};
        }
        if (!allowlist.includes(principal) || !Object.hasOwn(this.#principals, principal)) {
            return {status: 'rejected', code: 'PRINCIPAL_NOT_ALLOWED', queueItem: null, notice: null};
        }
        if (this.#seenRequests.has(requestId)) {
            return {status: 'duplicate', code: 'DUPLICATE_REQUEST', duplicate: true, queueItem: null, existingQueueItemId: this.#seenRequests.get(requestId).queueItemId, newQueueItemsCreated: 0};
        }
        const hits = (this.#rateHits.get(principal) ?? []).filter((t) => now - t < this.#rateLimit.windowMs);
        if (hits.length >= this.#rateLimit.max) {
            this.#rateHits.set(principal, hits);
            return {status: 'rejected', code: 'RATE_LIMITED', queueItem: null, notice: null};
        }
        hits.push(now);
        this.#rateHits.set(principal, hits);
        const queueItem = {queueItemId: `qi-${randomUUID()}`, principal, stablePrincipal: this.#principals[principal], connectionId, logicalSessionId, requestId, payload, state: 'queued', createdAt: now};
        this.#queueItems.push(queueItem);
        this.#seenRequests.set(requestId, queueItem);
        return {status: 'queued', queueItem, notice: null, newQueueItemsCreated: 1};
    }

    registerLink({connectionId, logicalSessionId, ownerId} = {}) {
        const existing = this.#links.get(connectionId);
        if (existing && existing.ownerId !== ownerId) {
            return {ok: false, code: 'STALE_CONNECTION_LINK', reassignedSilently: false, logicalSessionId: existing.logicalSessionId};
        }
        const link = {connectionId, logicalSessionId, ownerId};
        this.#links.set(connectionId, link);
        return {ok: true, link: {...link}};
    }

    reloadConnection({connectionId, ownerId} = {}) {
        const existing = this.#links.get(connectionId);
        if (!existing) return {ok: false, code: 'UNKNOWN_CONNECTION', silentReassignment: false};
        if (existing.ownerId !== ownerId) return {ok: false, code: 'STALE_CONNECTION_LINK', reassignedSilently: false, existingOwnerId: existing.ownerId};
        return {ok: true, connectionId, logicalSessionId: existing.logicalSessionId, ownerId, staleLinkReassigned: false};
    }

    getLink(connectionId) {
        return this.#links.get(connectionId) ? {...this.#links.get(connectionId)} : null;
    }

    recordDeliveryOutcome({requestId, outcome, observedStatus = null, durableStatus = null} = {}) {
        const queueItem = this.#seenRequests.get(requestId);
        if (!queueItem) return {ok: false, code: 'UNKNOWN_REQUEST', notice: null};
        if (this.#notices.has(requestId)) {
            const existing = this.#notices.get(requestId);
            return {ok: true, duplicate: true, notice: {...existing}, outboxEntries: this.#outbox.length, addedOutboxEntry: false, infiniteOutbox: false};
        }
        const boundOutcomes = {QUEUE_FULL: 'queue_full', USER_DECLINED: 'user_declined', DELIVERY_UNKNOWN: 'delivery_unknown'};
        const normalized = boundOutcomes[outcome];
        if (!normalized) return {ok: false, code: 'UNSUPPORTED_OUTCOME', notice: null};
        const notice = {
            noticeId: `notice-${randomUUID()}`,
            requestId: queueItem.requestId,
            queueItemId: queueItem.queueItemId,
            type: normalized,
            boundBestEffort: true,
            requestBound: true,
            observedStatus: observedStatus ?? 'not_delivered',
            durableStatus: durableStatus ?? normalized,
        };
        this.#notices.set(requestId, notice);
        this.#outbox.push(notice);
        return {ok: true, notice: {...notice}, outboxEntries: this.#outbox.length, infiniteOutbox: false};
    }

    // External plugin envelopes must appear in an explicit version matrix.
    classifyPluginEnvelope({pluginId, envelopeVersion, supportedMatrix = {}} = {}) {
        const versions = supportedMatrix[pluginId];
        if (!Array.isArray(versions) || !versions.includes(envelopeVersion)) {
            return {path: 'rejected', status: 'unsupported_plugin_envelope', code: 'UNKNOWN_PLUGIN_ENVELOPE', supported: false, queued: false};
        }
        return {path: 'supported', status: 'supported_plugin_envelope', code: null, supported: true, queued: false};
    }
}

export class PermissionRelay {
    #rateLimit;
    #requests = new Map();
    #hits = new Map();
    #decisions = [];
    #listeners = new Map();
    #disconnected = new Set();

    constructor({rateLimit = {max: 5, windowMs: 60_000}} = {}) {
        this.#rateLimit = rateLimit;
    }

    get decisions() {
        return [...this.#decisions];
    }

    requestPermission({requestId = `perm-${randomUUID()}`, questionId = 'q', question, principal, ownerId, allowedSurfaces = ['local', 'channel'], questionSeq = 1, readOnlyOwner = false} = {}) {
        const request = {
            requestId,
            questionId,
            question,
            principal,
            ownerId,
            allowedSurfaces: [...allowedSurfaces],
            surfaces: Object.fromEntries(allowedSurfaces.map((s) => [s, {surface: s, requestId, state: 'pending', visible: true}])),
            questionSeq,
            readOnlyOwner,
            resolved: false,
            resolvedDecision: null,
            resolvedBy: null,
            buttonsHostInvoked: false,
            stockDialogDependency: false,
        };
        this.#requests.set(requestId, request);
        return {requestId, surfaces: Object.values(request.surfaces).map((s) => ({...s})), questionId, hostBound: true, buttonsHostInvoked: false};
    }

    notifyDisconnect(surface, error = null) {
        this.#disconnected.add(surface);
        for (const request of this.#requests.values()) {
            if (!request.resolved && request.surfaces[surface]) request.surfaces[surface].state = 'disconnected';
        }
        return {surface, disconnected: true, error: error ? String(error.message ?? error) : null, crashed: false};
    }

    submitDecision({requestId, principal, surface = 'local', decision, ownerId, readOnly = false, envelopeVersion = SUPPORTED_ENVELOPE_VERSION, now = Date.now(), questionSeq = null} = {}) {
        if (envelopeVersion !== SUPPORTED_ENVELOPE_VERSION) return {accepted: false, code: 'UNSUPPORTED_ENVELOPE_VERSION', scopeExpanded: false};
        const request = this.#requests.get(requestId);
        if (!request) return {accepted: false, code: 'UNKNOWN_REQUEST'};
        const hits = (this.#hits.get(principal) ?? []).filter((t) => now - t < this.#rateLimit.windowMs);
        if (hits.length >= this.#rateLimit.max) {
            this.#hits.set(principal, hits);
            return {accepted: false, code: 'RATE_LIMITED', authenticatedFloodLimited: true, scopeExpanded: false};
        }
        hits.push(now);
        this.#hits.set(principal, hits);
        if (request.resolved) return {accepted: false, code: 'ALREADY_RESOLVED', firstDecision: request.resolvedDecision, scopeExpanded: false};
        if (readOnly || request.readOnlyOwner) return {accepted: false, code: 'READ_ONLY_OWNER'};
        if (ownerId !== request.ownerId) return {accepted: false, code: 'WRONG_OWNER'};
        if (principal !== request.principal) return {accepted: false, code: 'WRONG_PRINCIPAL', stale: false};
        if (surface !== 'local' && this.#disconnected.has(surface)) return {accepted: false, code: 'SURFACE_DISCONNECTED'};
        if (!request.allowedSurfaces.includes(surface)) return {accepted: false, code: 'SURFACE_NOT_ALLOWED'};
        if (questionSeq !== null && questionSeq !== request.questionSeq) return {accepted: false, code: 'STALE_QUESTION'};
        if (decision !== 'allow' && decision !== 'deny') return {accepted: false, code: 'INVALID_DECISION'};
        request.resolved = true;
        request.resolvedDecision = decision;
        request.resolvedBy = surface;
        const record = {requestId, decision, surface, principal, ownerId, permitCount: decision === 'allow' ? 1 : 0};
        this.#decisions.push(record);
        for (const listener of this.#listeners.get(requestId) ?? []) listener(record);
        return {accepted: true, decision, surface, permitCount: record.permitCount, requestId, resolvedBy: surface};
    }

    onDecision(requestId, listener) {
        if (!this.#listeners.has(requestId)) this.#listeners.set(requestId, []);
        this.#listeners.get(requestId).push(listener);
    }
}

export class McpFacade {
    #supervisor;
    #allowedServers;
    #supportedFacadeVersion;
    #invocations = new Map();
    #maxDepth;
    #results = new Map();
    #uiEvents = [];
    #bindings = new Map();

    constructor({supervisor = new ChildSupervisor(), allowedServers = ['vannevar'], facadeVersion = '1.0.0', maxDepth = 3} = {}) {
        this.#supervisor = supervisor;
        this.#allowedServers = new Set(allowedServers);
        this.#supportedFacadeVersion = facadeVersion;
        this.#maxDepth = maxDepth;
        if (!supervisor.getChild && !supervisor.list) throw new Error('supervisor required');
    }

    get uiEvents() {
        return [...this.#uiEvents];
    }

    invokeTask({serverId, tool = 'task', invocationId, parentAgentId, depth = 1, selection, binding, envelopeVersion = 1, grantPrincipal = null} = {}) {
        if (envelopeVersion !== 1) return {ok: false, code: 'UNSUPPORTED_ENVELOPE_VERSION', createdChildren: 0, documented: true};
        if (!this.#allowedServers.has(serverId) || tool !== 'task') {
            return {ok: false, code: 'UNSUPPORTED_MCP_TOOL', createdChildren: 0, documented: true};
        }
        if (!parentAgentId || !Number.isInteger(depth) || depth < 1 || depth > this.#maxDepth) {
            return {ok: false, code: 'INVALID_PARENT_OR_DEPTH', createdChildren: 0};
        }
        if (!selection || !selection.engineId) return {ok: false, code: 'SELECTION_UNVERIFIED', createdChildren: 0};
        if (binding && (binding.serverId !== serverId || binding.tool !== tool)) {
            return {ok: false, code: 'FOREIGN_IDENTITY_GRANT_DENIED', createdChildren: 0, grantInherited: false, scopeExpanded: false};
        }
        const expected = this.#bindings.get(invocationId);
        if (expected && (expected.serverId !== serverId || expected.tool !== tool || (grantPrincipal && expected.grantPrincipal !== grantPrincipal))) {
            return {ok: false, code: 'FOREIGN_IDENTITY_GRANT_DENIED', createdChildren: 0, grantInherited: false, scopeExpanded: false};
        }
        if (this.#invocations.has(invocationId)) {
            const existing = this.#invocations.get(invocationId);
            return {ok: true, duplicate: true, createdChildren: 0, child: this.#supervisor.getChild(existing.childId), invocationId, nativeAgentMap: false};
        }
        if (binding) this.#bindings.set(invocationId, {serverId: binding.serverId, tool: binding.tool, grantPrincipal: grantPrincipal ?? binding.principal ?? null});
        const child = this.#supervisor.spawnChild({parentAgentId, selection, runtimeId: `mcp-child-${randomUUID()}`});
        const record = {invocationId, childId: child.agentId, serverId, tool, parentAgentId, depth, selection, createdAt: Date.now()};
        this.#invocations.set(invocationId, record);
        this.#uiEvents.push({type: 'child_spawned', source: 'supervisor', childId: child.agentId, invocationId, selection});
        return {ok: true, duplicate: false, createdChildren: 1, child, invocationId, verifiedParent: true, verifiedDepth: depth, verifiedSelection: true, nativeAgentMap: false};
    }

    recordResult({agentId, invocationId, result, runOutcome = 'succeeded'} = {}) {
        const child = this.#supervisor.getChild(agentId);
        if (!child) return {ok: false, code: 'CHILD_UNKNOWN'};
        const record = {agentId, invocationId, result, runOutcome, passedThroughSupervisor: true};
        this.#results.set(agentId, record);
        this.#uiEvents.push({type: 'child_result', source: 'supervisor', agentId, invocationId, result, runOutcome, deliveryState: 'pending'});
        return {ok: true, record, child, uiEventType: 'child_result', passedThroughSupervisor: true, sharedUi: true, nativeOnlyState: false};
    }

    stopTask({agentId, reason = 'user_stop'} = {}) {
        const stopped = this.#supervisor.stopChild(agentId, {reason});
        if (!stopped.ok) return stopped;
        this.#uiEvents.push({type: 'child_stopped', source: 'supervisor', agentId, reason});
        return {...stopped, passedThroughSupervisor: true, uiEventType: 'child_stopped', sharedUi: true};
    }

    listChildren() {
        return this.#supervisor.list();
    }

    describeUnsupportedVersion({component = 'bundled-mcp-facade', version = '99.0.0'} = {}) {
        if (component === 'bundled-mcp-facade' && version === this.#supportedFacadeVersion) {
            return {supported: true, component, version, limitation: null, ownedFollowUp: null, promisesForeignRelease: false};
        }
        return {
            supported: false,
            component,
            version,
            limitation: `Component ${component} version ${version} is outside the supported facade version matrix (${this.#supportedFacadeVersion}).`,
            versionMatrix: {owner: 'vannevar-unified', versions: [this.#supportedFacadeVersion]},
            ownedFollowUp: {owner: 'vannevar-unified', action: 'review-component-compatibility', foreignReleasePromise: false},
            promisesForeignRelease: false,
            documentedLimitation: true,
        };
    }
}
