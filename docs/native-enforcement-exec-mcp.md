# Native enforcement research: exec/MCP

Scope: bounded review of the ported Claude stream-json and Pi RPC adapters, their
launch configurations, and the local HTTP fixture harness. The review checks
which exact executable/argv and MCP server/tool/schema predicates are actually
retained by the supported pinned launches. It does not add a universal sandbox.

## Findings

| Scope | Status | Evidence boundary and limitation |
|---|---|---|
| `process.execute` exact executable/argv retention | unknown / not retained | Launch policy selects a CLI executable and arguments for the engine process; it does not measure or pin a child tool's exact executable/argv inside the engine. Tool-capable coding launches therefore do not claim process execution enforcement. |
| `mcp.call` server/tool/schema identity | unsupported / not retained | Current Claude and Pi text launches disable tools or use the file Read/Write/Edit gate path; MCP server/tool/schema identity is not part of a retained native callback predicate. Identity from one server/tool/schema cannot be inherited by another. |
| cwd/timeout observation as filesystem/network isolation | unsupported claim | cwd and timeout are launch/observation settings, not filesystem or network containment. No OS sandbox is claimed or emulated. |

## Consequences

- Unproven additional tool scopes remain unavailable. Verified text-only launches
  and the Read/Write/Edit paths admitted by their own native evidence are not blocked
  by waiting for exec/MCP research.
- A negative research result is recorded as a scope consequence with an owner
  decision, not as a request to implement undemonstrated enforcement.
- Timebox: one bounded 0.5-working-day audit window. The outcome is a versioned
  scope proposal: `process.execute` remains not admitted by default and
  `mcp.call` remains unsupported until a separately estimated enforcement/platform
  package or an ADR-defined versioned scope proposal is accepted by the product
  owner (`architect`). Mandatory beta capability remains a blocker with no
  unpaid continuation beyond the timebox.
