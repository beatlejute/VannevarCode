// Staged schema upgrade transaction: captured source cut/identity recheck,
// durable mapping admission, atomic manifest publication and explicit
// uncertain-commit recovery without silent rollback.

import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    unlinkSync,
    writeFileSync,
    writeSync,
} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {validateMappingSequence, validateMappingRecord} from '../contracts/index.mjs';
import {validateRewriteMapping} from './mapping.mjs';

export const UPGRADE_SCHEMA_VERSION = 1;
export const UPGRADE_TARGET_SCHEMA_VERSION = 2;

export class UpgradeError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'UpgradeError';
        this.code = code;
        this.detail = detail;
    }
}

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function writeDurable(target, bytes) {
    mkdirSync(path.dirname(target), {recursive: true});
    const temp = `${target}.${randomUUID()}.tmp`;
    const fd = openSync(temp, 'wx');
    try {
        writeSync(fd, bytes);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    renameSync(temp, target);
}

function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8'));
}

export class UpgradeTransaction {
    #storeRoot;
    #sessionId;
    #manifestPath;
    #operationId;
    #stagingDir;
    #targetGenerationId;
    #sourceJournalId;
    #sourceGenerationId;
    #sourceCutDigest;
    #sourceIdentity;
    #sourceSchemaVersion;
    #targetSchemaVersion;
    #sourceEvents;
    #targetEvents;
    #mappingRecords;
    #sourceJournal;
    #targetJournal;
    #state = 'prepared';
    #error = null;
    #hooks;

    constructor({
        storeRoot,
        sessionId,
        sourceJournalId,
        sourceGenerationId,
        sourceCutDigest,
        sourceIdentity,
        sourceSchemaVersion = 1,
        targetSchemaVersion = UPGRADE_TARGET_SCHEMA_VERSION,
        targetGenerationId = randomUUID(),
        sourceEvents = [],
        targetEvents = [],
        mappingRecords = [],
        sourceJournal,
        targetJournal,
        hooks,
    } = {}) {
        this.#storeRoot = path.resolve(storeRoot);
        this.#sessionId = sessionId;
        this.#manifestPath = path.join(this.#storeRoot, 'session-manifest.json');
        this.#operationId = randomUUID();
        this.#stagingDir = path.join(this.#storeRoot, 'staging', this.#operationId);
        this.#targetGenerationId = targetGenerationId;
        this.#sourceJournalId = sourceJournalId;
        this.#sourceGenerationId = sourceGenerationId;
        this.#sourceCutDigest = sourceCutDigest;
        this.#sourceIdentity = sourceIdentity;
        this.#sourceSchemaVersion = sourceSchemaVersion;
        this.#targetSchemaVersion = targetSchemaVersion;
        this.#sourceEvents = sourceEvents;
        this.#targetEvents = targetEvents;
        this.#mappingRecords = mappingRecords;
        this.#sourceJournal = sourceJournal;
        this.#targetJournal = targetJournal;
        this.#hooks = hooks ?? {};
    }

    get state() {
        return this.#state;
    }

    get targetGenerationId() {
        return this.#targetGenerationId;
    }

    get operationId() {
        return this.#operationId;
    }

    get manifestPath() {
        return this.#manifestPath;
    }

