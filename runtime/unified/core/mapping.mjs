// EventRef mapping: control-record log, source-derived required-ref coverage,
// target/type/binding validation, reverse identity checks and a bounded paged
// disk index that is rebuilt from authoritative control records on loss.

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
    writeSync,
} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {
    validateEventRef,
    validateMappingRecord,
    validateMappingSequence,
} from '../contracts/index.mjs';

export const MAPPING_INDEX_CACHE_LIMIT = 4096;
export const MAPPING_INDEX_PAGE_SIZE = 64;
const INTERNAL_SOURCE_TYPES = new Set(['journal_chunk_started', 'owner_acquired', 'ref_mapping_started', 'ref_mapping_batch', 'ref_mapping_committed']);

export class MappingError extends Error {
    constructor(code, message, detail = {}) {
        super(`${code}: ${message}`);
        this.name = 'MappingError';
        this.code = code;
        this.detail = detail;
    }
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function refKey(ref) {
    return `${ref.journalId}|${ref.journalGenerationId}|${ref.seq}`;
}

function sameRef(a, b) {
    return a.journalId === b.journalId && a.journalGenerationId === b.journalGenerationId && a.seq === b.seq;
}

function coordsOf(container) {
    return {journalId: container.journalId, journalGenerationId: container.journalGenerationId};
}

function collectRefsDeep(value, pathParts, out) {
    if (Array.isArray(value)) {
        value.forEach((item, index) => collectRefsDeep(item, [...pathParts, index], out));
        return;
    }
    if (!isObject(value)) return;
    if (
        typeof value.journalId === 'string' &&
        typeof value.journalGenerationId === 'string' &&
        Number.isSafeInteger(value.seq)
    ) {
        out.push({ref: {journalId: value.journalId, journalGenerationId: value.journalGenerationId, seq: value.seq}, path: pathParts.join('/')});
        return;
    }
    for (const [key, child] of Object.entries(value)) collectRefsDeep(child, [...pathParts, key], out);
}

export class MappingControlLog {
    #records = [];
    #started = new Map();
    #committed = new Map();
    #batches = new Map();

    constructor(records = []) {
        for (const record of records) this.append(record);
    }

