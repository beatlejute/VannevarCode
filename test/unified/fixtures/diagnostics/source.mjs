export const FIXTURE_SECRET_MARKERS = Object.freeze({
    env: 'DIAGNOSTICS_FAKE_SECRET_ENV_7f2c',
    credential: 'DIAGNOSTICS_FAKE_CREDENTIAL_91ab',
    transcript: 'DIAGNOSTICS_PRIVATE_TRANSCRIPT_5dd0',
    prompt: 'DIAGNOSTICS_PRIVATE_PROMPT_77e1',
    tool: 'DIAGNOSTICS_PRIVATE_TOOL_PAYLOAD_44bb',
});

export function createDiagnosticsSource({eventsCount = 1000, largeMetadata = false, t0 = 1_700_000_000_000, now = t0 + 5000} = {}) {
    const events = [];
    for (let i = 0; i < eventsCount; i += 1) {
        events.push({
            seq: i + 1,
            eventId: `evt-${i + 1}`,
            type: i % 3 === 0 ? 'status' : 'metadata',
            ts: new Date(t0 + i).toISOString(),
            runtimeId: i % 2 === 0 ? 'R1' : 'R3',
            state: 'completed',
            label: largeMetadata ? `safe-label-${'x'.repeat(20 * 1024)}-${i}` : `metadata-${i}`,
            env: {TOKEN: FIXTURE_SECRET_MARKERS.env},
            credentials: {password: FIXTURE_SECRET_MARKERS.credential},
            transcript: FIXTURE_SECRET_MARKERS.transcript,
            prompt: FIXTURE_SECRET_MARKERS.prompt,
            toolArgs: {command: FIXTURE_SECRET_MARKERS.tool},
            toolOutput: FIXTURE_SECRET_MARKERS.tool,
        });
    }
    return {
        events,
        prompts: [FIXTURE_SECRET_MARKERS.prompt],
        transcript: [FIXTURE_SECRET_MARKERS.transcript],
        environment: {SECRET: FIXTURE_SECRET_MARKERS.env},
        credentials: {token: FIXTURE_SECRET_MARKERS.credential},
        toolArgs: {raw: FIXTURE_SECRET_MARKERS.tool},
        authorityProjection: {
            coverageScope: 'root-only',
            runtimes: [
                {runtimeId: 'R1', state: 'cleanup_unknown', lastObservedAt: t0, coverage: 'root-only', observedStatus: 'observed_cleanup_unknown', durableStatus: 'cleanup_unknown'},
                {runtimeId: 'R2', state: 'cleanup_unknown', lastObservedAt: null, observedStatus: 'observed_cleanup_unknown', durableStatus: 'UNKNOWN'},
                {runtimeId: 'R3', state: 'completed', lastObservedAt: t0 + 5000, coverage: 'root-only', observedStatus: 'completed', durableStatus: 'completed'},
            ],
        },
        providerMetadata: {unknownCount: 1, env: {TOKEN: FIXTURE_SECRET_MARKERS.env}, credentials: {token: FIXTURE_SECRET_MARKERS.credential}},
        guardianMetadata: {count: 3, token: FIXTURE_SECRET_MARKERS.credential},
        helperLeases: [{leaseId: 'lease-1', ownerPid: 111, state: 'held'}],
        runtimeReservations: [{reservationId: 'reservation-1', runtimeId: 'R1', state: 'reserved'}],
        observedCounts: {cleanupUnknown: 2},
        durableCounts: {cleanupUnknown: 2},
        t0,
        now,
    };
}
