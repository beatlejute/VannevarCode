import assert from 'node:assert/strict';
import {buildMetadataPreview, buildContentPreview, exportDiagnosticsPackage, diagnosticsViewState, DIAGNOSTICS_MAX_RECORDS, DIAGNOSTICS_CAP_BYTES} from '../../../runtime/unified/services/diagnostics.mjs';
import {createDiagnosticsSource, FIXTURE_SECRET_MARKERS} from '../fixtures/diagnostics/source.mjs';

const allSecretStrings = () => Object.values(FIXTURE_SECRET_MARKERS);

export function getDiagnosticsCases() {
    const source = createDiagnosticsSource();
    const now = source.now;
    return [
        {
            expected: 'ordinary metadata bundle contains no fake secrets, prompts, transcript or tool payloads',
            method: 'exportDiagnosticsPackage confirmed metadata write to in-memory file',
            run() {
                const files = new Map();
                const written = exportDiagnosticsPackage({source, now, confirmed: true, destinationPath: 'diagnostics.json', writeFile: (p, data) => files.set(p, data)});
                assert.equal(written.fileWritten, true);
                assert.equal(written.visibleSavePath, 'diagnostics.json');
                const text = files.get('diagnostics.json');
                assert.ok(typeof text === 'string' && text.length > 0);
                for (const secret of allSecretStrings()) assert.ok(!text.includes(secret), `secret leaked: ${secret}`);
                assert.ok(!text.includes('"transcript":'));
                assert.ok(!text.includes('"toolArgs":'));
                assert.ok(!text.includes('"toolOutput":'));
                assert.equal(written.scope, 'metadata_only');
                assert.equal(written.contentIncluded, false);
                return {fileWritten: true, scope: written.scope, leakedSecrets: 0, excludedCategories: written.excludedCategories};
            },
        },
        {
            expected: 'metadata preview enforces N=200 records and 1 MiB byte cap',
            method: 'buildMetadataPreview small and large metadata fixtures',
            run() {
                const normal = buildMetadataPreview({source, now});
                assert.equal(DIAGNOSTICS_MAX_RECORDS, 200);
                assert.equal(DIAGNOSTICS_CAP_BYTES, 1024 * 1024);
                assert.equal(normal.includedCount, 200);
                assert.equal(normal.truncated, true);
                assert.ok(normal.bytes <= DIAGNOSTICS_CAP_BYTES);
                const largeSource = createDiagnosticsSource({eventsCount: 400, largeMetadata: true});
                const large = buildMetadataPreview({source: largeSource, now});
                assert.ok(large.includedCount <= 200);
                assert.ok(large.bytes <= DIAGNOSTICS_CAP_BYTES);
                assert.equal(large.truncated, true);
                return {normalIncluded: normal.includedCount, normalBytes: normal.bytes, largeIncluded: large.includedCount, largeBytes: large.bytes, cap: DIAGNOSTICS_CAP_BYTES};
            },
        },
        {
            expected: 'cleanup_unknown count comes from full authority projection rather than the 200-event tail',
            method: 'buildMetadataPreview authority projection count probe',
            run() {
                const preview = buildMetadataPreview({source, now});
                const tailUnknown = preview.events.filter((event) => event.state === 'cleanup_unknown').length;
                assert.equal(tailUnknown, 0);
                assert.equal(preview.cleanupUnknownCount, 2);
                assert.equal(preview.cleanupUnknownSource, 'authority_projection');
                assert.equal(preview.boundedCounts.cleanupUnknown, 2);
                return {tailUnknown, cleanupUnknownCount: preview.cleanupUnknownCount, source: preview.cleanupUnknownSource};
            },
        },
        {
            expected: 'unknown runtime age is reported as UNKNOWN while known age uses observation timestamp',
            method: 'buildMetadataPreview runtime age and coverage probe',
            run() {
                const preview = buildMetadataPreview({source, now});
                const r1 = preview.runtimeAges.find((r) => r.runtimeId === 'R1');
                const r2 = preview.runtimeAges.find((r) => r.runtimeId === 'R2');
                assert.equal(r1.age, 5000);
                assert.equal(r1.coverage, 'root-only');
                assert.equal(r2.age, 'UNKNOWN');
                assert.equal(r2.ageUnit, 'UNKNOWN');
                assert.equal(r2.coverage, 'UNKNOWN');
                assert.equal(r2.coverageKnown, false);
                assert.equal(r1.observedStatus, 'observed_cleanup_unknown');
                assert.equal(r2.durableStatus, 'UNKNOWN');
                return {r1Age: r1.age, r1Coverage: r1.coverage, r2Age: r2.age, r2Coverage: r2.coverage};
            },
        },
        {
            expected: 'helper lease and runtime reservation remain distinct categories and counts',
            method: 'buildMetadataPreview helperLeases/runtimeReservations probe',
            run() {
                const preview = buildMetadataPreview({source, now});
                assert.equal(preview.helperLeases.length, 1);
                assert.equal(preview.helperLeases[0].kind, 'helper_lease');
                assert.equal(preview.helperLeases[0].leaseId, 'lease-1');
                assert.equal(preview.runtimeReservations.length, 1);
                assert.equal(preview.runtimeReservations[0].kind, 'runtime_reservation');
                assert.equal(preview.runtimeReservations[0].reservationId, 'reservation-1');
                assert.equal(preview.boundedCounts.helperLeaseCount, 1);
                assert.equal(preview.boundedCounts.runtimeReservationCount, 1);
                return {helperLeases: preview.helperLeases, runtimeReservations: preview.runtimeReservations, distinct: true};
            },
        },
        {
            expected: 'diagnostics export runs no probe, CLI, network send or file write on preview',
            method: 'buildMetadataPreview spy hooks and preview-only export probe',
            run() {
                let probes = 0;
                let sends = 0;
                const hooks = {probe: () => { probes += 1; }, send: () => { sends += 1; }};
                const preview = buildMetadataPreview({source, now, hooks});
                assert.equal(probes, 0);
                assert.equal(sends, 0);
                assert.equal(preview.probesRun, 0);
                assert.equal(preview.cliLaunched, 0);
                assert.equal(preview.networkRequests, 0);
                assert.equal(preview.hooksInvoked, 0);
                let writes = 0;
                const unconfirmed = exportDiagnosticsPackage({source, now, confirmed: false, destinationPath: 'nope.json', writeFile: () => { writes += 1; }});
                assert.equal(unconfirmed.fileWritten, false);
                assert.equal(unconfirmed.visibleSavePath, null);
                assert.equal(writes, 0);
                assert.equal(unconfirmed.probesRun, 0);
                assert.equal(unconfirmed.networkRequests, 0);
                return {probesRun: 0, networkSends: 0, cliLaunched: 0, previewFileWritten: false};
            },
        },
        {
            expected: 'explicit content scope has its own separate preview and never appears in the metadata preview',
            method: 'buildContentPreview explicit action and metadata/content separation probe',
            run() {
                const metadata = buildMetadataPreview({source, now});
                assert.ok(!JSON.stringify(metadata).includes(FIXTURE_SECRET_MARKERS.prompt));
                const refused = buildContentPreview({source, now, explicitAction: false});
                assert.equal(refused.ok, false);
                assert.equal(refused.code, 'EXPLICIT_ACTION_REQUIRED');
                assert.equal(refused.previewGenerated, false);
                const content = buildContentPreview({source, now, explicitAction: true});
                assert.equal(content.ok, true);
                assert.equal(content.scope, 'content_explicit');
                assert.equal(content.separatePreview, true);
                assert.equal(content.previewOnly, true);
                assert.equal(content.fileWritten, false);
                assert.notEqual(content.scope, metadata.scope);
                assert.ok(JSON.stringify(content).includes(FIXTURE_SECRET_MARKERS.prompt));
                assert.equal(content.envExcluded, true);
                assert.equal(content.credentialsExcluded, true);
                const old = diagnosticsViewState({preview: metadata, hidden: true, reloaded: true});
                assert.equal(old.grantsAuthority, false);
                assert.equal(old.provesCleanup, false);
                assert.equal(old.survivesHideReloadAsEvidenceOnly, true);
                return {metadataScope: metadata.scope, contentScope: content.scope, refusedWithoutAction: true, separatePreview: true, grantsAuthority: false};
            },
        },
    ];
}
