import assert from 'node:assert/strict';
import {ChannelRouter, PermissionRelay, McpFacade} from '../../../runtime/unified/services/channels/index.mjs';
import {ChildSupervisor} from '../../../runtime/unified/core/delegation.mjs';

const inbound = (overrides = {}) => ({
    envelopeVersion: 1,
    sender: 'alice',
    principal: 'alice',
    verified: true,
    allowlist: ['alice'],
    connectionId: 'conn-1',
    logicalSessionId: 'sess-1',
    requestId: 'req-1',
    payload: 'hello',
    ...overrides,
});

export function getP10Task(key) {
    if (key === 'routing') {
        return {
            task: 'P10_ROUTING',
            cases: [
                {
                    expected: 'sender spoof, duplicate request and rate limit create no foreign or repeated QueueItem',
                    method: 'ChannelRouter.routeInbound verification/dedup/rate probe',
                    run() {
                        const router = new ChannelRouter({principals: {alice: 'stable-a'}, rateLimit: {max: 2, windowMs: 60_000}});
                        const spoof = router.routeInbound({envelope: inbound({sender: 'mallory'}), now: 1000});
                        assert.equal(spoof.status, 'rejected');
                        assert.equal(spoof.code, 'SENDER_SPOOF');
                        assert.equal(spoof.queueItem, null);
                        const first = router.routeInbound({envelope: inbound({requestId: 'r1'}), now: 1001});
                        assert.equal(first.status, 'queued');
                        assert.equal(first.queueItem.principal, 'alice');
                        const duplicate = router.routeInbound({envelope: inbound({requestId: 'r1'}), now: 1002});
                        assert.equal(duplicate.status, 'duplicate');
                        assert.equal(duplicate.newQueueItemsCreated, 0);
                        assert.equal(duplicate.existingQueueItemId, first.queueItem.queueItemId);
                        const second = router.routeInbound({envelope: inbound({requestId: 'r2'}), now: 1003});
                        assert.equal(second.status, 'queued');
                        const limited = router.routeInbound({envelope: inbound({requestId: 'r3'}), now: 1004});
                        assert.equal(limited.code, 'RATE_LIMITED');
                        assert.equal(limited.queueItem, null);
                        assert.equal(router.queueItems.length, 2);
                        assert.ok(router.queueItems.every((q) => q.principal === 'alice'));
                        return {spoofRejected: true, firstQueued: true, duplicateCreated: 0, rateLimited: true, queueItems: router.queueItems.length};
                    },
                },
                {
                    expected: 'connection ownership survives reload and stale links are never silently reassigned',
                    method: 'ChannelRouter link ownership/reload probe',
                    run() {
                        const router = new ChannelRouter();
                        const linked = router.registerLink({connectionId: 'c1', logicalSessionId: 's-logical', ownerId: 'owner-1'});
                        assert.equal(linked.ok, true);
                        const reloaded = router.reloadConnection({connectionId: 'c1', ownerId: 'owner-1'});
                        assert.equal(reloaded.ok, true);
                        assert.equal(reloaded.logicalSessionId, 's-logical');
                        assert.equal(reloaded.staleLinkReassigned, false);
                        const hijack = router.registerLink({connectionId: 'c1', logicalSessionId: 's-other', ownerId: 'owner-2'});
                        assert.equal(hijack.ok, false);
                        assert.equal(hijack.code, 'STALE_CONNECTION_LINK');
                        assert.equal(hijack.reassignedSilently, false);
                        const staleReload = router.reloadConnection({connectionId: 'c1', ownerId: 'owner-2'});
                        assert.equal(staleReload.ok, false);
                        assert.equal(staleReload.code, 'STALE_CONNECTION_LINK');
                        assert.equal(router.getLink('c1').logicalSessionId, 's-logical');
                        assert.equal(router.getLink('c1').ownerId, 'owner-1');
                        return {logicalSession: 's-logical', staleReassigned: false, ownerPreserved: 'owner-1'};
                    },
                },
                {
                    expected: 'QUEUE_FULL, user_declined and delivery_unknown produce request-bound notices without unbounded outbox growth',
                    method: 'ChannelRouter.recordDeliveryOutcome bounded notice probe',
                    run() {
                        const router = new ChannelRouter({principals: {alice: 'stable-a'}});
                        router.routeInbound({envelope: inbound({requestId: 'rq1'}), now: 1});
                        router.routeInbound({envelope: inbound({requestId: 'rq2'}), now: 2});
                        router.routeInbound({envelope: inbound({requestId: 'rq3'}), now: 3});
                        const full = router.recordDeliveryOutcome({requestId: 'rq1', outcome: 'QUEUE_FULL', observedStatus: 'not_queued', durableStatus: 'queue_full'});
                        const declined = router.recordDeliveryOutcome({requestId: 'rq2', outcome: 'USER_DECLINED', observedStatus: 'declined', durableStatus: 'user_declined'});
                        const unknown = router.recordDeliveryOutcome({requestId: 'rq3', outcome: 'DELIVERY_UNKNOWN', observedStatus: 'unobserved', durableStatus: 'delivery_unknown'});
                        assert.equal(full.notice.type, 'queue_full');
                        assert.equal(declined.notice.type, 'user_declined');
                        assert.equal(unknown.notice.type, 'delivery_unknown');
                        assert.equal(full.notice.requestBound, true);
                        assert.equal(full.notice.boundBestEffort, true);
                        assert.equal(full.notice.observedStatus, 'not_queued');
                        assert.equal(full.notice.durableStatus, 'queue_full');
                        const repeat = router.recordDeliveryOutcome({requestId: 'rq1', outcome: 'QUEUE_FULL'});
                        assert.equal(repeat.duplicate, true);
                        assert.equal(repeat.addedOutboxEntry, false);
                        assert.equal(router.outbox.length, 3);
                        assert.equal(repeat.infiniteOutbox, false);
                        return {outcomes: ['queue_full', 'user_declined', 'delivery_unknown'], outboxEntries: 3, repeatAdded: false};
                    },
                },
                {
                    expected: 'unknown external plugin envelope or version follows explicit rejected path while matrix versions are accepted',
                    method: 'ChannelRouter.classifyPluginEnvelope matrix probe',
                    run() {
                        const router = new ChannelRouter();
                        const unknownPlugin = router.classifyPluginEnvelope({pluginId: 'foreign', envelopeVersion: 1, supportedMatrix: {'telegram': [1]}});
                        assert.equal(unknownPlugin.path, 'rejected');
                        assert.equal(unknownPlugin.code, 'UNKNOWN_PLUGIN_ENVELOPE');
                        assert.equal(unknownPlugin.queued, false);
                        const oldVersion = router.classifyPluginEnvelope({pluginId: 'telegram', envelopeVersion: 0, supportedMatrix: {'telegram': [1]}});
                        assert.equal(oldVersion.path, 'rejected');
                        assert.equal(oldVersion.supported, false);
                        const supported = router.classifyPluginEnvelope({pluginId: 'telegram', envelopeVersion: 1, supportedMatrix: {'telegram': [1]}});
                        assert.equal(supported.path, 'supported');
                        assert.equal(supported.supported, true);
                        assert.equal(supported.queued, false);
                        return {unknownPath: unknownPlugin.path, oldVersionPath: oldVersion.path, supportedPath: supported.path};
                    },
                },
            ],
        };
    }
    if (key === 'permission-relay') {
        return {
            task: 'P10_PERMISSION_RELAY',
            cases: [
                {
                    expected: 'local/channel race accepts one valid decision and rejects stale or wrong-principal answers',
                    method: 'PermissionRelay request/submitDecision race probe',
                    run() {
                        const relay = new PermissionRelay();
                        relay.requestPermission({requestId: 'p1', questionId: 'q1', question: 'Write?', principal: 'alice', ownerId: 'owner-1', questionSeq: 3});
                        const first = relay.submitDecision({requestId: 'p1', principal: 'alice', ownerId: 'owner-1', surface: 'local', decision: 'allow', questionSeq: 3});
                        assert.equal(first.accepted, true);
                        assert.equal(first.permitCount, 1);
                        const second = relay.submitDecision({requestId: 'p1', principal: 'alice', ownerId: 'owner-1', surface: 'channel', decision: 'deny', questionSeq: 3});
                        assert.equal(second.accepted, false);
                        assert.equal(second.code, 'ALREADY_RESOLVED');
                        relay.requestPermission({requestId: 'p2', questionId: 'q2', question: 'Run?', principal: 'alice', ownerId: 'owner-1', questionSeq: 1});
                        const wrongPrincipal = relay.submitDecision({requestId: 'p2', principal: 'mallory', ownerId: 'owner-1', surface: 'channel', decision: 'allow', questionSeq: 1});
                        assert.equal(wrongPrincipal.code, 'WRONG_PRINCIPAL');
                        const stale = relay.submitDecision({requestId: 'p2', principal: 'alice', ownerId: 'owner-1', surface: 'channel', decision: 'allow', questionSeq: 0});
                        assert.equal(stale.code, 'STALE_QUESTION');
                        const valid = relay.submitDecision({requestId: 'p2', principal: 'alice', ownerId: 'owner-1', surface: 'channel', decision: 'deny', questionSeq: 1});
                        assert.equal(valid.accepted, true);
                        assert.equal(relay.decisions.length, 2);
                        return {firstSurface: first.surface, racePermitCount: 1, wrongPrincipalRejected: true, staleRejected: true, validDecisions: 2};
                    },
                },
                {
                    expected: 'relay disconnect during a question does not crash or block the local answer',
                    method: 'PermissionRelay.notifyDisconnect and local decision probe',
                    run() {
                        const relay = new PermissionRelay();
                        relay.requestPermission({requestId: 'p3', questionId: 'q3', question: 'Write?', principal: 'alice', ownerId: 'owner-1'});
                        const disconnected = relay.notifyDisconnect('channel', new Error('plugin failed'));
                        assert.equal(disconnected.crashed, false);
                        assert.equal(disconnected.disconnected, true);
                        const local = relay.submitDecision({requestId: 'p3', principal: 'alice', ownerId: 'owner-1', surface: 'local', decision: 'allow'});
                        assert.equal(local.accepted, true);
                        assert.equal(local.permitCount, 1);
                        const viaDownRelay = relay.submitDecision({requestId: 'p3', principal: 'alice', ownerId: 'owner-1', surface: 'channel', decision: 'deny'});
                        assert.equal(viaDownRelay.accepted, false);
                        return {crashed: false, localAccepted: true, permitCount: 1};
                    },
                },
                {
                    expected: 'read-only window or wrong owner cannot issue Allow',
                    method: 'PermissionRelay owner/read-only decision probe',
                    run() {
                        const relay = new PermissionRelay();
                        relay.requestPermission({requestId: 'p4', questionId: 'q4', question: 'Write?', principal: 'alice', ownerId: 'owner-1'});
                        const ro = relay.submitDecision({requestId: 'p4', principal: 'alice', ownerId: 'owner-1', surface: 'channel', decision: 'allow', readOnly: true});
                        assert.equal(ro.accepted, false);
                        assert.equal(ro.code, 'READ_ONLY_OWNER');
                        const wrongOwner = relay.submitDecision({requestId: 'p4', principal: 'alice', ownerId: 'owner-2', surface: 'channel', decision: 'allow'});
                        assert.equal(wrongOwner.accepted, false);
                        assert.equal(wrongOwner.code, 'WRONG_OWNER');
                        relay.requestPermission({requestId: 'p5', questionId: 'q5', question: 'Write?', principal: 'alice', ownerId: 'owner-1', readOnlyOwner: true});
                        const roRequest = relay.submitDecision({requestId: 'p5', principal: 'alice', ownerId: 'owner-1', surface: 'local', decision: 'allow'});
                        assert.equal(roRequest.code, 'READ_ONLY_OWNER');
                        assert.equal(relay.decisions.length, 0);
                        return {readOnlyRejected: true, wrongOwnerRejected: true, permits: 0};
                    },
                },
                {
                    expected: 'authenticated flood and unknown or stale envelopes are bounded without expanding scope',
                    method: 'PermissionRelay flood/envelope probe',
                    run() {
                        const relay = new PermissionRelay({rateLimit: {max: 2, windowMs: 60_000}});
                        relay.requestPermission({requestId: 'p6', questionId: 'q6', question: 'Write?', principal: 'alice', ownerId: 'owner-1'});
                        const oldEnvelope = relay.submitDecision({requestId: 'p6', principal: 'alice', ownerId: 'owner-1', surface: 'channel', decision: 'allow', envelopeVersion: 0});
                        assert.equal(oldEnvelope.accepted, false);
                        assert.equal(oldEnvelope.code, 'UNSUPPORTED_ENVELOPE_VERSION');
                        assert.equal(oldEnvelope.scopeExpanded, false);
                        const a = relay.submitDecision({requestId: 'p6', principal: 'alice', ownerId: 'wrong-1', surface: 'channel', decision: 'allow', now: 1});
                        const b = relay.submitDecision({requestId: 'p6', principal: 'alice', ownerId: 'wrong-2', surface: 'channel', decision: 'allow', now: 2});
                        assert.equal(a.code, 'WRONG_OWNER');
                        assert.equal(b.code, 'WRONG_OWNER');
                        const flood = relay.submitDecision({requestId: 'p6', principal: 'alice', ownerId: 'owner-1', surface: 'channel', decision: 'allow', now: 3});
                        assert.equal(flood.accepted, false);
                        assert.equal(flood.code, 'RATE_LIMITED');
                        assert.equal(flood.authenticatedFloodLimited, true);
                        assert.equal(flood.scopeExpanded, false);
                        assert.equal(relay.decisions.length, 0);
                        return {oldEnvelopeRejected: true, floodLimited: true, scopeExpanded: false, permits: 0};
                    },
                },
            ],
        };
    }
    return {
        task: 'P10_MCP_FACADE',
        cases: [
            {
                expected: 'MCP task creates one child with verified parent, depth and selection',
                method: 'McpFacade.invokeTask valid invocation probe',
                run() {
                    const supervisor = new ChildSupervisor();
                    const facade = new McpFacade({supervisor, allowedServers: ['vannevar']});
                    const out = facade.invokeTask({serverId: 'vannevar', tool: 'task', invocationId: 'inv-1', parentAgentId: 'root-1', depth: 1, selection: {engineId: 'pi', providerProfileId: 'p1', modelId: 'm1'}});
                    assert.equal(out.ok, true);
                    assert.equal(out.createdChildren, 1);
                    assert.equal(out.child.parentAgentId, 'root-1');
                    assert.equal(out.child.selection.engineId, 'pi');
                    assert.equal(out.verifiedParent, true);
                    assert.equal(out.verifiedDepth, 1);
                    assert.equal(out.verifiedSelection, true);
                    assert.equal(out.nativeAgentMap, false);
                    const children = facade.listChildren();
                    assert.equal(children.length, 1);
                    assert.equal(children[0].agentId, out.child.agentId);
                    return {created: 1, childId: out.child.agentId, parent: 'root-1', depth: 1, selection: 'pi'};
                },
            },
            {
                expected: 'repeated invocation is idempotent and foreign server/tool identity inherits no grant',
                method: 'McpFacade.invokeTask duplicate/foreign identity probe',
                run() {
                    const supervisor = new ChildSupervisor();
                    const facade = new McpFacade({supervisor, allowedServers: ['vannevar']});
                    const args = {serverId: 'vannevar', tool: 'task', invocationId: 'inv-2', parentAgentId: 'root-1', depth: 1, selection: {engineId: 'claude'}, binding: {serverId: 'vannevar', tool: 'task', principal: 'alice'}, grantPrincipal: 'alice'};
                    const first = facade.invokeTask(args);
                    const second = facade.invokeTask(args);
                    assert.equal(first.createdChildren, 1);
                    assert.equal(second.duplicate, true);
                    assert.equal(second.createdChildren, 0);
                    assert.equal(second.child.agentId, first.child.agentId);
                    assert.equal(facade.listChildren().length, 1);
                    const foreignBinding = facade.invokeTask({...args, invocationId: 'inv-3', binding: {serverId: 'other-server', tool: 'task', principal: 'alice'}});
                    assert.equal(foreignBinding.ok, false);
                    assert.equal(foreignBinding.code, 'FOREIGN_IDENTITY_GRANT_DENIED');
                    assert.equal(foreignBinding.grantInherited, false);
                    assert.equal(foreignBinding.createdChildren, 0);
                    const foreignReuse = facade.invokeTask({...args, binding: undefined, grantPrincipal: 'mallory'});
                    assert.equal(foreignReuse.ok, false);
                    assert.equal(foreignReuse.code, 'FOREIGN_IDENTITY_GRANT_DENIED');
                    assert.equal(facade.listChildren().length, 1);
                    return {duplicateCreated: 0, foreignGrantInherited: false, children: 1};
                },
            },
            {
                expected: 'result and Stop go through the existing Supervisor and shared UI rather than private native state',
                method: 'McpFacade.recordResult/stopTask shared supervisor probe',
                run() {
                    const supervisor = new ChildSupervisor();
                    const facade = new McpFacade({supervisor, allowedServers: ['vannevar']});
                    const spawned = facade.invokeTask({serverId: 'vannevar', invocationId: 'inv-4', parentAgentId: 'root-1', depth: 1, selection: {engineId: 'pi'}});
                    const childId = spawned.child.agentId;
                    const result = facade.recordResult({agentId: childId, invocationId: 'inv-4', result: 'done'});
                    assert.equal(result.ok, true);
                    assert.equal(result.passedThroughSupervisor, true);
                    assert.equal(result.sharedUi, true);
                    assert.equal(result.nativeOnlyState, false);
                    assert.equal(result.child.agentId, childId);
                    const stopped = facade.stopTask({agentId: childId, reason: 'user_stop'});
                    assert.equal(stopped.ok, true);
                    assert.equal(stopped.state, 'stopped');
                    assert.equal(stopped.passedThroughSupervisor, true);
                    assert.equal(supervisor.getChild(childId).state, 'stopped');
                    const types = facade.uiEvents.map((e) => e.type);
                    assert.ok(types.includes('child_spawned'));
                    assert.ok(types.includes('child_result'));
                    assert.ok(types.includes('child_stopped'));
                    return {resultSharedUi: true, stoppedState: stopped.state, uiEventTypes: types};
                },
            },
            {
                expected: 'unsupported external component version has documented limitation and owned follow-up without promising a foreign release',
                method: 'McpFacade.describeUnsupportedVersion probe',
                run() {
                    const facade = new McpFacade({supervisor: new ChildSupervisor(), allowedServers: ['vannevar'], facadeVersion: '1.0.0'});
                    const unsupported = facade.describeUnsupportedVersion({component: 'third-party-mcp', version: '9.0.0'});
                    assert.equal(unsupported.supported, false);
                    assert.equal(unsupported.documentedLimitation, true);
                    assert.ok(unsupported.limitation.includes('9.0.0'));
                    assert.equal(unsupported.versionMatrix.owner, 'vannevar-unified');
                    assert.ok(unsupported.versionMatrix.versions.includes('1.0.0'));
                    assert.equal(unsupported.ownedFollowUp.owner, 'vannevar-unified');
                    assert.equal(unsupported.promisesForeignRelease, false);
                    assert.equal(unsupported.ownedFollowUp.foreignReleasePromise, false);
                    const current = facade.describeUnsupportedVersion({component: 'bundled-mcp-facade', version: '1.0.0'});
                    assert.equal(current.supported, true);
                    assert.equal(current.limitation, null);
                    return {unsupportedDocumented: true, owner: unsupported.ownedFollowUp.owner, promisesForeignRelease: false, currentSupported: true};
                },
            },
        ],
    };
}
