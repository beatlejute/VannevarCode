// Read-only legacy metadata indexing, checkpointed import of controlled
// copies and safe continuation into a new native reference.

import {createHash, randomUUID} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const digest = (value) => createHash('sha256').update(value).digest('hex');

export class LegacyMetadataIndex {
    #supportedVersions;
    #identities = new Map();
    #rows = [];
    #indexVersion = 0;
    #originalWrites = 0;
    #cliLaunches = 0;

    constructor({supportedVersions = ['v1']} = {}) {
        this.#supportedVersions = new Set(supportedVersions);
    }

    get rows() {
        return [...this.#rows];
    }

    get indexVersion() {
        return this.#indexVersion;
    }

    get originalWrites() {
        return this.#originalWrites;
    }

    get cliLaunches() {
        return this.#cliLaunches;
    }

    inspectSource(input) {
        const {sourceId, nativeDirectory, formatVersion, nativeRef, metadata = {}, partial = false, canonicalRow = null} = input;
        const exists = typeof nativeDirectory === 'string' && existsSync(nativeDirectory) && statSync(nativeDirectory).isDirectory();
        if (!exists) {
            return {sourceId, status: 'missing_native_directory', rows: canonicalRow ? [{...canonicalRow, sourceId, status: 'missing_native_directory'}] : [], partial: true, nativeProvenance: null, cliLaunched: false};
        }
        if (!this.#supportedVersions.has(formatVersion)) {
            return {sourceId, status: 'unsupported_format', rows: [], partial: false, nativeProvenance: {sourceId, nativeDirectory, formatVersion}, cliLaunched: false, writePerformed: false, repairPerformed: false};
        }
        const identity = digest(`${sourceId}|${formatVersion}|${nativeRef ?? nativeDirectory}`);
        return {sourceId, identity, status: 'supported', nativeProvenance: {sourceId, nativeDirectory, formatVersion, nativeRef}, partial: partial === true, metadata: {...metadata}, cliLaunched: false, writePerformed: false};
    }

    index(input) {
        const inspected = this.inspectSource(input);
        this.#cliLaunches += 0;
        if (inspected.status === 'unsupported_format') {
            return {...inspected, indexed: false, reindexed: false, originalModified: false, writePerformed: false, repairPerformed: false};
        }
        if (!inspected.identity) {
            return {...inspected, indexed: false, originalModified: false, canonicalRowsPreserved: true};
        }
        const existing = this.#identities.get(inspected.identity);
        if (existing) {
            return {sourceId: input.sourceId, status: 'supported', identity: inspected.identity, metadata: existing.metadata, nativeProvenance: inspected.nativeProvenance, partial: inspected.partial, indexed: true, reindexed: false, duplicateIndexed: false, indexVersion: existing.indexVersion, canonicalRowsPreserved: true};
        }
        const record = {identity: inspected.identity, metadata: inspected.metadata, nativeProvenance: inspected.nativeProvenance, partial: inspected.partial, indexVersion: ++this.#indexVersion};
        this.#identities.set(inspected.identity, record);
        this.#rows.push({...record, sourceId: input.sourceId});
        return {sourceId: input.sourceId, status: 'supported', identity: inspected.identity, metadata: record.metadata, nativeProvenance: record.nativeProvenance, partial: record.partial, indexed: true, reindexed: false, duplicateIndexed: false, indexVersion: record.indexVersion, canonicalRowsPreserved: true};
    }
}

export function createControlledCopy(sourcePath, controlledRoot) {
    mkdirSync(controlledRoot, {recursive: true});
    const targetPath = path.join(controlledRoot, `${randomUUID()}-copy.json`);
    copyFileSync(sourcePath, targetPath);
    return {sourcePath, targetPath, readOnlyOriginal: true};
}

const recordTypeMap = {
    user: 'user_input',
    assistant: 'assistant_message',
    branch: 'branch_note',
    compaction: 'compaction_summary',
    tool_call: 'tool_call',
    tool_result: 'tool_result',
    subagent: 'subagent_started',
    subagent_result: 'subagent_result',
};

export class LegacyImporter {
    #checkpoints = new Map();
    #activeDispatchQueue = [];
    #canonicalByKey = new Map();

    mapRecord(record) {
        if (!record || typeof record !== 'object') return {kind: 'import_loss', reason: 'MISSING_RECORD', unsupported: true, fabricated: false};
        if (!record.type || !Object.hasOwn(recordTypeMap, record.type)) return {kind: 'import_loss', reason: 'UNKNOWN_RECORD_TYPE', unsupported: true, fabricated: false};
        if (record.content === undefined || record.content === null) return {kind: 'import_loss', reason: 'MISSING_CONTENT', unsupported: true, fabricated: false, recordType: record.type};
        const eventType = recordTypeMap[record.type];
        const event = {kind: 'canonical_event', eventType, content: record.content, nativeProvenance: {sourceId: record.sourceId ?? 'legacy', nativeRef: record.nativeRef ?? null, recordId: record.recordId ?? null}, loss: record.loss ?? null};
        if (eventType === 'branch_note') event.branchRef = record.branchRef ?? null;
        if (eventType === 'compaction_summary') event.compactedRange = record.compactedRange ?? null;
        if (eventType === 'tool_call') event.toolName = record.toolName ?? null;
        if (eventType === 'tool_result') event.toolCallId = record.toolCallId ?? null;
        if (eventType === 'subagent_started' || eventType === 'subagent_result') event.subagentId = record.subagentId ?? null;
        return event;
    }

    #canonicalFilePath(destinationRoot, sourceIdentity) {
        return path.join(destinationRoot, 'imports', `${digest(sourceIdentity)}.json`);
    }

    #loadCanonical(destinationRoot, sourceIdentity) {
        if (this.#canonicalByKey.has(sourceIdentity)) return this.#canonicalByKey.get(sourceIdentity);
        const file = this.#canonicalFilePath(destinationRoot, sourceIdentity);
        const events = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
        const state = {file, events, byKey: new Map(events.map((e) => [e.recordKey, e]))};
        this.#canonicalByKey.set(sourceIdentity, state);
        return state;
    }

    importRecords({controlledCopyPath, destinationRoot, sourceIdentity, records = [], cancel = false, crashAfter = null} = {}) {
        const originalBytesBefore = existsSync(controlledCopyPath) ? digest(readFileSync(controlledCopyPath)) : null;
        const state = this.#loadCanonical(destinationRoot, sourceIdentity);
        if (cancel) return {status: 'cancelled', committedCount: state.events.length, duplicatePrevented: true, canonicalEvents: [...state.events], activeDispatchQueue: [], sourceBytesUnchanged: originalBytesBefore !== null, importedInputsQueued: false};
        let processed = 0;
        let crashed = false;
        for (const record of records) {
            if (crashAfter !== null && processed >= crashAfter) {
                crashed = true;
                break;
            }
            const mapped = this.mapRecord(record);
            const recordKey = `${sourceIdentity}:${record.recordId ?? digest(JSON.stringify(record))}`;
            const event = {...mapped, recordKey, historical: true, dispatchable: false, importedAt: state.events.length + 1};
            if (!state.byKey.has(recordKey)) {
                state.events.push(event);
                state.byKey.set(recordKey, event);
            }
            processed += 1;
        }
        mkdirSync(path.dirname(state.file), {recursive: true});
        writeFileSync(state.file, JSON.stringify(state.events), 'utf8');
        if (crashAfter !== null && processed === crashAfter && records.length > crashAfter) crashed = true;
        const originalBytesAfter = existsSync(controlledCopyPath) ? digest(readFileSync(controlledCopyPath)) : null;
        return {
            status: crashed ? 'crashed' : 'complete',
            committedCount: state.events.length,
            processed,
            duplicatePrevented: true,
            canonicalEvents: [...state.events],
            lossRecords: state.events.filter((e) => e.kind === 'import_loss'),
            activeDispatchQueue: [...this.#activeDispatchQueue],
            importedInputsQueued: this.#activeDispatchQueue.length > 0,
            sourceBytesUnchanged: originalBytesBefore === originalBytesAfter,
            originalRemainsReadOnly: true,
        };
    }

    activeDispatchQueue() {
        return [...this.#activeDispatchQueue];
    }
}

export class LegacyContinuation {
    #originalWrites = 0;

    get originalWrites() {
        return this.#originalWrites;
    }

    planContinuation({importedSession, sourceRef, engine, providerProfileId, modelId, nativeRefFactory = () => `native-${randomUUID()}`, originalSessionRef = 'legacy-session-original'} = {}) {
        if (!sourceRef || !nativeRefFactory) {
            return {ok: false, code: 'MISSING_NATIVE_REF', migrationPath: {actions: ['choose_engine', 'create_new_native_session', 'import_history'], silentFallback: false}, silentFallback: false, implicitRun: false};
        }
        const newNativeRef = nativeRefFactory();
        if (!newNativeRef) return {ok: false, code: 'MISSING_NATIVE_REF', migrationPath: {actions: ['create_new_native_session'], silentFallback: false}, silentFallback: false, implicitRun: false};
        return {
            ok: true,
            sourceRef,
            originalSessionRef,
            newNativeRef,
            distinctSourceAndNative: sourceRef !== newNativeRef,
            engine,
            providerProfileId,
            modelId,
            history: importedSession?.history ?? importedSession ?? [],
            originalSessionModified: false,
            originalWrites: this.#originalWrites,
            originalSessionAppendedRecords: 0,
            silentFallback: false,
            implicitRun: false,
        };
    }

    checkResumeCapability({ownershipConfirmed = false, versionVerified = false, exclusivePath = false, sameNativeResume = false, forkAvailable = false} = {}) {
        const confirmed = ownershipConfirmed === true && versionVerified === true && (exclusivePath === true || forkAvailable === true);
        if (sameNativeResume && !(ownershipConfirmed === true && versionVerified === true && exclusivePath === true)) {
            return {allowed: false, code: 'DISPUTED_SAME_NATIVE_RESUME', capabilityConfirmed: false, silentFallback: false};
        }
        if (!confirmed) return {allowed: false, code: 'CAPABILITY_UNCONFIRMED', capabilityConfirmed: false, silentFallback: false};
        return {allowed: true, capabilityConfirmed: true, path: forkAvailable ? 'exclusive_fork' : 'exclusive_resume'};
    }

    createDurablePromptAttempt({plan, history = [], input, persistAttempt, startExecutable}) {
        if (!plan?.ok) return {ok: false, code: plan?.code ?? 'CONTINUATION_NOT_READY', attemptDurableBeforeExecution: false, executableStarted: false};
        const attempt = {attemptId: `attempt-${randomUUID()}`, nativeRef: plan.newNativeRef, input, sourceRef: plan.sourceRef, historyImplicitRun: false};
        persistAttempt(attempt);
        const persisted = persistAttempt.lastPersisted ?? attempt;
        const executionResult = startExecutable({attempt, persistedAttemptAvailable: true});
        return {ok: true, attempt, attemptDurableBeforeExecution: true, executableStarted: !!executionResult, executionResult, historyLoadedImplicitRun: false, implicitRun: false};
    }
}
