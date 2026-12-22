// Shared isolation, evidence projection and read-only verification helpers for
// unified probes/tests. Reports are produced inside the isolated temp root and
// their safe projection is published to the workflow evidence directory.

import {createHash} from 'node:crypto';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const EVIDENCE_DIR = path.join(REPO_ROOT, '.workflow', 'evidence', 'vannevar-plan');
export const EVIDENCE_SCHEMA = 'vannevar-plan-evidence/v1';

export function sha256File(absPath) {
    return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

export function sourceOf(relativePaths) {
    const list = Array.isArray(relativePaths) ? relativePaths : [relativePaths];
    const refs = list.map((rel) => {
        const normalized = rel.replace(/\\/g, '/');
        return {ref: normalized, sha256: sha256File(path.join(REPO_ROOT, normalized))};
    });
    const digest = createHash('sha256')
        .update(refs.map((r) => `${r.ref}:${r.sha256}`).join('\n'))
        .digest('hex');
    return {refs, digest};
}

export function sourceFileFromModule(metaUrl) {
    const abs = fileURLToPath(metaUrl);
    return path.relative(REPO_ROOT, abs).replace(/\\/g, '/');
}

export function createIsolatedRoot(prefix) {
    const root = mkdtempSync(path.join(os.tmpdir(), `vannevar-unified-${prefix}-`));
    return {
        root,
        cleanup() {
            rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
            return !existsSync(root);
        },
    };
}

export function buildReport({task, cases, conclusion, isolation, identity = {}}) {
    return {
        schema: EVIDENCE_SCHEMA,
        task,
        identity: {
            product: 'vannevar-code',
            node: process.version,
            platform: `${process.platform}-${process.arch}`,
            ...identity,
        },
        cases,
        conclusion,
        isolation,
    };
}

export function publishEvidence(task, report) {
    const file = path.join(EVIDENCE_DIR, `${taskToFile(task)}.json`);
    mkdirSync(EVIDENCE_DIR, {recursive: true});
    writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    return file;
}

export function taskToFile(task) {
    const mapping = {
        win_locks: 'win-locks',
        win_locks_AUTO: 'win-locks-auto',
        win_binding: 'win-binding',
        win_binding_AUTO: 'win-binding-auto',
        core_schemas: 'core-schemas',
        core_schemas_AUTO: 'core-schemas-auto',
        core_registry: 'core-registry',
        core_registry_AUTO: 'core-registry-auto',
        core_framing: 'core-framing',
        core_framing_AUTO: 'core-framing-auto',
        core_minimal_store: 'core-minimal-store',
        core_minimal_store_AUTO: 'core-minimal-store-auto',
    };
    if (mapping[task]) return mapping[task];
    return task.toLowerCase().replace(/_/g, '-');
}

export async function recordCase(cases, spec) {
    const base = {
        id: spec.id,
        executed: true,
        expected: spec.expected,
        observed: null,
        verdict: 'UNKNOWN',
        method: spec.method,
        source: spec.source,
    };
    try {
        const observed = await spec.run();
        base.observed = observed;
        base.verdict = typeof spec.verdict === 'function' ? spec.verdict(observed) : spec.verdict ?? 'PASS';
        cases.push(base);
        return observed;
    } catch (error) {
        base.observed = {
            error: error?.code ? `${error.code}: ${error.message}` : String(error?.message || error),
        };
        base.verdict = 'FAIL';
        cases.push(base);
        throw error;
    }
}

export async function runAcceptance({task, caseSpecs, isolationFactory, identity}) {
    const isolation = isolationFactory ? await isolationFactory() : null;
    const cases = [];
    let noThrows = true;
    for (const spec of caseSpecs) {
        try {
            await recordCase(cases, spec);
        } catch {
            noThrows = false;
        }
    }
    const allPassed = noThrows && cases.length === caseSpecs.length && cases.every((c) => c.verdict === 'PASS');
    const conclusion = allPassed ? 'PASS' : 'FAIL';
    let cleanup = true;
    let cleanupError = null;
    let after = {};
    if (isolation) {
        try {
            cleanup = isolation.cleanup();
        } catch (error) {
            cleanup = false;
            cleanupError = error?.code || error?.message || 'cleanup_failed';
        }
        try {
            after = isolation.after ? isolation.after() : {};
        } catch (error) {
            after = {afterError: error?.code || error?.message || 'after_failed'};
        }
    }
    const report = buildReport({
        task,
        cases,
        conclusion,
        isolation: {
            root: isolation ? isolation.root : null,
            cleanup,
            cleanupError,
            before: isolation ? isolation.before : {},
            after,
        },
        identity,
    });
    const file = publishEvidence(task, report);
    console.log(JSON.stringify({task, conclusion, cases: cases.map((c) => ({id: c.id, verdict: c.verdict}))}));
    if (!allPassed || !cleanup) process.exitCode = 1;
    return {report, file};
}

export function verifyEvidence({task, ids, sources = [], requirePass = true} = {}) {
    const file = path.join(EVIDENCE_DIR, `${taskToFile(task)}.json`);
    if (!existsSync(file)) {
        throw new Error(`missing evidence file ${path.relative(REPO_ROOT, file)}`);
    }
    const report = JSON.parse(readFileSync(file, 'utf8'));
    if (report.schema !== EVIDENCE_SCHEMA) throw new Error(`unexpected schema ${report.schema}`);
    if (report.task !== task) throw new Error(`unexpected task ${report.task}`);
    const actualIds = report.cases.map((c) => c.id);
    if (JSON.stringify(actualIds) !== JSON.stringify(ids)) {
        throw new Error(`case ids mismatch: ${JSON.stringify(actualIds)}`);
    }
    for (const c of report.cases) {
        if (c.executed !== true) throw new Error(`${c.id} was not executed`);
        for (const field of ['expected', 'observed', 'method', 'source']) {
            if (!Object.hasOwn(c, field) || c[field] === undefined || c[field] === null) {
                throw new Error(`${c.id} lacks ${field}`);
            }
        }
        if (!['PASS', 'FAIL', 'UNKNOWN'].includes(c.verdict)) throw new Error(`${c.id} has invalid verdict`);
        if (requirePass && c.verdict !== 'PASS') throw new Error(`${c.id} verdict is ${c.verdict}`);
        // Verify every source ref recorded for the case still matches current bytes.
        const refs = c.source?.refs ?? (c.source?.ref ? [{ref: c.source.ref, sha256: c.source.sha256}] : []);
        for (const ref of refs) {
            if (!ref.ref || !ref.sha256) throw new Error(`${c.id} has malformed source ref`);
            const abs = path.join(REPO_ROOT, ref.ref);
            if (!existsSync(abs)) throw new Error(`${c.id} source missing: ${ref.ref}`);
            const current = sha256File(abs);
            if (current !== ref.sha256) {
                throw new Error(`${c.id} source digest changed: ${ref.ref}`);
            }
        }
    }
    if (report.conclusion !== 'PASS' && requirePass) throw new Error(`conclusion is ${report.conclusion}`);
    const recordedSources = report.identity?.sources;
    if (recordedSources) {
        for (const [rel, sha] of Object.entries(recordedSources)) {
            const abs = path.join(REPO_ROOT, rel);
            if (!existsSync(abs)) throw new Error(`identity source missing: ${rel}`);
            if (sha256File(abs) !== sha) throw new Error(`identity source digest changed: ${rel}`);
        }
    }
    const requiredSources = Array.isArray(sources) ? sources : [sources];
    if (requiredSources.length) {
        for (const rel of requiredSources) {
            const normalized = rel.replace(/\\/g, '/');
            const listedInCase = report.cases.some((c) =>
                (c.source?.refs ?? []).some((r) => r.ref === normalized),
            );
            const listedInIdentity = Boolean(report.identity?.sources && Object.hasOwn(report.identity.sources, normalized));
            if (!listedInCase && !listedInIdentity) {
                throw new Error(`evidence does not reference source ${normalized}`);
            }
        }
    }
    return report;
}

export function identitySources(relativePaths) {
    const sources = {};
    for (const rel of relativePaths) {
        const normalized = rel.replace(/\\/g, '/');
        sources[normalized] = sha256File(path.join(REPO_ROOT, normalized));
    }
    return {sources};
}