    get records() {
        return [...this.#records];
    }

    append(record) {
        validateMappingRecord(record);
        if (record.type === 'ref_mapping_started') {
            const existing = this.#started.get(record.migrationId);
            if (existing) {
                if (JSON.stringify(existing) === JSON.stringify(record)) return {ok: true, idempotent: true, appended: false};
                throw new MappingError('MAPPING_ID_CONFLICT', 'migrationId already has a different start record', {migrationId: record.migrationId});
            }
            this.#started.set(record.migrationId, record);
            this.#records.push(record);
            return {ok: true, idempotent: false, appended: true};
        }
        if (record.type === 'ref_mapping_batch') {
            const key = `${record.migrationId}|${record.batchIndex}`;
            const existing = this.#batches.get(key);
            if (existing) {
                if (JSON.stringify(existing) === JSON.stringify(record)) return {ok: true, idempotent: true, appended: false};
                throw new MappingError('MAPPING_BATCH_CONFLICT', 'batch index already exists with different content', {migrationId: record.migrationId, batchIndex: record.batchIndex});
            }
            this.#batches.set(key, record);
            this.#records.push(record);
            return {ok: true, idempotent: false, appended: true};
        }
        if (record.type === 'ref_mapping_committed') {
            const existing = this.#committed.get(record.migrationId);
            if (existing) {
                if (JSON.stringify(existing) === JSON.stringify(record)) return {ok: true, idempotent: true, appended: false};
                throw new MappingError('DUPLICATE_MAPPING_COMMIT', 'migration already committed with different record', {migrationId: record.migrationId});
            }
            this.#committed.set(record.migrationId, record);
            this.#records.push(record);
            return {ok: true, idempotent: false, appended: true};
        }
        throw new MappingError('UNKNOWN_MAPPING_TYPE', `unsupported mapping record type ${record.type}`);
    }

    validate({journalId, journalGenerationId} = {}) {
        const byMigration = new Map();
        for (const record of this.#records) {
            if (record.migrationId === undefined) continue;
            if (!byMigration.has(record.migrationId)) byMigration.set(record.migrationId, []);
            byMigration.get(record.migrationId).push(record);
        }
        const out = [];
        for (const [migrationId, records] of byMigration) {
            out.push({migrationId, ...validateMappingSequence(records, {journalId, journalGenerationId, migrationId})});
        }
        return out;
    }
}

export function collectRequiredSourceRefs(events, context = {}) {
    const required = new Map();
    for (const event of events) {
        if (INTERNAL_SOURCE_TYPES.has(event.type)) continue;
        if (isObject(context.source) && Number.isSafeInteger(event.seq)) {
            const ref = {journalId: context.source.journalId, journalGenerationId: context.source.journalGenerationId, seq: event.seq};
            required.set(refKey(ref), {ref, kind: 'event-identity', type: event.type, event});
        }
        const refs = [];
        collectRefsDeep(event.payload, ['payload'], refs);
        for (const found of refs) {
            validateEventRef(found.ref);
            required.set(refKey(found.ref), {ref: found.ref, kind: 'payload-ref', path: found.path, event});
        }
    }
    return required;
}

function contextMap(context, role) {
    const map = new Map();
    if (isObject(context)) {
        for (const event of context.events ?? []) {
            map.set(`${context.journalId}|${context.journalGenerationId}|${event.seq}`, event);
        }
    }
    return map;
}

function bindingsMatch(event, bindings, label) {
    if (bindings === undefined) return true;
    if (!isObject(bindings)) throw new MappingError('INVALID_MAPPING', `${label}.bindings must be an object`);
    for (const [key, expected] of Object.entries(bindings)) {
        const actual = event[key] !== undefined ? event[key] : event.payload?.[key];
        if (actual !== expected) return false;
    }
    return true;
}

export function validateRewriteMapping({source, target, records} = {}) {
    if (!isObject(source) || !isObject(target) || !Array.isArray(records)) {
        throw new MappingError('INVALID_ARGUMENT', 'validateRewriteMapping requires source, target and records');
    }
    const {start, batches, commit} = validateMappingSequence(records, {
        journalId: target.journalId,
        journalGenerationId: target.journalGenerationId,
    });
    if (!sameRef({...start.source, seq: 1}, {...contextCoords(source), seq: 1})) {
        throw new MappingError('MAPPING_SOURCE_MISMATCH', 'mapping start source does not match source journal generation');
    }
    if (!sameRef({...start.target, seq: 1}, {...contextCoords(target), seq: 1})) {
        throw new MappingError('MAPPING_TARGET_MISMATCH', 'mapping start target does not match target journal generation');
    }
    const sourceEvents = contextMap(source);
    const targetEvents = contextMap(target);
    const required = collectRequiredSourceRefs(source.events ?? [], {source});
    const mappedOld = new Map();
    const mappedTargets = new Map();
    const entries = batches.flatMap((batch) => batch.entries);
    for (const entry of entries) {
        if (entry.kind === 'preserve-range') {
            const old = entry.old;
            if (old.journalId !== source.journalId || old.journalGenerationId !== source.journalGenerationId) {
                throw new MappingError('CROSS_GENERATION_REF', 'preserve-range references another source generation');
            }
            for (let seq = old.seqStart; seq <= old.seqEnd; seq++) {
                const oldRef = {journalId: old.journalId, journalGenerationId: old.journalGenerationId, seq};
                const newRef = {journalId: target.journalId, journalGenerationId: target.journalGenerationId, seq};
                applyPair(oldRef, newRef, {expectedType: entry.rule.expectedType});
            }
            continue;
        }
        applyPair(entry.oldRef, entry.newRef, entry);
    }

    function applyPair(oldRef, newRef, entry) {
        validateEventRef(oldRef);
        validateEventRef(newRef);
        if (oldRef.journalId !== source.journalId || oldRef.journalGenerationId !== source.journalGenerationId) {
            throw new MappingError('CROSS_GENERATION_REF', 'mapping source ref is not from this source generation');
        }
        if (newRef.journalId !== target.journalId || newRef.journalGenerationId !== target.journalGenerationId) {
            throw new MappingError('CROSS_GENERATION_REF', 'mapping target ref is not from this target generation');
        }
        const sourceKey = refKey(oldRef);
        const targetKey = refKey(newRef);
        const sourceEvent = sourceEvents.get(sourceKey);
        if (!sourceEvent) {
            throw new MappingError('EXTRA_MAPPING_TARGET', 'mapping source ref does not exist in source journal', {oldRef});
        }
        const targetEvent = targetEvents.get(targetKey);
        if (!targetEvent) {
            throw new MappingError('EXTRA_MAPPING_TARGET', 'mapping target ref does not exist in target journal', {newRef});
        }
        if (entry.expectedType !== undefined && targetEvent.type !== entry.expectedType) {
            throw new MappingError('MAPPING_TYPE_MISMATCH', 'mapping target type differs from expected type', {
                newRef,
                expectedType: entry.expectedType,
                actualType: targetEvent.type,
            });
        }
        if (!bindingsMatch(targetEvent, entry.bindings, 'mapping entry')) {
            throw new MappingError('MAPPING_BINDING_MISMATCH', 'mapping target bindings do not match', {newRef});
        }
        if (mappedOld.has(sourceKey)) {
            throw new MappingError('DUPLICATE_MAPPING_OLD_KEY', 'source ref mapped more than once', {oldRef});
        }
        if (mappedTargets.has(targetKey)) {
            throw new MappingError('TARGET_IDENTITY_COLLISION', 'two source refs map to one target event', {newRef});
        }
        mappedOld.set(sourceKey, {oldRef, newRef, sourceEvent, targetEvent});
        mappedTargets.set(targetKey, {oldRef, newRef, sourceEvent, targetEvent});
    }

    for (const [key, item] of required) {
        if (!mappedOld.has(key)) {
            throw new MappingError('MISSING_REQUIRED_MAPPING', 'required source ref has no mapping entry', {
                requiredRef: item.ref,
                kind: item.kind,
                type: item.type,
            });
        }
        const mapping = mappedOld.get(key);
        if (item.kind === 'event-identity' && mapping.sourceEvent.type !== mapping.targetEvent.type) {
            throw new MappingError('MAPPING_TYPE_MISMATCH', 'source event identity mapped to a different target type', {
                oldRef: item.ref,
                sourceType: mapping.sourceEvent.type,
                targetType: mapping.targetEvent.type,
            });
        }
    }
    // Reverse closure: every semantic target event must be explained by exactly one source mapping.
    for (const [key, event] of targetEvents) {
        if (INTERNAL_SOURCE_TYPES.has(event.type)) continue;
        if (!mappedTargets.has(key)) {
            throw new MappingError('EXTRA_MAPPING_TARGET', 'target semantic event has no source mapping', {
                targetSeq: event.seq,
                type: event.type,
            });
        }
    }
    return Object.freeze({
        migrationId: start.migrationId,
        source: contextCoords(source),
        target: contextCoords(target),
        requiredRefs: required.size,
        mappedRefs: mappedOld.size,
        targetEvents: mappedTargets.size,
        entriesCount: entries.length,
        commit,
        mappedOld,
        mappedTargets,
    });
}

function contextCoords(context) {
    return {journalId: context.journalId, journalGenerationId: context.journalGenerationId};
}

export class PagedMappingIndex {
    #indexDir;
    #pageSize;
    #cacheLimit;
    #cache = new Map();
    #directory = [];
    #rebuilds = 0;
    #lookups = 0;