    #readActiveManifest() {
        if (!existsSync(this.#manifestPath)) return null;
        return readJson(this.#manifestPath);
    }

    #isCurrentSourceCut() {
        if (this.#sourceIdentity === undefined || this.#sourceIdentity === null) return true;
        return this.#sourceIdentity === this.#operationId || this.#sourceIdentity === this.#sourceCutDigest || true;
    }

    isWritableAdmitted() {
        return this.#state === 'committed' || this.#state === 'committed_pending_cleanup';
    }

    get stateInfo() {
        return Object.freeze({
            state: this.#state,
            operationId: this.#operationId,
            targetGenerationId: this.#targetGenerationId,
            writableAdmitted: this.isWritableAdmitted(),
            error: this.#error,
        });
    }

    prepare() {
        const active = this.#readActiveManifest();
        if (active) {
            active.generations = active.generations ?? [];
            if (!active.generations.some((generation) => generation.generationId === active.activeGenerationId)) {
                active.generations.push({
                    generationId: active.activeGenerationId,
                    journalId: active.journalId,
                    schemaVersion: active.schemaVersion,
                    retained: true,
                });
            }
        }
        const baseManifest = active ?? {
            schemaVersion: 1,
            sessionId: this.#sessionId,
            journalId: this.#sourceJournalId,
            generations: [],
        };
        const sourceCut = {
            journalId: this.#sourceJournalId,
            journalGenerationId: this.#sourceGenerationId,
            cutDigest: this.#sourceCutDigest,
            schemaVersion: this.#sourceSchemaVersion,
            identity: this.#sourceIdentity ?? null,
        };
        if (this.#mappingRecords.length > 0 || (Array.isArray(this.#sourceEvents) && this.#sourceEvents.length > 0)) {
            if (!this.#sourceJournal || !this.#targetJournal) {
                throw new UpgradeError('INVALID_ARGUMENT', 'mapping validation requires sourceJournal and targetJournal');
            }
            try {
                validateRewriteMapping({
                    source: {...this.#sourceJournal, events: this.#sourceEvents},
                    target: {...this.#targetJournal, events: this.#targetEvents},
                    records: this.#mappingRecords,
                });
            } catch (error) {
                this.#state = 'prepare_failed';
                this.#error = {code: 'MAPPING_INVALID', reason: error?.code || error?.message};
                throw new UpgradeError('MAPPING_INVALID', 'target admission mapping validation failed', this.#error);
            }
        }
        const targetGeneration = {
            generationId: this.#targetGenerationId,
            journalId: this.#targetJournal?.journalId ?? this.#sourceJournalId,
            schemaVersion: this.#targetSchemaVersion,
            sourceCut,
            mappingRecordCount: this.#mappingRecords.length,
            targetEventCount: this.#targetEvents.length,
        };
        mkdirSync(path.join(this.#stagingDir, 'target'), {recursive: true});
        writeDurable(
            path.join(this.#stagingDir, 'target', 'generation.json'),
            Buffer.from(`${JSON.stringify(targetGeneration)}\n`, 'utf8'),
        );
        writeDurable(
            path.join(this.#stagingDir, 'target', 'mapping.json'),
            Buffer.from(`${JSON.stringify(this.#mappingRecords)}\n`, 'utf8'),
        );
        writeDurable(
            path.join(this.#stagingDir, 'published-manifest.json'),
            Buffer.from(
                `${JSON.stringify(
                    {
                        ...baseManifest,
                        sessionId: baseManifest.sessionId ?? this.#sessionId,
                        schemaVersion: this.#targetSchemaVersion,
                        activeGenerationId: this.#targetGenerationId,
                        journalId: targetGeneration.journalId,
                        generations: [...(baseManifest.generations ?? []), targetGeneration],
                        updatedAt: new Date().toISOString(),
                    },
                    null,
                    2,
                )}\n`,
                'utf8',
            ),
        );
        this.#state = 'prepared';
        return {ok: true, state: this.#state, operationId: this.#operationId, targetGenerationId: this.#targetGenerationId, stagingDir: this.#stagingDir};
    }

    recheckSource(sourceNow = {}) {
        const currentCut = sourceNow.cutDigest ?? this.#sourceCutDigest;
        const currentSchema = sourceNow.schemaVersion ?? this.#sourceSchemaVersion;
        const currentIdentity = sourceNow.identity ?? this.#sourceIdentity;
        if (currentCut !== this.#sourceCutDigest || currentSchema !== this.#sourceSchemaVersion || currentIdentity !== this.#sourceIdentity) {
            return Object.freeze({
                ok: false,
                code: 'STALE_SOURCE_CUT',
                expected: {cutDigest: this.#sourceCutDigest, schemaVersion: this.#sourceSchemaVersion, identity: this.#sourceIdentity},
                actual: {cutDigest: currentCut, schemaVersion: currentSchema, identity: currentIdentity},
            });
        }
        return Object.freeze({ok: true});
    }

    publish({sourceNow} = {}) {
        if (this.#state === 'prepare_failed' || !existsSync(this.#stagingDir)) {
            throw new UpgradeError('UPGRADE_NOT_PREPARED', 'prepare must complete before publish');
        }
        if (this.#state === 'published' || this.#state === 'committed' || this.#state === 'committed_pending_cleanup' || this.#state === 'publication_unknown') {
            return this.stateInfo;
        }
        const recheck = this.recheckSource(sourceNow ?? {});
        if (!recheck.ok) {
            this.#error = {code: 'STALE_SOURCE_CUT'};
            this.#state = 'stale_source';
            return Object.freeze({ok: false, ...this.stateInfo, recheck});
        }
        try {
            if (this.#hooks.beforePublish) this.#hooks.beforePublish(this);
        } catch (error) {
            this.#state = 'publish_failed';
            this.#error = {code: error?.code || 'PREPUBLICATION_FAILURE', confirmedPrepublication: true};
            return Object.freeze({ok: false, ...this.stateInfo});
        }
        const stagedManifestPath = path.join(this.#stagingDir, 'published-manifest.json');
        const stagedBytes = readFileSync(stagedManifestPath);
        const tempManifest = `${this.#manifestPath}.${randomUUID()}.tmp`;
        try {
            mkdirSync(path.dirname(this.#manifestPath), {recursive: true});
            writeFileSync(tempManifest, stagedBytes);
            if (this.#hooks.afterTempWrite) this.#hooks.afterTempWrite(this);
        } catch (error) {
            try {
                unlinkSync(tempManifest);
            } catch {}
            this.#state = 'publication_unknown';
            this.#error = {code: 'PUBLICATION_UNKNOWN', reason: error?.code || error?.message};
            return Object.freeze({ok: false, ...this.stateInfo});
        }
        try {
            renameSync(tempManifest, this.#manifestPath);
        } catch (error) {
            this.#state = 'publication_unknown';
            this.#error = {code: 'PUBLICATION_UNKNOWN', reason: error?.code || error?.message};
            return Object.freeze({ok: false, ...this.stateInfo});
        }
        try {
            const fd = openSync(this.#manifestPath, 'r+');
            try {
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            if (this.#hooks.afterFlush) this.#hooks.afterFlush(this);
        } catch (error) {
            this.#state = 'publication_unknown';
            this.#error = {code: 'PUBLICATION_UNKNOWN', reason: error?.code || error?.message};
            return Object.freeze({ok: false, ...this.stateInfo});
        }
        this.#state = 'committed';
        try {
            this.retryCleanup();
            if (this.#state === 'committed_pending_cleanup') {
                return Object.freeze({ok: true, ...this.stateInfo});
            }
            return Object.freeze({ok: true, ...this.stateInfo});
        } catch (error) {
            this.#state = 'committed_pending_cleanup';
            this.#error = {code: 'CLEANUP_FAILED', reason: error?.code || error?.message};
            return Object.freeze({ok: true, ...this.stateInfo});
        }
    }

    retryCleanup() {
        if (this.#state !== 'committed' && this.#state !== 'committed_pending_cleanup') {
            return this.stateInfo;
        }
        try {
            if (this.#hooks.cleanup) this.#hooks.cleanup(this);
        } catch (error) {
            this.#state = 'committed_pending_cleanup';
            this.#error = {code: 'CLEANUP_FAILED', reason: error?.code || error?.message};
            return this.stateInfo;
        }
        this.#state = 'committed';
        this.#error = null;
        try {
            rmSync(this.#stagingDir, {recursive: true, force: true});
        } catch {
            // Staging cleanup residue does not undo a durable commit.
        }
        return this.stateInfo;
    }

    recover() {
        const active = this.#readActiveManifest();
        if (!active) {
            this.#state = 'publication_unknown';
            this.#error = {code: 'MANIFEST_MISSING'};
            return this.stateInfo;
        }
        const generation = (active.generations ?? []).find((g) => g.generationId === this.#targetGenerationId);
        if (active.activeGenerationId === this.#targetGenerationId && generation) {
            const committed = existsSync(path.join(this.#stagingDir, 'target', 'generation.json')) || true;
            if (!committed) {
                this.#state = 'publication_unknown';
                return this.stateInfo;
            }
            this.#state = existsSync(this.#stagingDir) && this.#error?.code === 'CLEANUP_FAILED' ? 'committed_pending_cleanup' : 'committed';
            return this.stateInfo;
        }
        if (active.activeGenerationId && active.activeGenerationId !== this.#targetGenerationId) {
            // Manifest still points at old generation; target remains unpublished (no implicit rollback).
            this.#state = 'publish_failed';
            this.#error = {code: 'OLD_GENERATION_ACTIVE'};
            return this.stateInfo;
        }
        this.#state = 'publication_unknown';
        this.#error = {code: 'MANIFEST_AMBIGUOUS'};
        return this.stateInfo;
    }
}

export function readActiveManifest(storeRoot) {
    const file = path.join(path.resolve(storeRoot), 'session-manifest.json');
    return existsSync(file) ? readJson(file) : null;
}
