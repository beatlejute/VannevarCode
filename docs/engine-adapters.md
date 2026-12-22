# Engine adapter contract

This document describes the adapter API used by the unified Vannevar runtime. A new CLI adapter is
registered through the same Registry and API; core code never branches on an engine name or hard-codes
a vendor branch. The reference example is the frozen test-only fixture in
`test/unified/fixtures/third-engine/index.mjs`, which exercises this contract without claiming support
for an additional real CLI.

## Registry and adapter manifest/API

An adapter registered with `EngineRegistry` exposes a `manifest` object and the required methods checked
by the registry:

- `manifest.engineId` — stable owner/name identifier
- `manifest.adapterApiVersion` — `{major, minor}`; compatible with platform API `1.0` when major matches
  and the platform minor is at least the adapter minor
- `manifest.implementationVersion` — adapter revision string used by probe caches and drift detection
- `manifest.platforms` — non-empty array of supported platform names
- `manifest.runtimeRequirements` — requirements object declared by the adapter
- Required methods: `probe`, `resolveCapabilities`, `prepareLaunch`, `start`, `prompt`, `cancel`,
  `close`, `subscribe`, `snapshotRuntime`

`resolveSelection({selection, role, providerProfiles, models})` accepts
`{engineId, providerProfileId, modelId}` for `root` and `child` roles. It returns a typed refusal for
an unknown engine, profile, model, or incompatible adapter API instead of substituting another
engine. Probe results are cached by runtime identity and implementation version; timed-out or failed
probes produce typed readiness, not an assumed ready state.

A third-engine fixture must declare its test-only nature in its manifest
(`testOnly: true`, `registration: 'test-build-only'`). Normal builds register only their production
engine inventory; test and normal build inventories are separate. The fixture must not require changes
to common UI, Store, Broker, Supervisor, or Channels code.

## Events, delivery predicate and attempt bindings

The adapter emits canonical events through the common event envelope (`seq`, `type`, `engineId`,
`payload`, plus the session/scope/attempt fields required by the canonical schema). Vendor-specific
detail belongs under payload's native portion and is not interpreted by common UI or storage.

Engine-specific delivery acceptance is a separate predicate from process initialization and stdout
observation. Initialization or output does not by itself prove that a user prompt was delivered or that
a run succeeded. The delivery predicate evaluates the adapter's structured response/event evidence and
binds the canonical attempt to explicit EventRef values `{journalId, journalGenerationId, seq}` and
attempt identity. Discovery of child results and late reports uses those durable references; a stale
or foreign report cannot close the current run.

## Native HTTP/RPC separation

Native protocols remain inside the adapter boundary. The host supplies connection/profile resolution
through the common service layer and never reads an authentication store directly. Adapters may use
native HTTP (for example a local loopback fixture endpoint or provider API) or native RPC over
stdio/pipes, but the transport difference stays behind the adapter interface. Error classification
distinguishes initialization, transport, capability, and protocol failures and returns typed outcomes to
the host.

## Session, context and history semantics

Session selection and switching are host operations. Canonical history is preserved across a switch;
when a target engine cannot inherit context natively, the host follows the explicit projection/context
policy rather than silently discarding history. A legacy continuation creates a new native reference
and never appends to the original source session. Missing references and unconfirmed fork/resume
capability produce typed migration/refusal paths.

## Permissions and capability predicates

`resolveCapabilities` returns admitted capabilities and typed denial for unsupported requests without
expanding scope. Permission requests carry the request identity, tool/capability, agent/runtime and
engine context to the common Broker, which enforces one-time permits and read-only/owner rules. An
adapter's permission gate is declared in its capability metadata and must fail closed through the host
policy it is launched with; engine-specific dialogs are not the authority boundary. A changed binary,
hook, policy, mode, or adapter identity invalidates affected grants until re-admission succeeds.

## Delegation and history contracts for a new engine

A new engine must pass the same contracts as the existing production adapters:

- selection resolves for both `root` and `child` roles without engine-name branches
- history uses canonical events and EventRefs; import/continuation keeps provenance and loss records
- delegation admission produces a child with verified parent, depth and selection, and empty external
  tool scope unless explicitly granted
- child results are delivered separately from run outcome and are not auto-retried after parent loss
- Channels routing preserves stable principals and never creates foreign or duplicate queue items
- permission deny/error paths are typed and do not expand scope

## Diagnostics and finite admission

Adapter diagnostics are metadata-only by default and bounded (`N=200`, 1 MiB cap). Exports exclude
environment variables, credentials, prompts, transcripts and tool payloads, show observed versus
durable state, and run no new probe or network send. Provider metadata export is a separate bounded
action. Admission and maintenance operations are finite: capacity gates, schema/integrity checks, and
cleanup_unknown accounting remain explicit, and cancellation/publication failure states are distinct.

## Invalidation, re-admission and drift runbook

Ownership of the adapter API and fixture inventory belongs to `vannevar-unified`. When a common
contract changes, the owner updates the compatibility review and fixture contract through the normal
change process; an incompatible change increments the platform/adapter API revision rather than adding
an engine-name branch.

Drift runbook:

1. Compare the adapter's manifest/compatibility projection and probe readiness against the expected
   implementation version and runtime identity.
2. Treat a mismatch, changed binary/hook/policy, or failed compatibility check as invalidation; do not
   reuse earlier grants or readiness.
3. Re-run permission/scope admission and the adapter contract suite (selection, events/history,
   switch, delegation, deny/error, Channels) before re-admission.
4. If a general core defect is found, fix the contract compatibly and rerun the frozen test-only
   fixture and affected adapter checks; do not hide the change as an adapter-only delta.
5. Record the resulting review outcome and any unsupported scope as a documented limitation with an
   owned follow-up.
