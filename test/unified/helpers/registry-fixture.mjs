// Test-only adapter fixtures. They deliberately use arbitrary engine IDs to
// prove the core registry carries no engine-name branches.

export function makeFixtureAdapter({
    engineId = 'test/fixture-alpha',
    implementationVersion = '1.0.0',
    adapterApiVersion = {major: 1, minor: 0},
    platforms = ['win32'],
    probe = async () => ({ready: true}),
} = {}) {
    const adapter = {
        manifest: {
            engineId,
            adapterApiVersion,
            implementationVersion,
            platforms,
            runtimeRequirements: {node: '>=18'},
        },
        async probe(options) {
            return probe(options);
        },
        async resolveCapabilities() {
            return {capabilities: []};
        },
        async prepareLaunch() {
            return {ok: true};
        },
        async start() {
            return {ok: true};
        },
        async prompt() {
            return {ok: true};
        },
        async cancel() {
            return {ok: true};
        },
        async close() {
            return {ok: true};
        },
        subscribe() {
            return () => {};
        },
        snapshotRuntime() {
            return null;
        },
    };
    return adapter;
}
