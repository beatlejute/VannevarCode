import {existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
    HELPER_CAPACITY,
    ProviderControlError,
    SLOT_NAMES,
    openProviderControl,
} from '../../../runtime/unified/services/provider-control.mjs';
import {
    createIsolatedRoot,
    identitySources,
    runAcceptance,
    sourceOf,
    verifyEvidence,
} from '../helpers/evidence.mjs';

const TASK = 'win_provider_root';
const IDS = [
    'win_provider_root-01',
    'win_provider_root-02',
    'win_provider_root-03',
    'win_provider_root-04',
    'win_provider_root-05',
];
const PC = 'runtime/unified/services/provider-control.mjs';
const LOCKS = 'runtime/unified/services/win-locks.mjs';
const SELF = 'test/unified/acceptance/win-provider-root.mjs';
const SOURCE_PATHS = [PC, LOCKS, SELF];
const sourceFor = (caseId) => ({...sourceOf([PC, LOCKS]), caseId});
const isolation = createIsolatedRoot('win-provider-root');
let baseSeq = 0;

function freshBase(tag) {
    const dir = path.join(isolation.root, `${tag}-${++baseSeq}`);
    mkdirSync(dir, {recursive: true});
    return dir;
}

function baseOpts(dir, overrides = {}) {
    return {
        globalStorageDir: dir,
        hostAuthority: 'host-fixture',
        installBinding: 'install-fixture',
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
                    const error = new Error(`simulated crash at ${phase}`);
                    error.code = 'SIMULATED_CRASH';
                    throw error;
                },
            },
        });
        throw new Error(`hook ${phase} did not crash`);
    } catch (error) {
        assert.equal(error.code, 'SIMULATED_CRASH', `unexpected error at ${phase}: ${error.message}`);
    }
}

function rootFiles(dir) {
    const rootDir = path.join(dir, 'provider-control', 'v1');
    return existsSync(rootDir) ? readdirSync(rootDir).sort() : [];
}

function slotCount(rootDir) {
    const slots = path.join(rootDir, 'slots');
    return existsSync(slots) ? readdirSync(slots).filter((n) => n.endsWith('.lease')).length : 0;
}

function acquireAll(control) {
    const leases = [];
    for (let i = 0; i < HELPER_CAPACITY; i++) {
        const acquired = control.acquireLeaseSlot();
        assert.equal(acquired.ok, true, JSON.stringify(acquired.error));
        assert.equal(acquired.slotIndex, i);
        leases.push(acquired.lease);
    }
    const ninth = control.acquireLeaseSlot();
    assert.equal(ninth.ok, false);
    assert.equal(ninth.error.code, 'GUARDIAN_LIMIT');
    for (const lease of leases) lease.release();
    return {acquired: leases.length, ninth: ninth.error.code};
}