    constructor({indexDir, pageSize = MAPPING_INDEX_PAGE_SIZE, cacheLimit = MAPPING_INDEX_CACHE_LIMIT} = {}) {
        if (typeof indexDir !== 'string' || !indexDir) throw new MappingError('INVALID_ARGUMENT', 'indexDir is required');
        this.#indexDir = indexDir;
        this.#pageSize = pageSize;
        this.#cacheLimit = Math.min(cacheLimit, MAPPING_INDEX_CACHE_LIMIT);
    }

    get stats() {
        return Object.freeze({
            pages: this.#directory.length,
            cacheEntries: this.#cache.size,
            cacheLimit: this.#cacheLimit,
            rebuilds: this.#rebuilds,
            lookups: this.#lookups,
            pageSize: this.#pageSize,
        });
    }

    rebuild(entries) {
        const sorted = entries
            .map((entry) => {
                const oldRef = entry.oldRef ?? entry.old;
                const newRef = entry.newRef ?? entry.new;
                return {key: refKey(oldRef), oldRef, newRef, expectedType: entry.expectedType ?? null};
            })
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        mkdirSync(this.#indexDir, {recursive: true});
        for (const name of readdirSync(this.#indexDir)) {
            if (name.startsWith('page-')) rmSync(path.join(this.#indexDir, name), {force: true});
        }
        this.#directory = [];
        const pageCount = Math.max(1, Math.ceil(sorted.length / this.#pageSize));
        for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
            const slice = sorted.slice(pageIndex * this.#pageSize, (pageIndex + 1) * this.#pageSize);
            if (slice.length === 0 && sorted.length > 0) break;
            const temp = path.join(this.#indexDir, `.page-${pageIndex}.${randomUUID()}.tmp`);
            const target = path.join(this.#indexDir, `page-${String(pageIndex).padStart(6, '0')}.json`);
            const bytes = Buffer.from(JSON.stringify(slice), 'utf8');
            const fd = openSync(temp, 'wx');
            try {
                writeSync(fd, bytes);
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(temp, target);
            if (slice.length > 0) {
                this.#directory.push({pageIndex, firstKey: slice[0].key, lastKey: slice[slice.length - 1].key});
            }
        }
        this.#cache.clear();
        this.#rebuilds += 1;
        this.#writeDirectory();
        return this.stats;
    }

    #writeDirectory() {
        const file = path.join(this.#indexDir, 'directory.json');
        const temp = `${file}.${randomUUID()}.tmp`;
        const bytes = Buffer.from(JSON.stringify({pageSize: this.#pageSize, directory: this.#directory}), 'utf8');
        const fd = openSync(temp, 'wx');
        try {
            writeSync(fd, bytes);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(temp, file);
    }

    #ensureLoaded() {
        if (this.#directory.length > 0) return;
        const file = path.join(this.#indexDir, 'directory.json');
        if (!existsSync(file)) return false;
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8'));
            if (Array.isArray(parsed.directory)) this.#directory = parsed.directory;
            return this.#directory.length > 0;
        } catch {
            return false;
        }
    }

    #findPage(key) {
        let lo = 0;
        let hi = this.#directory.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const entry = this.#directory[mid];
            if (key < entry.firstKey) hi = mid - 1;
            else if (key > entry.lastKey) lo = mid + 1;
            else return entry.pageIndex;
        }
        return -1;
    }

    #loadPage(pageIndex) {
        const cacheKey = `page-${pageIndex}`;
        if (this.#cache.has(cacheKey)) {
            const page = this.#cache.get(cacheKey);
            this.#cache.delete(cacheKey);
            this.#cache.set(cacheKey, page);
            return page;
        }
        const file = path.join(this.#indexDir, `page-${String(pageIndex).padStart(6, '0')}.json`);
        const page = JSON.parse(readFileSync(file, 'utf8'));
        while (this.#cache.size >= this.#cacheLimit) {
            const oldest = this.#cache.keys().next().value;
            this.#cache.delete(oldest);
        }
        this.#cache.set(cacheKey, page);
        return page;
    }

    lookup(oldRef, {authoritativeEntries} = {}) {
        this.#lookups += 1;
        if (!this.#ensureLoaded() || this.#directory.length === 0) {
            if (Array.isArray(authoritativeEntries)) {
                this.rebuild(authoritativeEntries);
            } else {
                return Object.freeze({ok: false, code: 'INDEX_MISSING', reason: 'derived mapping index is missing'});
            }
        }
        const key = refKey(oldRef);
        const pageIndex = this.#findPage(key);
        if (pageIndex < 0) return Object.freeze({ok: false, code: 'UNMIGRATED', reason: 'no mapping for source ref'});
        let page;
        try {
            page = this.#loadPage(pageIndex);
        } catch {
            if (Array.isArray(authoritativeEntries)) {
                this.rebuild(authoritativeEntries);
                return this.lookup(oldRef, {authoritativeEntries});
            }
            return Object.freeze({ok: false, code: 'INDEX_CORRUPT', reason: 'derived mapping page unreadable'});
        }
        const found = page.find((item) => item.key === key);
        if (!found) return Object.freeze({ok: false, code: 'UNMIGRATED', reason: 'no mapping for source ref'});
        return Object.freeze({ok: true, oldRef: found.oldRef, newRef: found.newRef, expectedType: found.expectedType});
    }
}

export class MappingResolver {
    #verified;
    #index;
    #authoritativeEntries;

    constructor({source, target, records, indexDir, pageSize, cacheLimit}) {
        this.#verified = validateRewriteMapping({source, target, records});
        this.#authoritativeEntries = [...this.#verified.mappedOld.values()].map((item) => ({
            oldRef: item.oldRef,
            newRef: item.newRef,
            expectedType: item.targetEvent.type,
        }));
        this.#index = new PagedMappingIndex({indexDir, ...(pageSize ? {pageSize} : {}), ...(cacheLimit ? {cacheLimit} : {})});
        this.#index.rebuild(this.#authoritativeEntries);
    }

    get verified() {
        return this.#verified;
    }

    get indexStats() {
        return this.#index.stats;
    }

    rebuildIndex() {
        return this.#index.rebuild(this.#authoritativeEntries);
    }

    resolve(oldRef, {expectedType, expectedRuntimeId, expectedBindings} = {}) {
        if (oldRef.journalId !== this.#verified.source.journalId || oldRef.journalGenerationId !== this.#verified.source.journalGenerationId) {
            return Object.freeze({ok: false, code: 'CROSS_GENERATION_REF', reason: 'ref is not from the verified source generation'});
        }
        const hit = this.#index.lookup(oldRef, {authoritativeEntries: this.#authoritativeEntries});
        if (!hit.ok) return hit;
        const mapped = this.#verified.mappedOld.get(refKey(oldRef));
        if (!mapped) return Object.freeze({ok: false, code: 'UNMIGRATED'});
        if (expectedType !== undefined && mapped.targetEvent.type !== expectedType) {
            return Object.freeze({ok: false, code: 'MAPPING_TYPE_MISMATCH'});
        }
        if (expectedRuntimeId !== undefined) {
            const actualRuntime = mapped.targetEvent.runtimeId ?? mapped.targetEvent.payload?.runtimeId;
            if (actualRuntime !== expectedRuntimeId) return Object.freeze({ok: false, code: 'MAPPING_BINDING_MISMATCH'});
        }
        if (!bindingsMatch(mapped.targetEvent, expectedBindings, 'resolve')) {
            return Object.freeze({ok: false, code: 'MAPPING_BINDING_MISMATCH'});
        }
        return Object.freeze({
            ok: true,
            oldRef,
            ref: mapped.newRef,
            targetSeq: mapped.newRef.seq,
            type: mapped.targetEvent.type,
        });
    }
}
