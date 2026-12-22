import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {LegacyMetadataIndex, LegacyImporter, LegacyContinuation, createControlledCopy} from '../../../runtime/unified/services/legacy-history/index.mjs';

const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function getP09Task(key, root) {
    if (key === 'index') {
        return {
            task: 'P09_INDEX',
            cases: [
                {
                    expected: 'Index API exposes supported source metadata with native provenance and explicit partial flags',
                    method: 'LegacyMetadataIndex.index supported source probe',
                    run() {
                        const dir = path.join(root, 'index-supported');
                        mkdirSync(dir, {recursive: true});
                        writeFileSync(path.join(dir, 'session.json'), '{"ok":true}');
                        const index = new LegacyMetadataIndex({supportedVersions: ['v1']});
                        const out = index.index({sourceId: 'claude-legacy', nativeDirectory: dir, formatVersion: 'v1', nativeRef: 'native-1', metadata: {title: 'Legacy', messages: 2}, partial: true});
                        assert.equal(out.status, 'supported');
                        assert.equal(out.indexed, true);
                        assert.equal(out.metadata.title, 'Legacy');
                        assert.equal(out.nativeProvenance.sourceId, 'claude-legacy');
                        assert.equal(out.nativeProvenance.formatVersion, 'v1');
                        assert.equal(out.partial, true);
                        assert.equal(index.originalWrites, 0);
                        return {status: out.status, provenance: out.nativeProvenance, metadata: out.metadata, partial: out.partial};
                    },
                },
                {
                    expected: 'missing native directory preserves canonical rows and launches no other CLI',
                    method: 'LegacyMetadataIndex.inspectSource missing directory probe',
                    run() {
                        const index = new LegacyMetadataIndex({supportedVersions: ['v1']});
                        const canonicalRow = {sessionId: 's-canon', title: 'Canonical row'};
                        const out = index.inspectSource({sourceId: 'pi-legacy', nativeDirectory: path.join(root, 'does-not-exist'), formatVersion: 'v1', nativeRef: 'n-missing', canonicalRow});
                        assert.equal(out.status, 'missing_native_directory');
                        assert.equal(out.cliLaunched, false);
                        assert.equal(index.cliLaunches, 0);
                        assert.equal(out.rows.length, 1);
                        assert.equal(out.rows[0].sessionId, 's-canon');
                        assert.equal(out.rows[0].status, 'missing_native_directory');
                        return {status: out.status, cliLaunched: false, rows: out.rows.length, canonicalRowPreserved: true};
                    },
                },
                {
                    expected: 'unknown legacy format performs no write or repair of original bytes',
                    method: 'LegacyMetadataIndex.inspectSource unsupported format probe',
                    run() {
                        const dir = path.join(root, 'index-unknown');
                        mkdirSync(dir, {recursive: true});
                        const file = path.join(dir, 'native.bin');
                        writeFileSync(file, 'immutable-original');
                        const before = sha(file);
                        const index = new LegacyMetadataIndex({supportedVersions: ['v1']});
                        const out = index.index({sourceId: 'legacy', nativeDirectory: dir, formatVersion: 'v99', nativeRef: 'n-unknown', metadata: {}});
                        assert.equal(out.status, 'unsupported_format');
                        assert.equal(out.indexed, false);
                        assert.equal(out.writePerformed, false);
                        assert.equal(out.repairPerformed, false);
                        assert.equal(out.originalModified, false);
                        assert.equal(sha(file), before);
                        return {status: out.status, writePerformed: false, repairPerformed: false, originalBytesUnchanged: true};
                    },
                },
                {
                    expected: 'reindexing same source/version identity is idempotent and does not duplicate rows',
                    method: 'LegacyMetadataIndex.index repeated identity probe',
                    run() {
                        const dir = path.join(root, 'index-idempotent');
                        mkdirSync(dir, {recursive: true});
                        writeFileSync(path.join(dir, 'session.json'), '{}');
                        const index = new LegacyMetadataIndex({supportedVersions: ['v1']});
                        const input = {sourceId: 'claude-legacy', nativeDirectory: dir, formatVersion: 'v1', nativeRef: 'native-1', metadata: {title: 'One'}};
                        const first = index.index(input);
                        const second = index.index(input);
                        assert.equal(first.indexed, true);
                        assert.equal(second.indexed, true);
                        assert.equal(second.reindexed, false);
                        assert.equal(second.duplicateIndexed, false);
                        assert.equal(second.indexVersion, first.indexVersion);
                        assert.equal(index.rows.length, 1);
                        return {firstIndexVersion: first.indexVersion, secondIndexVersion: second.indexVersion, rows: index.rows.length, duplicatePrevented: true};
                    },
                },
            ],
        };
    }
    if (key === 'import') {
        return {
            task: 'P09_IMPORT',
            cases: [
                {
                    expected: 'branch, compaction, tool and subagent records map completely to canonical events',
                    method: 'LegacyImporter.mapRecord declared corpus probe',
                    run() {
                        const importer = new LegacyImporter();
                        const expected = {user: 'user_input', assistant: 'assistant_message', branch: 'branch_note', compaction: 'compaction_summary', tool_call: 'tool_call', tool_result: 'tool_result', subagent: 'subagent_started', subagent_result: 'subagent_result'};
                        const events = Object.entries(expected).map(([type]) => importer.mapRecord({type, recordId: `r-${type}`, content: `c-${type}`, sourceId: 'legacy', nativeRef: 'n1', branchRef: 'b1', compactedRange: [0, 2], toolName: 'Read', toolCallId: 't1', subagentId: 'sa1'}));
                        assert.deepEqual(events.map((e) => e.eventType), Object.values(expected));
                        assert.ok(events.every((e) => e.kind === 'canonical_event' && e.nativeProvenance.sourceId === 'legacy'));
                        return {mappings: events.map((e) => e.eventType), provenance: true};
                    },
                },
                {
                    expected: 'crash, repeat and cancel never duplicate records and source bytes remain unchanged',
                    method: 'LegacyImporter.importRecords crash/resume/cancel probe',
                    run() {
                        const original = path.join(root, 'legacy-source.json');
                        mkdirSync(root, {recursive: true});
                        const records = [
                            {type: 'user', recordId: 'r1', content: 'one'},
                            {type: 'tool_call', recordId: 'r2', content: 'two', toolName: 'Bash'},
                            {type: 'branch', recordId: 'r3', content: 'three', branchRef: 'b1'},
                            {type: 'subagent', recordId: 'r4', content: 'four', subagentId: 'sa'},
                        ];
                        writeFileSync(original, JSON.stringify(records));
                        const before = sha(original);
                        const controlled = createControlledCopy(original, path.join(root, 'controlled'));
                        const importer = new LegacyImporter();
                        const destination = path.join(root, 'destination');
                        const crashed = importer.importRecords({controlledCopyPath: controlled.targetPath, destinationRoot: destination, sourceIdentity: 'legacy-v1', records, crashAfter: 2});
                        assert.equal(crashed.status, 'crashed');
                        assert.equal(crashed.committedCount, 2);
                        const resumed = importer.importRecords({controlledCopyPath: controlled.targetPath, destinationRoot: destination, sourceIdentity: 'legacy-v1', records});
                        assert.equal(resumed.status, 'complete');
                        assert.equal(resumed.committedCount, 4);
                        const repeated = importer.importRecords({controlledCopyPath: controlled.targetPath, destinationRoot: destination, sourceIdentity: 'legacy-v1', records});
                        assert.equal(repeated.committedCount, 4);
                        const cancelled = importer.importRecords({controlledCopyPath: controlled.targetPath, destinationRoot: destination, sourceIdentity: 'legacy-v1', records, cancel: true});
                        assert.equal(cancelled.status, 'cancelled');
                        assert.equal(cancelled.committedCount, 4);
                        assert.equal(sha(original), before);
                        assert.equal(sha(controlled.targetPath), before);
                        return {crashedAt: 2, resumedCount: 4, repeatedCount: 4, cancelledCount: 4, sourceBytesUnchanged: true};
                    },
                },
                {
                    expected: 'missing or unknown native fields produce explicit documented loss rather than invented events',
                    method: 'LegacyImporter.mapRecord and importRecords loss probe',
                    run() {
                        const importer = new LegacyImporter();
                        const unknown = importer.mapRecord({type: 'mystery', recordId: 'u1', content: 'x'});
                        const missing = importer.mapRecord({type: 'assistant', recordId: 'u2'});
                        assert.equal(unknown.kind, 'import_loss');
                        assert.equal(unknown.reason, 'UNKNOWN_RECORD_TYPE');
                        assert.equal(unknown.unsupported, true);
                        assert.equal(unknown.fabricated, false);
                        assert.equal(missing.kind, 'import_loss');
                        assert.equal(missing.reason, 'MISSING_CONTENT');
                        assert.equal(missing.fabricated, false);
                        const copy = path.join(root, 'loss-copy.json');
                        writeFileSync(copy, '[]');
                        const out = importer.importRecords({controlledCopyPath: copy, destinationRoot: path.join(root, 'loss-dest'), sourceIdentity: 'loss', records: [{type: 'mystery', recordId: 'u1', content: 'x'}]});
                        assert.equal(out.lossRecords.length, 1);
                        assert.equal(out.lossRecords[0].kind, 'import_loss');
                        return {unknown: unknown.reason, missing: missing.reason, fabricated: false, lossRecords: out.lossRecords.length};
                    },
                },
                {
                    expected: 'imported historical inputs never enter the active dispatch queue',
                    method: 'LegacyImporter importRecords queue isolation probe',
                    run() {
                        const copy = path.join(root, 'queue-copy.json');
                        writeFileSync(copy, '[]');
                        const importer = new LegacyImporter();
                        const out = importer.importRecords({controlledCopyPath: copy, destinationRoot: path.join(root, 'queue-dest'), sourceIdentity: 'queue-src', records: [{type: 'user', recordId: 'q1', content: 'historical prompt'}]});
                        assert.equal(out.activeDispatchQueue.length, 0);
                        assert.equal(out.importedInputsQueued, false);
                        assert.equal(importer.activeDispatchQueue().length, 0);
                        assert.ok(out.canonicalEvents.every((e) => e.historical === true && e.dispatchable === false));
                        return {activeDispatchQueue: 0, importedInputsQueued: false, historical: true, dispatchable: false};
                    },
                },
            ],
        };
    }
    return {
        task: 'P09_CONTINUATION',
        cases: [
            {
                expected: 'continuation records distinct source and new native reference while original session receives no new records',
                method: 'LegacyContinuation.planContinuation probe',
                run() {
                    const continuation = new LegacyContinuation();
                    const history = [{type: 'user', content: 'earlier'}];
                    const plan = continuation.planContinuation({importedSession: {history}, sourceRef: 'legacy-source-1', engine: 'claude', providerProfileId: 'p1', modelId: 'm1', nativeRefFactory: () => 'native-new-1'});
                    assert.equal(plan.ok, true);
                    assert.equal(plan.sourceRef, 'legacy-source-1');
                    assert.equal(plan.newNativeRef, 'native-new-1');
                    assert.equal(plan.distinctSourceAndNative, true);
                    assert.equal(plan.originalSessionModified, false);
                    assert.equal(plan.originalSessionAppendedRecords, 0);
                    assert.equal(plan.history.length, 1);
                    assert.equal(continuation.originalWrites, 0);
                    return {source: plan.sourceRef, native: plan.newNativeRef, originalModified: false, history: 1};
                },
            },
            {
                expected: 'missing native reference returns clear migration path with no silent fallback',
                method: 'LegacyContinuation.planContinuation missing ref probe',
                run() {
                    const continuation = new LegacyContinuation();
                    const plan = continuation.planContinuation({importedSession: {}, sourceRef: null, nativeRefFactory: () => 'unused'});
                    assert.equal(plan.ok, false);
                    assert.equal(plan.code, 'MISSING_NATIVE_REF');
                    assert.equal(plan.silentFallback, false);
                    assert.equal(plan.implicitRun, false);
                    assert.ok(plan.migrationPath.actions.length > 0);
                    assert.equal(plan.migrationPath.silentFallback, false);
                    return {code: plan.code, migrationActions: plan.migrationPath.actions.length, silentFallback: false};
                },
            },
            {
                expected: 'fork or resume is admitted only with confirmed ownership, version and exclusive capability; disputed same-native resume is denied',
                method: 'LegacyContinuation.checkResumeCapability probe',
                run() {
                    const continuation = new LegacyContinuation();
                    const unconfirmed = continuation.checkResumeCapability({});
                    assert.equal(unconfirmed.allowed, false);
                    assert.equal(unconfirmed.silentFallback, false);
                    const disputed = continuation.checkResumeCapability({ownershipConfirmed: true, sameNativeResume: true});
                    assert.equal(disputed.allowed, false);
                    assert.equal(disputed.code, 'DISPUTED_SAME_NATIVE_RESUME');
                    const resume = continuation.checkResumeCapability({ownershipConfirmed: true, versionVerified: true, exclusivePath: true});
                    assert.equal(resume.allowed, true);
                    assert.equal(resume.path, 'exclusive_resume');
                    const fork = continuation.checkResumeCapability({ownershipConfirmed: true, versionVerified: true, forkAvailable: true});
                    assert.equal(fork.allowed, true);
                    assert.equal(fork.path, 'exclusive_fork');
                    return {unconfirmed: false, disputedCode: disputed.code, resumePath: resume.path, forkPath: fork.path};
                },
            },
            {
                expected: 'new prompt attempt is durable before executable start and loaded history never becomes an implicit run',
                method: 'LegacyContinuation.createDurablePromptAttempt probe',
                run() {
                    const continuation = new LegacyContinuation();
                    const plan = continuation.planContinuation({importedSession: {history: [{type: 'user', content: 'old'}]}, sourceRef: 'legacy-1', engine: 'pi', providerProfileId: 'p1', modelId: 'm1', nativeRefFactory: () => 'native-2'});
                    const attemptsDir = path.join(root, 'attempts');
                    mkdirSync(attemptsDir, {recursive: true});
                    const attemptsFile = path.join(attemptsDir, 'attempt.json');
                    const persistAttempt = (attempt) => {
                        writeFileSync(attemptsFile, JSON.stringify(attempt));
                        persistAttempt.lastPersisted = attempt;
                    };
                    let durableBeforeExecution = false;
                    let executionObservedAttempt = null;
                    const out = continuation.createDurablePromptAttempt({
                        plan,
                        history: plan.history,
                        input: 'new prompt',
                        persistAttempt,
                        startExecutable: ({attempt, persistedAttemptAvailable}) => {
                            durableBeforeExecution = persistedAttemptAvailable && existsSync(attemptsFile);
                            executionObservedAttempt = JSON.parse(readFileSync(attemptsFile, 'utf8'));
                            assert.equal(executionObservedAttempt.attemptId, attempt.attemptId);
                            return {started: true};
                        },
                    });
                    assert.equal(out.ok, true);
                    assert.equal(out.attemptDurableBeforeExecution, true);
                    assert.equal(durableBeforeExecution, true);
                    assert.equal(out.executableStarted, true);
                    assert.equal(out.historyLoadedImplicitRun, false);
                    assert.equal(executionObservedAttempt.historyImplicitRun, false);
                    return {durableBeforeExecution: true, executableStarted: true, implicitRun: false};
                },
            },
        ],
    };
}