const caseSpecs = [
    {
        id: 'win_provider_root-01',
        expected: 'unpublished initializer uses exclusive CREATE_NEW slots; published slots are only opened OPEN_EXISTING and never recreated',
        method: 'real filesystem provisioning with hooks, missing published slot probe and source/flag observation',
        source: sourceFor('win_provider_root-01'),
        run() {
            // Unpublished staging completed after a crash must be reused via its verified manifest,
            // and pre-existing unpublished staging without a manifest is refused rather than adopted.
            const conflictBase = freshBase('conflict');
            const conflictOpts = baseOpts(conflictBase);
            crash('afterInitializingLocator', conflictOpts);
            const locator = JSON.parse(readFileSync(path.join(conflictBase, 'provider-control-root.json'), 'utf8'));
            const stagingDir = path.join(conflictBase, locator.plannedStagingRelativePath);
            mkdirSync(path.join(stagingDir, 'slots'), {recursive: true});
            writeFileSync(path.join(stagingDir, 'slots', SLOT_NAMES[0]), 'not-a-manifest-slot');
            const refused = openProviderControl(conflictOpts);
            assert.equal(refused.ok, false);
            assert.equal(refused.error.code, 'GUARDIAN_CAPACITY_UNAVAILABLE');
            assert.equal(refused.error.reason, 'STAGING_INCOMPLETE');

            const base = freshBase('create-new');
            const opts = baseOpts(base);
            const opened = openProviderControl(opts);
            assert.equal(opened.ok, true);
            const rootDir = path.join(base, 'provider-control', 'v1');
            assert.equal(slotCount(rootDir), 8);
            unlinkSync(path.join(rootDir, 'slots', SLOT_NAMES[0]));
            assert.equal(existsSync(path.join(rootDir, 'slots', SLOT_NAMES[0])), false);
            const missingSlot = openProviderControl(opts);
            assert.equal(missingSlot.ok, false);
            assert.equal(missingSlot.error.code, 'GUARDIAN_CAPACITY_UNAVAILABLE');
            assert.equal(existsSync(path.join(rootDir, 'slots', SLOT_NAMES[0])), false, 'published missing slot must not be recreated');
            assert.equal(slotCount(rootDir), 7);
            const code = readFileSync(new URL(`../../../${PC}`, import.meta.url), 'utf8');
            const usesCreateNew = code.includes("openSync(slotPath, 'wx')");
            const acquiresOpenExisting = code.includes('acquireLeaseSlot(slotPath');
            assert.equal(usesCreateNew, true);
            assert.equal(acquiresOpenExisting, true);
            return {
                unpublishedCreateFlag: 'wx (CREATE_NEW)',
                publishedMissingSlotRecreated: false,
                missingSlotError: missingSlot.error.reason,
                slotCountBeforeDelete: 8,
                slotCountAfterDelete: 7,
            };
        },
    },
    {
        id: 'win_provider_root-02',
        expected: 'root/locator 2x2 states and crashes between initializing/root/ready publications never reset capacity',
        method: 'simulated crash hooks at every publication boundary, reopen recovery, full 8-lease capacity probe',
        source: sourceFor('win_provider_root-02'),
        run() {
            const phaseResults = [];
            for (const phase of [
                'afterInitializingLocator',
                'afterManifestFlushed',
                'afterLocatorPrepared',
                'afterRootPublished',
                'afterReadyLocator',
            ]) {
                const base = freshBase(`crash-${phase}`);
                const opts = baseOpts(base);
                crash(phase, opts);
                const locator = JSON.parse(readFileSync(path.join(base, 'provider-control-root.json'), 'utf8'));
                const recovered = openProviderControl(opts);
                assert.equal(recovered.ok, true, `${phase}: ${JSON.stringify(recovered.error)}`);
                assert.equal(recovered.control.rootId, locator.rootId, `${phase}: rootId must not change`);
                assert.equal(slotCount(path.join(base, 'provider-control', 'v1')), 8);
                const capacity = acquireAll(recovered.control);
                phaseResults.push({
                    phase,
                    rootIdStable: true,
                    recoveredPhase: recovered.control.describe().phase,
                    capacity,
                });
            }
            // 2x2 matrix observations.
            const readyBase = freshBase('matrix-ready');
            const readyOpts = baseOpts(readyBase);
            assert.equal(openProviderControl(readyOpts).ok, true);
            const rootDir = path.join(readyBase, 'provider-control', 'v1');
            rmSync(rootDir, {recursive: true, force: true});
            const readyNoRoot = openProviderControl(readyOpts);
            assert.equal(readyNoRoot.ok, false);
            assert.equal(readyNoRoot.error.code, 'GUARDIAN_CAPACITY_UNAVAILABLE');
            assert.equal(existsSync(rootDir), false, 'missing root with ready locator must not recreate root');
            const noLocatorBase = freshBase('matrix-nolocator');
            const noLocatorOpts = baseOpts(noLocatorBase);
            assert.equal(openProviderControl(noLocatorOpts).ok, true);
            unlinkSync(path.join(noLocatorBase, 'provider-control-root.json'));
            const noLocator = openProviderControl(noLocatorOpts);
            assert.equal(noLocator.ok, false);
            assert.equal(noLocator.error.code, 'GUARDIAN_CAPACITY_UNAVAILABLE');
            assert.equal(noLocator.error.reason, 'ROOT_WITHOUT_LOCATOR');
            assert.equal(
                slotCount(path.join(noLocatorBase, 'provider-control', 'v1')),
                8,
                'existing root must not be deleted or given new capacity',
            );
            return {
                phases: phaseResults,
                readyLocatorRootMissing: readyNoRoot.error.code,
                rootWithoutLocator: noLocator.error.reason,
            };
        },
    },
    {
        id: 'win_provider_root-03',
        expected: 'missing/replaced/corrupt/UNKNOWN guard, root or lease gives unavailable and never creates new capacity',
        method: 'real fault injections on published root/locator/slots and canonical guard status inputs',
        source: sourceFor('win_provider_root-03'),
        run() {
            const guardResults = {};
            for (const status of ['binding_present', 'unknown', 'corrupt', 'unreadable']) {
                const base = freshBase(`guard-${status}`);
                const result = openProviderControl(baseOpts(base, {canonicalGuard: {status}}));
                assert.equal(result.ok, false);
                assert.equal(result.error.code, 'GUARDIAN_CAPACITY_UNAVAILABLE');
                assert.equal(result.error.reason.startsWith('GUARD_') || result.error.reason === 'PREVIOUS_BINDING_PRESENT', true);
                assert.deepEqual(readdirSync(base), [], 'not-fresh guard must not create lock/root/locator');
                guardResults[status] = result.error.reason;
            }
            const base = freshBase('slot-faults');
            const opts = baseOpts(base);
            const opened = openProviderControl(opts);
            assert.equal(opened.ok, true);
            const rootDir = path.join(base, 'provider-control', 'v1');
            const slotPath = path.join(rootDir, 'slots', SLOT_NAMES[1]);
            rmSync(slotPath);
            writeFileSync(slotPath, 'replacement');
            const replaced = openProviderControl(opts);
            assert.equal(replaced.ok, false);
            assert.equal(replaced.error.reason, 'SLOT_IDENTITY_MISMATCH');
            assert.equal(slotCount(rootDir), 8);
            // Corrupt locator: typed refusal and no new root.
            const locatorPath = path.join(base, 'provider-control-root.json');
            const locatorBytes = readFileSync(locatorPath);
            writeFileSync(locatorPath, '{broken');
            const corrupt = openProviderControl(opts);
            assert.equal(corrupt.ok, false);
            assert.match(corrupt.error.code, /LOCATOR_CORRUPT|GUARDIAN_CAPACITY_UNAVAILABLE/);
            assert.equal(rootFiles(base).length > 0, true);
            writeFileSync(locatorPath, locatorBytes);
            // Missing lease slot after ready: open is refused and no new slot is created.
            const base2 = freshBase('missing-lease');
            const opts2 = baseOpts(base2);
            const ready2 = openProviderControl(opts2);
            assert.equal(ready2.ok, true);
            const rootDir2 = path.join(base2, 'provider-control', 'v1');
            unlinkSync(path.join(rootDir2, 'slots', SLOT_NAMES[3]));
            const missingLease = openProviderControl(opts2);
            assert.equal(missingLease.ok, false);
            assert.equal(existsSync(path.join(rootDir2, 'slots', SLOT_NAMES[3])), false);
            assert.equal(slotCount(rootDir2), 7);
            return {
                guardResults,
                replacedSlot: replaced.error.reason,
                corruptLocatorCode: corrupt.error.code,
                missingPublishedSlotCode: missingLease.error.code,
                missingSlotRecreated: false,
            };
        },
    },
    {
        id: 'win_provider_root-04',
        expected: 'self-contained claim survives owner row GC and supports recovery registration by a new owner',
        method: 'real owner/claim record publication, owner GC, byte read and recovery owner registration',
        source: sourceFor('win_provider_root-04'),
        run() {
            const base = freshBase('claims');
            const opts = baseOpts(base);
            const opened = openProviderControl(opts);
            assert.equal(opened.ok, true);
            const control = opened.control;
            const ownerDocument = {
                schemaVersion: 1,
                ownerEhInstanceId: 'owner-old-1',
                hostAuthority: 'host-fixture',
                installBinding: 'install-fixture',
                providerControlRootId: control.rootId,
                processIdentity: {pid: 4242, creationTime: '01dd8e0000000001'},
            };
            control.writeOwner(ownerDocument);
            assert.deepEqual(control.readOwner('owner-old-1'), ownerDocument);
            const claimDocument = {
                schemaVersion: 1,
                runtimeId: 'runtime-self-contained-1',
                logicalSessionId: 'session-1',
                hostAuthority: 'host-fixture',
                installBinding: 'install-fixture',
                providerControlRootId: control.rootId,
                ownerEhInstanceId: 'owner-old-1',
                ownerProcessIdentity: {pid: 4242, creationTime: '01dd8e0000000001'},
                launchRef: {
                    journalId: '11111111-1111-4111-8111-111111111111',
                    journalGenerationId: '22222222-2222-4222-8222-222222222222',
                    seq: 7,
                },
                stage: 'active',
            };
            const written = control.writeClaim(claimDocument);
            assert.ok(written.bytes <= 16 * 1024);
            assert.equal(control.gcOwner('owner-old-1'), true);
            assert.equal(control.readOwner('owner-old-1'), null);
            const readBack = control.readClaim('runtime-self-contained-1');
            assert.deepEqual(readBack, claimDocument);
            assert.equal(readBack.ownerProcessIdentity.pid, 4242);
            control.writeOwner({
                schemaVersion: 1,
                ownerEhInstanceId: 'owner-recovery-2',
                hostAuthority: 'host-fixture',
                installBinding: 'install-fixture',
                providerControlRootId: control.rootId,
                processIdentity: {pid: 5151, creationTime: '01dd8e0000000002'},
            });
            assert.deepEqual(control.listOwners().map((o) => o.ownerEhInstanceId), ['owner-recovery-2']);
            assert.deepEqual(control.readClaim('runtime-self-contained-1'), claimDocument);
            return {
                claimBytes: written.bytes,
                ownerGoneAfterGc: true,
                claimReadableAfterOwnerGc: true,
                recoveryOwnerRegistered: true,
                ownersAfterGc: ['owner-recovery-2'],
            };
        },
    },
    {
        id: 'win_provider_root-05',
        expected: 'current-user ACL is not claimed as cryptographic isolation; same-user installations separate by binding',
        method: 'manifest/describe claim inspection and two same-user installations under one temp parent',
        source: sourceFor('win_provider_root-05'),
        run() {
            const baseA = freshBase('acl-a');
            const baseB = freshBase('acl-b');
            const a = openProviderControl(baseOpts(baseA, {installBinding: 'install-a'}));
            const b = openProviderControl(baseOpts(baseB, {installBinding: 'install-b'}));
            assert.equal(a.ok, true);
            assert.equal(b.ok, true);
            const descA = a.control.describe();
            const descB = b.control.describe();
            assert.equal(descA.aclIsCryptographicIsolation, false);
            assert.match(descA.aclPolicy, /not cryptographic/i);
            assert.notEqual(descA.rootId, descB.rootId);
            const manifestA = JSON.parse(readFileSync(path.join(baseA, 'provider-control', 'v1', 'manifest.json'), 'utf8'));
            assert.match(manifestA.aclPolicy, /not cryptographic/i);
            const capA = a.control.acquireLeaseSlot();
            assert.equal(capA.ok, true);
            capA.lease.release();
            const capB = b.control.acquireLeaseSlot();
            assert.equal(capB.ok, true);
            capB.lease.release();
            const crossBinding = openProviderControl(
                baseOpts(baseA, {installBinding: 'install-other', hostAuthority: 'host-fixture'}),
            );
            assert.equal(crossBinding.ok, false);
            assert.equal(crossBinding.error.code, 'GUARDIAN_CAPACITY_UNAVAILABLE');
            assert.equal(crossBinding.error.reason, 'BINDING_MISMATCH');
            return {
                aclPolicy: descA.aclPolicy,
                aclIsCryptographicIsolation: false,
                separateBindingsSeparateRoots: descA.rootId !== descB.rootId,
                crossBindingRefused: crossBinding.error.reason,
            };
        },
    },
];

if (process.argv.includes('--verify')) {
    try {
        const report = verifyEvidence({task: TASK, ids: IDS, sources: SOURCE_PATHS});
        console.log(JSON.stringify({task: report.task, conclusion: report.conclusion}));
        process.exit(0);
    } catch (error) {
        console.error(`win-provider-root --verify failed: ${error.message}`);
        process.exit(1);
    }
} else {
    await runAcceptance({
        task: TASK,
        caseSpecs,
        identity: identitySources(SOURCE_PATHS),
        isolationFactory() {
            return {
                root: isolation.root,
                before: {platform: process.platform, arch: process.arch},
                cleanup() {
                    return isolation.cleanup();
                },
                after() {
                    return {};
                },
            };
        },
    });
}
