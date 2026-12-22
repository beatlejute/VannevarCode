import {windowsTest} from './helpers/windows-test.mjs';
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {HELPER_CAPACITY, SLOT_NAMES, openProviderControl} from '../../runtime/unified/services/provider-control.mjs';
import {
    buildReport,
    createIsolatedRoot,
    identitySources,
    publishEvidence,
    recordCase,
    sourceOf,
} from './helpers/evidence.mjs';

const TASK = 'win_provider_root_AUTO';
const PC = 'runtime/unified/services/provider-control.mjs';
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/win-provider-root.test.mjs';
const SOURCE_PATHS = [PC, LOCKS, SELF];
const source = () => sourceOf([PC, LOCKS, SELF]);
const isolation = createIsolatedRoot('win-provider-root-auto');
const cases = [];
let seq = 0;

function freshBase(tag) {
    const dir = path.join(isolation.root, `${tag}-${++seq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}

function baseOpts(dir, overrides = {}) {
    return {
        globalStorageDir: dir,
        hostAuthority: 'host-auto',
        installBinding: 'install-auto',
        canonicalGuard: {status: 'fresh'},
        ...overrides,
    };
}

function crash(phase, opts) {
    try {
        openProviderControl({
            ...opts,
            hooks: {
                [phase]() {
                    const error = new Error(`crash ${phase}`);
                    error.code = 'SIMULATED_CRASH';
                    throw error;
                },
            },
        });
    } catch (error) {
        assert.equal(error.code, 'SIMULATED_CRASH');
        return;
    }
    throw new Error(`phase ${phase} did not throw`);
}

function slotCount(rootDir) {
    const slots = path.join(rootDir, 'slots');
    return existsSync(slots) ? readdirSync(slots).filter((n) => n.endsWith('.lease')).length : 0;
}

windowsTest('win_provider_root_AUTO-01 unpublished initializer uses CREATE_NEW and published slots use OPEN_EXISTING', async () => {
    await recordCase(cases, {
        id: 'win_provider_root_AUTO-01',
        expected: 'pre-existing unpublished staging without manifest is refused; missing published slot is never recreated',
        method: 'filesystem conflict probe, published slot deletion probe and source flag observation',
        source: source(),
        run() {
            const conflictBase = freshBase('conflict');
            const conflictOpts = baseOpts(conflictBase);
            crash('afterInitializingLocator', conflictOpts);
            const locator = JSON.parse(readFileSync(path.join(conflictBase, 'provider-control-root.json'), 'utf8'));
            const stagingDir = path.join(conflictBase, locator.plannedStagingRelativePath);
            mkdirSync(path.join(stagingDir, 'slots'), {recursive: true});
            writeFileSync(path.join(stagingDir, 'slots', SLOT_NAMES[0]), 'foreign');
            const refused = openProviderControl(conflictOpts);
            assert.equal(refused.ok, false);
            assert.equal(refused.error.reason, 'STAGING_INCOMPLETE');
            const base = freshBase('create');
            const opened = openProviderControl(baseOpts(base));
            assert.equal(opened.ok, true);
            const rootDir = path.join(base, 'provider-control', 'v1');
            unlinkSync(path.join(rootDir, 'slots', SLOT_NAMES[0]));
            const missing = openProviderControl(baseOpts(base));
            assert.equal(missing.ok, false);
            assert.equal(existsSync(path.join(rootDir, 'slots', SLOT_NAMES[0])), false);
            const text = readFileSync(new URL(`../../${PC}`, import.meta.url), 'utf8');
            assert.ok(text.includes("openSync(slotPath, 'wx')"));
            return {stagingRefused: refused.error.reason, missingSlotRecreated: false, slotsRemaining: slotCount(rootDir)};
        },
    });
});

windowsTest('win_provider_root_AUTO-02 crash between initializing/root/ready publications keeps rootId and cap8', async () => {
    await recordCase(cases, {
        id: 'win_provider_root_AUTO-02',
        expected: 'recovery preserves rootId and full 8-lease capacity with no slot recreation',
        method: 'simulated crash at all publication boundaries and reopen capacity probe',
        source: source(),
        run() {
            const results = [];
            for (const phase of ['afterInitializingLocator', 'afterLocatorPrepared', 'afterRootPublished', 'afterReadyLocator']) {
                const base = freshBase(`crash-${phase}`);
                const opts = baseOpts(base);
                crash(phase, opts);
                const locator = JSON.parse(readFileSync(path.join(base, 'provider-control-root.json'), 'utf8'));
                const recovered = openProviderControl(opts);
                assert.equal(recovered.ok, true, `${phase}: ${JSON.stringify(recovered.error)}`);
                assert.equal(recovered.control.rootId, locator.rootId);
                const leases = [];
                for (let i = 0; i < HELPER_CAPACITY; i++) {
                    const acquired = recovered.control.acquireLeaseSlot();
                    assert.equal(acquired.ok, true);
                    leases.push(acquired.lease);
                }
                const ninth = recovered.control.acquireLeaseSlot();
                assert.equal(ninth.error.code, 'GUARDIAN_LIMIT');
                for (const lease of leases) lease.release();
                results.push({phase, rootIdStable: true, capacity: leases.length});
            }
            const base = freshBase('matrix');
            const opts = baseOpts(base);
            assert.equal(openProviderControl(opts).ok, true);
            rmSync(path.join(base, 'provider-control', 'v1'), {recursive: true, force: true});
            const noRoot = openProviderControl(opts);
            assert.equal(noRoot.ok, false);
            assert.equal(noRoot.error.code, 'GUARDIAN_CAPACITY_UNAVAILABLE');
            return {phases: results, readyLocatorRootMissing: noRoot.error.code};
        },
    });
});

windowsTest('win_provider_root_AUTO-03 missing/replaced/corrupt/unknown inputs give unavailable without new capacity', async () => {
    await recordCase(cases, {
        id: 'win_provider_root_AUTO-03',
        expected: 'all guard/root/locator/lease faults return unavailable and create no replacement capacity',
        method: 'guard status matrix and real fault injection on published files',
        source: source(),
        run() {
            const guardCodes = {};
            for (const status of ['binding_present', 'unknown', 'corrupt', 'unreadable']) {
                const base = freshBase(`g-${status}`);
                const result = openProviderControl(baseOpts(base, {canonicalGuard: {status}}));
                assert.equal(result.ok, false);
                assert.equal(result.error.code, 'GUARDIAN_CAPACITY_UNAVAILABLE');
                assert.deepEqual(readdirSync(base), []);
                guardCodes[status] = result.error.reason;
            }
            const base = freshBase('replace');
            const opts = baseOpts(base);
            assert.equal(openProviderControl(opts).ok, true);
            const rootDir = path.join(base, 'provider-control', 'v1');
            rmSync(path.join(rootDir, 'slots', SLOT_NAMES[2]));
            writeFileSync(path.join(rootDir, 'slots', SLOT_NAMES[2]), 'new-file');
            const replaced = openProviderControl(opts);
            assert.equal(replaced.ok, false);
            assert.equal(replaced.error.reason, 'SLOT_IDENTITY_MISMATCH');
            const locatorPath = path.join(base, 'provider-control-root.json');
            writeFileSync(locatorPath, 'not-json');
            const corrupt = openProviderControl(opts);
            assert.equal(corrupt.ok, false);
            assert.ok(['LOCATOR_CORRUPT', 'GUARDIAN_CAPACITY_UNAVAILABLE'].includes(corrupt.error.code));
            const missingBase = freshBase('missing');
            const missingOpts = baseOpts(missingBase);
            assert.equal(openProviderControl(missingOpts).ok, true);
            unlinkSync(path.join(missingBase, 'provider-control-root.json'));
            const noLocator = openProviderControl(missingOpts);
            assert.equal(noLocator.ok, false);
            assert.equal(noLocator.error.reason, 'ROOT_WITHOUT_LOCATOR');
            assert.equal(slotCount(path.join(missingBase, 'provider-control', 'v1')), 8);
            return {guardCodes, replacedSlot: replaced.error.reason, corruptCode: corrupt.error.code, rootWithoutLocator: noLocator.error.reason};
        },
    });
});

windowsTest('win_provider_root_AUTO-04 self-contained claim survives owner GC and recovery registration', async () => {
    await recordCase(cases, {
        id: 'win_provider_root_AUTO-04',
        expected: 'claim carries original owner identity independently of owner row; old owner GC does not break recovery',
        method: 'write owner/claim, gc owner, read claim, register recovery owner',
        source: source(),
        run() {
            const base = freshBase('claim');
            const opened = openProviderControl(baseOpts(base));
            assert.equal(opened.ok, true);
            const c = opened.control;
            c.writeOwner({
                schemaVersion: 1,
                ownerEhInstanceId: 'owner-1',
                hostAuthority: 'host-auto',
                installBinding: 'install-auto',
                providerControlRootId: c.rootId,
                processIdentity: {pid: 1001, creationTime: '01dd8e0000000001'},
            });
            const claim = {
                schemaVersion: 1,
                runtimeId: 'runtime-1',
                logicalSessionId: 'session-1',
                hostAuthority: 'host-auto',
                installBinding: 'install-auto',
                providerControlRootId: c.rootId,
                ownerEhInstanceId: 'owner-1',
                ownerProcessIdentity: {pid: 1001, creationTime: '01dd8e0000000001'},
                launchRef: {journalId: '11111111-1111-4111-8111-111111111111', journalGenerationId: '22222222-2222-4222-8222-222222222222', seq: 1},
                stage: 'reserved',
            };
            const written = c.writeClaim(claim);
            assert.equal(c.gcOwner('owner-1'), true);
            assert.equal(c.readOwner('owner-1'), null);
            assert.deepEqual(c.readClaim('runtime-1'), claim);
            c.writeOwner({
                schemaVersion: 1,
                ownerEhInstanceId: 'owner-2',
                hostAuthority: 'host-auto',
                installBinding: 'install-auto',
                providerControlRootId: c.rootId,
                processIdentity: {pid: 1002, creationTime: '01dd8e0000000002'},
            });
            assert.deepEqual(c.listOwners().map((o) => o.ownerEhInstanceId), ['owner-2']);
            return {claimBytes: written.bytes, ownerGc: true, claimStillReadable: true, owners: ['owner-2']};
        },
    });
});

windowsTest('win_provider_root_AUTO-05 ACL is not cryptographic isolation; bindings separate same-user roots', async () => {
    await recordCase(cases, {
        id: 'win_provider_root_AUTO-05',
        expected: 'describe/manifest state non-cryptographic ACL; different installBinding roots are independent',
        method: 'inspect describe/manifest and provision two same-user installations',
        source: source(),
        run() {
            const a = openProviderControl(baseOpts(freshBase('acl-a'), {installBinding: 'install-a'}));
            const b = openProviderControl(baseOpts(freshBase('acl-b'), {installBinding: 'install-b'}));
            assert.equal(a.ok, true);
            assert.equal(b.ok, true);
            assert.equal(a.control.describe().aclIsCryptographicIsolation, false);
            assert.match(a.control.describe().aclPolicy, /not cryptographic/i);
            assert.notEqual(a.control.rootId, b.control.rootId);
            const baseA = freshBase('cross');
            assert.equal(openProviderControl(baseOpts(baseA, {installBinding: 'binding-a'})).ok, true);
            const cross = openProviderControl(baseOpts(baseA, {installBinding: 'binding-b'}));
            assert.equal(cross.ok, false);
            assert.equal(cross.error.reason, 'BINDING_MISMATCH');
            return {aclIsCryptographicIsolation: false, separateRoots: true, crossBinding: cross.error.reason};
        },
    });
});

after(() => {
    let cleanup = true;
    try {
        cleanup = isolation.cleanup();
    } catch {
        cleanup = false;
    }
    if (process.platform !== 'win32') return;
    const report = buildReport({
        task: TASK,
        cases,
        conclusion: cases.length === 5 && cases.every((c) => c.verdict === 'PASS') ? 'PASS' : 'FAIL',
        isolation: {root: isolation.root, cleanup, before: {platform: process.platform, arch: process.arch}},
        identity: identitySources(SOURCE_PATHS),
    });
    report.isolation.after = {};
    publishEvidence(TASK, report);
});
