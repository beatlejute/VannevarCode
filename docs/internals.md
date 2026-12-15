# Inside Claude Code for VS Code

A teardown of version **2.1.233** (`anthropic.claude-code-2.1.233-win32-x64`); still current through **2.1.296**. 2.1.234's bundle was byte-for-byte the same shape. 2.1.235's was not — the session list's `useState` alias moved from `ne` to `ie` — and neither was 2.1.238's, which renamed the same component's `useRef` alias from `ge` to `_e` (both under "Content search reuses the session-list handoff" below). 2.1.239 broke a third — injection point #4, on the `$`-in-an-identifier trap that #6–#10 already carry a warning about (see "The session is not reachable from the context object"). Everything else held: all eight signatures match 2.1.239 with those captures generalised and nothing else touched, and 2.1.241 needed no change at all — every signature matched it as written, and its own diff against 2.1.239 is an onboarding-checklist entry and two strings. 2.1.245 broke two more, for a reason with no precedent in this file: it is the first release to put `$`-prefixed names into `extension.js`, which cost #2 its `\w+` identifier classes and #1 its literal anchor outright (see "CSP and loading your own script"). 2.1.246 cost nothing again, which is worth saying out loud because it is the release that deleted the whole model catalogue from `extension.js` — `provider_ids`, `knowledge_cutoff`, `effort_cost_index` and every `display_name` are gone from the extension and live only in the CLI binary now (see "The CLI does not remap `claude-fable-5`"). Nothing here reads them, so nothing moved. 2.1.247 cost nothing either — three releases in a row now — and its own diff is git-invocation hardening, a usage-limit grace banner behind an experiment gate (see "The usage-limit banner has a second tenant") and two spinner-tips settings. 2.1.250 cost nothing either — four in a row — and its diff is thinner still: one CLI setting (`desktopSessionCleanupPeriodDays`), one string in `extension.js` ("telemetry is off") and one new webview block that recognises the CLI's own model-switch notices — "Set model to ", "Kept model as ", "Current model: ", "Fast mode ON · model set to" and two cloud-switch failures — so it can strip their backticks before rendering. That block reads the transcript text vannevar also reads, but it only reformats stock messages; nothing it touches is written by this project. 2.1.251 cost nothing either — five in a row — and is thinner again: no new commands, VS Code settings, CLI settings keys or webview actions, one new string in `extension.js` (`"Private Key"`, the label on a `private-key` rule in the secret scanner) and none at all in the webview. Injection point #3 renamed two of its locals (`N.env=F;` → `N.env=D;`), which the structural signature absorbs without a change. 2.1.252 cost nothing either — six in a row — and is the thinnest release recorded here: both bundles are the same length as 2.1.251's to the byte and differ in seven single-character runs, every one of them a version string (six in `extension.js`, including the SDK's own `0.3.251` → `0.3.252`, and one in the webview's footer). Not an identifier moved, and the settings schema differs only in its `$comment` generation timestamp. The whole release is the CLI binary, 46,592 bytes larger, whose only new settings key is `scratchpadDirectory` — an environment-block field naming a temp directory for the agent to use instead of `/tmp` (see "The CLI does not remap `claude-fable-5`"). 2.1.257 ends that run and is the largest release recorded here since 2.1.245: archived sessions, unread markers, session groups reachable from the tab, an output-style picker and a slash-command browser, three new commands (`markSessionUnread`, `renameSessionTab`, `addSessionTabToGroup`), two new webview actions (`output-style`, `browse-slash-commands`) and four new CLI settings (`timeFormat`, `timeZone`, `permissions.blockReadsOutsideWorkingDirectories`, `modelPicker.options[].behavesAs`). It cost exactly one signature — the spanning one, #7 — and split it in two (see "Pinning is a sort, not a DOM move"), taking the injection count from eight to nine. It is also the first release to ship something vannevar already does: the session list now partitions open sessions to the front by itself. 2.1.258 is the opposite kind of release, and an exact repeat of 2.1.252: both bundles are the same length as 2.1.257's to the byte and differ in seven single-character runs, every one of them a version string — six in `extension.js`, including the SDK's own `0.3.257` → `0.3.258`, and one in the webview's footer — while the settings schema differs only in its `$comment` generation timestamp. Not an identifier moved, and all nine signatures matched as written. 2.1.259 ends that run after a single release, and it is the second-largest break recorded here: it rebuilt the session-list component around a status filter — an "Active · N" toggle over `needs_input`/`working`/`completed` and a multi-select menu beside it — and three signatures went with it. #6 had two declarations slid between the pair it brackets (the filter state and the predicate derived from it), #7 had its lower-cased query hoisted out of the filter callback, and #8 lost the accessor it captured, which moved to *above* the memo it sorts with #7 in between; that split it into two points and took the count from nine to ten. Nothing else moved: no new commands, no new VS Code settings, no new webview actions, one new CLI settings key (`managedMcpServers`), and every extension.js signature matched as written. 2.1.266 is the first break here that is neither a rename nor a deletion but a new *argument shape*: the helper building #4's model label used to be handed the selection raw and now receives it resolved through the config first — `Uy(sel, session.lastServedModel.value, cfg)` became `Uy(N_(cfg,sel)?.value??sel, …)`. The signature spelled that argument as a back-reference to the selection local, so it fell to zero hits over a value it neither captures nor uses; it now matches the argument as `[^;]*?` (see "The session is not reachable from the context object"). The other nine matched as written, #3 included, across two renames (`N.env=F;` → `N.env=M;` and the panel icon `light:K` → `light:W`). Its own diff is small: one VS Code setting (`claudeCode.archiveInactiveSessions`), two CLI settings (`bashOutputMaxChars`, `taskOutputMaxChars`), a "Clear search" button in the session list, and an add/remove-server dialog for MCP in the webview — the first stock UI for registering an MCP server, which is the path `npm run mcp:install` takes today. It registers servers; it does not provide one, so nothing this project adds is duplicated by it. 2.1.267 costs nothing — all ten signatures match it as written, through a third rename inside #3 (`N.env=M;` → `O.env=R;`) — and its diff is the smallest since 2.1.258: no new commands, no new VS Code settings, no new webview actions, one new CLI setting (`maxEffortLevel`, a client-side effort cap that clamps `/effort`, `--effort` and `CLAUDE_CODE_EFFORT_LEVEL` on every provider, with a per-model form under `modelSettings.<model>`) and one changed string in each bundle. The cap reads nothing this project writes: vannevar surfaces the effort in the composer chip and passes one to a delegated agent, but sets no ceiling, so the two do not overlap. 2.1.268 costs nothing either — all ten signatures match it as written, through a fourth rename inside #3 (`O.env=R;` → `Z.env=R;`), while #2 did not move at all (`light:W,dark:W`). Its byte growth is the largest recorded here (129,986 in `extension.js`, 35,351 in the webview) and almost none of it is feature code: `extension.js` gained not a single new readable string, and both bundles are dominated by re-vendored dependencies (an HTTP client carrying `FormData`, `debug`/`supports-color`, a `whsec_` webhook verifier) and a re-minified React. The real diff is one VS Code command (`claude-vscode.focusLastMessage`, which reveals a chat surface and focuses its last message), three CLI settings (`prependPlugins` and `appendPlugins`, which order managed plugin hooks, and `gatewayInternalNetworks`, IPv4 CIDR blocks naming where an organization's Cloud gateway sits so `/login` can reach it), no new webview actions and no new VS Code settings. Two webview additions sit next to this project without overlapping it. The session now carries `modelSelectionProvisional` alongside `modelSelection`, and `adoptCliReportedModel` settles it against the model the CLI names in `system/init` — the selection is marked provisional until the CLI confirms it. Every field the composer chip reads (`modelSelection`, `lastServedModel`, `currentMainLoopModel`, `effortLevel`) is still declared on that class, and the number of places clearing `lastServedModel` is unchanged at four, so neither the chip nor `forgetServedModel()` is touched. The other is generated session titles (`wantsGeneratedTitle`, `applyGeneratedTitle`, `titleEpoch`), which this project does not do. `gatewayInternalNetworks` is the one key worth a second look, since vannevar also concerns itself with where a request goes — but it gates which gateway `/login` will authenticate through, not which endpoint a session talks to, so the two do not meet. So the rest was not re-verified line by line. 2.1.269 costs nothing either, and costs no rename to absorb either — the first release since 2.1.266 where neither identifier moved: #3 is still `Z.env=R;`, #2 still `light:W,dark:W`, and all ten signatures match the text they matched a release ago. The evidence is the bundle rather than a fresh run: every injected marker is present in the patched pair (`renderScript`, `attachPanel`, `envFor` in `extension.js`; `onRegistry`, `onSearchState`, `onPinState`, `pinSort`, `onSearchQuery`, `__ccxOpenState`, `__ccxSearchCandidates` and the three `ccx-` action ids in the webview), and the patcher run recorded at 2026-09-12T08:23:44.527Z reports `ccx-result: up-to-date` against it. The Model section's sort order is still the stock five — `["model","effort-level","toggle-thinking","switch-models-on-flag","account-usage"]`, one hit in the stock backup — so nothing of theirs has joined the section injection point #5 reorders, and the webview registers twenty-five actions in all. No diff was taken: this update swept both 2.1.267 and 2.1.268 and left 2.1.269 alone in `~/.vscode/extensions`, with no `.obsolete` file, so no older bundle survived to compare against, and what changed inside the release is not recorded here. 2.1.272 ends that run, and its break is a third kind again — neither a rename nor an argument shape but a **statement added to a body**: the session search input's `onChange` went from the bare call `(X1)=>i1(X1.target.value)` to a block with a second setter in it, `(Y1)=>{X0(Y1.target.value),I2(!0)}`, and point #10, which spelled out the one call it expected, matched zero times (see "Content search reuses the session-list handoff"). The signature now takes the block as an opaque `[^{}]*` statement list and re-emits it verbatim rather than rebuilding it from a captured setter name, which is why it is the only signature here that captures a *body*. The other nine matched as written; #3 was still `Z.env=R;` and the panel icon still `light:W,dark:W`, the second release running for both. 2.1.270 and 2.1.271 never landed on this machine. 2.1.273 costs nothing — all ten signatures match it as written, and for the third release running neither structural anchor moved. Its diff is the thinnest recorded here that is not a pure version bump: `contributes.commands` and `contributes.configuration` are unchanged at 27 and 17 entries with no additions or removals, the CLI settings schema holds at 293 keys and differs only in its `$comment` generation timestamp (`2026-09-14T22:57:10.478Z` → `2026-09-15T17:09:04.693Z`), the webview registers the same twenty-five actions, and neither bundle gained a single new human-readable string. The Model section's sort order is still the stock five, one hit in the stock backup. What did change is small and out of reach: `extension.js` grew 9,713 bytes over one new bundled module, and the only new identifier-level strings in it are a sandbox-policy merge (`isolation.required`, `isolation.persistHome`, and `sandbox.egress` gaining `allowedHosts`/`deniedHosts`, merged restrictive-wins) and a `command_lifecycle` tracker that holds `command_uuid`s in a set between `queued` and `started`/`completed`/`cancelled`/`discarded`/`refused`. The webview's 1,218 bytes are re-minification noise — three added strings, all of them symbol descriptions (`react.lazy`, `react.memo`, `editor.modesRegistry`). The CLI binary is 1,547,776 bytes larger and is the bulk of the release. The egress keys are the pair worth a second look, since this project also concerns itself with where a request goes, but they gate a sandbox's network policy rather than a session's endpoint, and nothing spawned by injection point #3 is inside that sandbox — so, as with `gatewayInternalNetworks` at 2.1.268, the two do not meet. Nothing in either release duplicates what vannevar adds. 2.1.274 ends that run, and its break is a fourth kind: not a rename, not an argument shape, not a statement added to a body, but the **assigned value ceasing to be a local**. Injection point #3 had matched `<opts>.env=<ident>` since 2.1.220; 2.1.274 assigns a call instead — `Z.env=R;` became `M.env=Ba$(E,H===!0);` — and the signature, which spelled the env as `[w$]+`, matched zero times. The helper is three lines (`function Ba$($,Q){if(!Q)return $;return{...$,CLAUDE_CODE_RESUME_INTERRUPTED_TURN:"1",CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS:String(3600000)}}`) and fires off `spawnClaude`'s new thirteenth parameter, which the new `claudeCode.continueAfterReload` setting drives: after a window reload a restored session continues the step that was interrupted, and the CLI is told so through the environment. The env capture now allows one trailing call with no nesting, `[w$]+(?:([^()]*))?`, which is all any release has needed; a nested call would end the match early and fail loudly, the same trade #10 already carries. `envFor` is handed the helper's result, so those two variables are in the env it filters, and the profile it applies still wins. The other nine signatures matched as written, through a rename of #2's icon pair (`light:W,dark:W` → `light:G,dark:G`). The rest of the release is small and out of reach: `extension.js` grew 37,985 bytes and the webview 16,012, `contributes.commands` holds at 27, VS Code settings go 17 → 19 (`continueAfterReload` and `lockEditorGroups`, both defaulting to on), the CLI settings schema is unchanged but for its `$comment` timestamp (`2026-09-15T17:09:04.693Z` → `2026-09-16T21:45:55.309Z`), and the webview registers 27 actions rather than 25 — the two new ones are `memory` and `instructions`, a dialog over the project's CLAUDE.md files ("Edit CLAUDE.md files", "No memories saved for this project yet.", "Reload Claude"). The Model section's sort order is still the stock five, one hit in the stock backup, so neither new action joined the section injection point #5 reorders. `continueAfterReload` is the one key worth a second look, because vannevar also offers to pick a conversation back up after it stops — but that prompt is armed by an error banner, a hard usage limit or a user interrupt and does nothing but fill the composer, while this one is armed by a window reload and works by handing the CLI an environment variable. They never fire on the same event, and neither can see the other. 2.1.276 costs nothing either, and it is the case both structural anchors exist for: they renamed at once. #3's env helper went `Ba$(E,H===!0)` → `ye$(E,H===!0)`, #2's icon pair `light:G,dark:G` → `light:K,dark:K`, and all fifteen signatures matched the shapes they already matched. 2.1.275 never landed on this machine. The release is editor-side: `contributes.commands` goes 27 → 31 over an inline accept/reject gutter for a proposed edit (`acceptProposedHunk`, `rejectProposedHunk`, `acceptProposedHunkFromBar`, `rejectProposedHunkFromBar`), VS Code settings 19 → 20 (`claudeCode.scrollToBottomOnSend`), and the CLI settings schema holds at 168 top-level keys while gaining `version` and `registry` under each of the three marketplace lists; its `$comment` moved `2026-09-16T21:45:55.309Z` → `2026-09-18T00:43:07.838Z`. `extension.js` grew 67,662 bytes and the webview 51,423. The webview registers the same 27 actions and the Model section's sort order is still the stock five, one hit in the stock backup. The one change worth a second look is a rewind that now restores code as well as the conversation — "Rewind code", a "What to restore" choice group, and "Code rewind completed, but N files were skipped" — which sits next to this project's retract without overlapping it: retract hides the failed exchange and instructs the agent through the session object, while that one rolls files back to a checkpoint. The webview also gained three telemetry names (`banner_shown`, `banner_clicked`, `banner_dismissed`); the six `banner_<hash>` CSS-module classes the auto-resume detector reads are unchanged, so nothing it matches on moved. 2.1.278 costs nothing either, and it is the second release running where both structural anchors renamed at once: #3's env helper went `ye$(E,H===!0)` → `E$4(E,H===!0)` and its options local `M` → `O`, #2's icon pair `light:K,dark:K` → `light:G,dark:G`, and all fifteen signatures matched the shapes they already matched. 2.1.277 never landed on this machine. The rest of the release is small and out of reach: `contributes.commands` holds at 31, VS Code settings at 20, the CLI settings schema is unchanged at 168 top-level keys and 257 counting every nested one, differing only in its `$comment` (`2026-09-18T00:43:07.838Z` → `2026-09-19T01:14:52.904Z`), and `extension.js` grew 26,638 bytes against the webview's 24,094. The webview registers 29 actions rather than 27 — `slash-command-copy` (a `/copy` entry in the Slash Commands section) and `design-login` ("Claude Design", in Customize, with `/design-login` beside it) — and neither joins the Model section, whose sort order is still the stock five, one hit in the stock backup. The Claude Design sign-in is the release's one real feature and the one thing worth a second look, because this project has just moved its own ChatGPT sign-in into the editor and the two are the same shape: a browser page, a wait, and a code to paste back ("sign in on a page that shows a code", "Paste the code here:", "Authorization code", carried by `get_design_login_dialog`, `design_login_start`, `design_login_wait`, `design_login_code` and `design_login_cancel`). They cannot meet. Theirs runs the CLI's own `design-login` subcommand through a spawn helper of its own — `Kz({binaryInfo:…,subcommand:"design-login",extraArgs:["--status"]})` — which is not the session options object injection point #3 patches, so no profile's environment reaches it, and what it authenticates is Claude Design rather than the endpoint a session talks to. The other new strings are three descriptions in the plugin manifest schema ("Path or URL to MCPB file", "Where to fetch the marketplace from") and a logged failure on the subagent channel ("Failed to stop task"), which is an error message on an RPC pair that already existed — `stop_subagent` and `get_subagent_transcript` are unchanged at three and four occurrences — and stops Task-tool subagents inside a session, not the CLI processes the delegated-agent MCP server spawns. The account panel gained per-model rows ("Usage by model", "Total cost"), which read nothing this project writes. Every selector the page code matches on is where it was: `banner_` with `data-color`, `sessionItem_`, `userMessageContainer_`, `toolUse_`, `sectionHeader_`, `attachedFilesContainer_`, `thumbIcon_`, `interruptedMessage_`, `stopIcon_`, `[data-testid="assistant-message"]`, `aria-label="Message input"`, `title="Remove attachment"` and "Search sessions…". 2.1.280 costs nothing either, and it is the third release running where both structural anchors renamed at once: #3's env helper went `E$4(E,H===!0)` → `N44(I,H===!0)` and its options local `O` → `M`, #2's icon pair `light:G,dark:G` → `light:K,dark:K`, and all fifteen signatures matched the shapes they already matched. 2.1.279 never landed on this machine. The release is wide and nearly all of it is out of reach: `contributes.commands` holds at 31 and VS Code settings at 20, the CLI settings schema is unchanged at 168 top-level keys and 257 counting every nested one, differing only in its `$comment` (`2026-09-19T01:14:52.904Z` → `2026-09-21T20:47:23.537Z`), and `extension.js` grew 27,088 bytes against the webview's 48,789. The webview registers 34 actions rather than 29: `status` ("Version, session, account, model and server details") and `chrome-settings` ("Claude in Chrome") in Customize, `export-conversation` ("Copy the conversation as plain text or save it to a file") in Context, and `slash-command-status` and `slash-command-export` in Slash Commands; a sandbox dialog joins them under a computed id rather than a literal one, so it sits outside that count. None of the five is in the Model section, whose sort order is still the stock five, one hit in the stock backup. All three new settings dialogs — Claude in Chrome, the sandbox and the skill overrides — reach the CLI the way `design-login` does at 2.1.278, through the short-lived `b3({binaryInfo:…,subcommand:"edit-chrome-settings"|"edit-sandbox-settings"|"edit-skill-overrides"})` helper rather than the session options object injection point #3 patches, so no profile's environment reaches them, and the sandbox keys 2.1.273 flagged still gate a sandbox's network policy rather than a session's endpoint. The one thing worth a second look is auto mode, and it is the first release recorded here that moves onto ground this project has already had to answer. The session-state class that carried `thirdPartyServerClassifierRefused` and `serverClassifierFallbackChoice` at 2.1.278 gains `noteAutoModeUnavailableResponse`, `autoModeUnavailableResponsesInARow` and `setAutoModeUnavailableStopNotice`, and the webview's `safeguards` mentions go 4 → 12 over a flagged-message UI — "…'s safeguards flagged this session", "`<fallback>` is answering instead, or you can edit and retry with `<model>`", "Edit and retry, or continue with `<fallback>`" and "You can continue with a different model." The deciding code is in the CLI binary rather than in either patched file; what the bundle holds is the state and the words. A third-party profile never enters that path: `envFor` sets `CLAUDE_CODE_AUTO_MODE_SERVER=0` whenever `targetsAnthropic()` is false, so the session asks the CLI's own classifier, the server-side one is never tried and never refused, and there is no unavailable response for the new counter to hold. On an Anthropic profile the stock path runs untouched, and what it offers is a fallback *model* inside one session rather than a provider, so it neither drives nor is driven by the per-tab switch; `CLAUDE_CODE_AUTO_MODE_SERVER` is still read, at the same nine sites. Every selector the page code matches on is where it was: `banner_` with `data-color`, `sessionItem_`, `userMessageContainer_`, `toolUse_`, `sectionHeader_`, `attachedFilesContainer_`, `thumbIcon_`, `interruptedMessage_`, `stopIcon_`, `[data-testid="assistant-message"]`, `aria-label="Message input"`, `title="Remove attachment"` and "Search sessions…". The hard usage limit still reads "You've hit your", one occurrence, and the six `banner_<hash>` CSS-module classes are unchanged, so the auto-resume detector matches what it matched; `compact_boundary` holds at eight occurrences and `CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP` at four, so #12–#16 are reading the same code. 2.1.282 costs nothing either, and it is the fourth release running where both structural anchors renamed at once: #3's env helper went `N44(I,H===!0)` → `aS$(R,H===!0)` and its options local `M` → `L`, #2's icon pair `light:K,dark:K` → `light:G,dark:G` — back to the letters 2.1.278 used — and all fifteen signatures matched the shapes they already matched. Claude Code 2.1.281 never landed on this machine; the Vannevar Code release that holds that number is the Open VSX re-publish of 2.1.280's code and has nothing to do with it. This is the first release recorded here in which `extension.js` shrank, and by a lot: 3,646,625 → 3,049,595 bytes, 597,030 fewer. What left is an embedded remote-environment worker — `EnvironmentWorker` goes 4 → 0, and with it the webhook signature checks, the base64 and HKDF helpers, the session tool runner's log lines ("tool call awaiting confirmation; holding", "downloaded skill") and the SDK's retry messages. No injection point sits in that code and nothing under `runtime/` refers to it. The webview grew 11,261 bytes. `contributes.commands` holds at 31, VS Code settings at 20 and webview actions at 34, the Model section's sort order is still the stock five with one hit in the stock backup, and the seven `b3({binaryInfo,subcommand})` subcommands are the same seven. The CLI settings schema gains two top-level keys, 168 → 170: `maxProseWidth`, a terminal display width for the prose of a response, and `allowClaudeInChromeWithManagedMcp`, a managed-settings switch that lets the Claude in Chrome MCP server run beside `managed-mcp.json`. `attribution` became `anyOf` boolean-or-object, which hides its three children from a walk of `properties` (257 → 256 counting every nested key) without removing any of them, and `$comment` moved `2026-09-21T20:47:23.537Z` → `2026-09-24T04:02:10.112Z`. The webview adds exactly two strings, and both sit on ground this project touches without colliding with it. "Auto mode is waiting for you to choose Continue or Stop" is a VS Code notification raised when the auto-mode stop dialog 2.1.280 introduced opens in a tab; that dialog follows the server classifier's unavailable responses, which a third-party profile never produces, for the reason given under 2.1.280 — `CLAUDE_CODE_AUTO_MODE_SERVER=0`, still read at the same two sites in `extension.js`. "Claude Code is responding again in this tab, and the sign-in screen is back." is a sign-in-screen variant of the stale-channel notice that was already there ("Claude Code stopped responding in this tab, usually because the editor restarted its extensions."); only the wording is new. `safeguards` holds at 12. Every selector the page code matches on is where it was: `banner_` with `data-color`, `sessionItem_`, `userMessageContainer_`, `toolUse_`, `sectionHeader_`, `attachedFilesContainer_`, `thumbIcon_`, `interruptedMessage_`, `stopIcon_`, `[data-testid="assistant-message"]`, `aria-label="Message input"`, `title="Remove attachment"` and "Search sessions…". The hard usage limit still reads "You've hit your", one occurrence, and the six `banner_<hash>` CSS-module classes are unchanged; `compact_boundary` holds at eight occurrences and `CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP` at four, so #12–#16 are reading the same code. 2.1.283 costs nothing either, and it ends the run of four releases in which both structural anchors renamed at once: #3's env helper went `aS$(R,H===!0)` → `Ib$(v,U===!0)` and its options local `L` → `M`, while #2's icon pair stayed `light:G,dark:G`; all fifteen signatures matched the shapes they already matched. `extension.js` grew 19,307 bytes (3,049,595 → 3,068,902) and the webview 5,780 (5,377,292 → 5,383,072). `contributes.commands` holds at 31, VS Code settings at 20 and webview actions at 34, the Model section's sort order is still the stock five with one hit in the stock backup, and the seven `b3({binaryInfo,subcommand})` subcommands are the same seven. The CLI settings schema gains two top-level keys, 170 → 172 (256 → 258 counting every nested one), and `$comment` moved `2026-09-24T04:02:10.112Z` → `2026-09-25T01:29:52.701Z`. Both keys narrow the model list: `availableModelsMatch` chooses whether an `availableModels` entry also allows the IDs that extend it (`"prefix"`, the default) or only the version it names (`"exact"`), and `deniedModels` blocks a family alias or a model version in every spelling — dates, `-fast` and provider prefixes ignored — with the Default option stepping down past a blocked model and Claude Code refusing to start when nothing is left to step down to. `deniedModels` is read from managed settings only and enforced in the CLI binary; nothing in this project writes managed settings, and how a family alias in that list treats a profile that maps the family onto another provider's model is decided in the binary and was not exercised here. The new strings in `extension.js` are a stricter probe of a repository root and its `gitdir` ("gitdir names another host", "no .git, and the root is not a bare git directory", "git did not finish in time") and the descriptions of a plugin marketplace's source, cache path, last refresh and auto-update switch. The environment variables it knows by name gain seven — `CLAUDE_CODE_REMOTE_TOOLS_PIN_STORED_LOGIN`, `CLAUDE_CODE_REMOTE_TOOLS_FORWARD`, `CLAUDE_CODE_DISABLE_POWERSHELL_CMD_RM_DENY`, `CLAUDE_CODE_WORKER_CHECKIN_SCHEDULE`, `CLAUDE_CODE_MEMORY_SUBAGENT_APPEND`, `CLAUDE_CODE_CLIENT_DATA_URL`, `CLAUDE_CODE_AGENT_PROXY_GIT_HOSTS` — and lose four, none of them a variable `envFor` sets or strips; `CLAUDE_CODE_AUTO_MODE_SERVER` is still read at the same two sites. The transcript code learns three things: a saved teleported session records a `visibleMessageCount` that leaves meta messages out, a queued command survives a save and reload as an `attachment` line carrying `isQueuedCommand` and `queuedCommandEntry` (with `isCompletedLocalCommand` passed to the webview beside it), and `fork_briefing` attachments no longer count when the session list picks a transcript's leaf. `isCompactSummary` is the same flag it was, so the summaries `noteCompactSummaries` collects are found where they were. The webview adds no readable string; its growth is a permission-mode kick-out loop that replaces 2.1.282's `enforceBypassKickOut`. The webview now remembers the mode the CLI last confirmed (`cliConfirmedPermissionMode`) and, when the gate for `auto` (auto mode reported unavailable) or `bypassPermissions` (barred by config) is closed, pushes the tab back to `default`, up to three attempts at a time, until the CLI accepts it. That is the ground the provider switch stands on, since the switch relaunches the channel through `conn.launchClaude` with the `permissionMode` its `launch_claude` carried. The relaunched CLI confirms that mode like any other launch, so the loop judges it exactly as it would a stock one; a third-party profile never produces the server classifier's unavailable responses, for the reason given under 2.1.280, and a barred `bypassPermissions` is barred by config whichever provider answers. Every selector the page code matches on is where it was: `banner_` with `data-color`, `sessionItem_`, `userMessageContainer_`, `toolUse_`, `sectionHeader_`, `attachedFilesContainer_`, `thumbIcon_`, `interruptedMessage_`, `stopIcon_`, `[data-testid="assistant-message"]`, `aria-label="Message input"`, `title="Remove attachment"` and "Search sessions…". The hard usage limit still reads "You've hit your", one occurrence, the six `banner_<hash>` CSS-module classes are unchanged, `safeguards` holds at 12, `compact_boundary` at eight occurrences and `CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP` at four, so #12–#16 are reading the same code. 2.1.284 ends the run of five releases that cost nothing since 2.1.274, and it costs two things at once, neither of them to a rename. #12 is a fifth kind of break: a **parameter added to a function head**. The transcript walk went from `async function g40($)` to `async function B50($,J)` in the default-projects copy and `IK0($)` → `QF0($,J)` in the `CLAUDE_CONFIG_DIR` one; the new argument is an optional object the walk reports its chosen leaf through (`if(J?.found)J.found.terminal=q===U?H:void 0`), and neither call site in `extension.js` passes one. The signature spelled the parameter list as one name and matched neither copy; it now captures the first parameter and lets any others follow (see "A compaction hides history three times, and deletes none of it"). #5 broke the way a literal does: the Model section's sort order gained a stock id, `["model","effort-level","ultracode","toggle-thinking","switch-models-on-flag","account-usage"]`, for a new *Ultracode* row — "Run dynamic workflows on every task (this session only)", a switch that applies the session-scoped `ultracode` flag setting and is registered only while the CLI reports ultracode available and the model supports effort. The sort order is now matched by the three ids the page's entries are placed against, with whatever stock ids lie between them carried over in order, so *Ultracode* keeps the place under *Effort* the release gave it (see "Menu ordering"). The other fourteen signatures matched the shapes they already matched: #3's env helper went `Ib$(v,U===!0)` → `bk1(A,H===!0)` and its options local `M` → `D`, and #2's icon pair stayed `light:G,dark:G` for a second release. The break also exposed a fault in the patcher rather than in the bundle. It wrote `extension.js` before it had read `webview/index.js`, so a signature that moved only in the webview would have left the bundle carrying half its hooks under a refusal. It did not happen here — #12 is in `extension.js` and failed first, and the installed 2.1.284 was left untouched — and the patcher now patches every file in memory before it writes any. `extension.js` grew 43,189 bytes (3,068,902 → 3,112,091) and the webview 34,781 (5,383,072 → 5,417,853). `contributes.commands` holds at 31 and the seven `b3({binaryInfo,subcommand})` subcommands are the same seven. The one new VS Code setting, 20 → 21, is the one overlap in this release: `claudeCode.showMessageTimestamps` (boolean, default `false`, application scope), "Show when each message was sent. A date line marks where the day changes." The page reads it off `config.showMessageTimestamps`, stamps each text-bearing message from its `createdAt`, formatted through the CLI's `timeFormat` and `timeZone` settings, and draws a date line where the day changes — what vannevar's message timestamps have drawn from the start, from the `.jsonl` through `ccx:timestamps`. The two share no node: the stock time is a component rendered inside the message, vannevar's `ccx-msg-time` and `ccx-msg-date` are nodes it appends after React's own. With the setting off, which is the default, nothing changes; with it on, a message carries two times and a change of day two date lines — which is why vannevar's own timestamps were removed after this release, leaving the stock ones. Webview actions go 34 → 33: `ultracode` joins, and `login`/`login-alias` are no longer registered inline but through a helper that also registers `logout` and drops *Switch account*, *Sign out* and their slash aliases when the auth method is `3p` — Bedrock, Vertex, Foundry or a Cloud gateway, read from the extension host's environment or from the API provider a CLI reports (`noteCliVerdict` → `noteCliApiProvider`, which sets one flag for the whole extension). A profile that routes through `ANTHROPIC_BASE_URL`, as every template here does, is none of those; one that set `CLAUDE_CODE_USE_BEDROCK` would hide the rows in every tab once its CLI reported in, because the flag is the extension's and not the tab's. The ids and the Settings sort order are unchanged, and *Sign in to ChatGPT…* is registered on its own either way. The CLI settings schema holds at 172 top-level keys (258 counting every nested one) and `$comment` moved `2026-09-25T01:29:52.701Z` → `2026-09-28T02:28:48.814Z`; the `ultracode` description in `extension.js` drops its effort requirement ("xhigh effort plus standing dynamic-workflow orchestration" → "standing dynamic-workflow orchestration at any effort level"). The new strings in `extension.js` are a lost-tab recovery for an extension-host restart — a tab left unresponsive is replaced ("reopened as new", "revived meanwhile"), and the check is skipped when the window was reloaded or "another installed Claude Code build opens these tabs" — plus a diskless-session refusal ("Programs are unavailable in this session; the command was not run.") and descriptions for the cloud credential helpers. A replacement is opened through the ordinary `createPanel`, so #2 attaches it like any other tab. The webview adds plugin diagnostics ("Its hooks couldn't be loaded.", "Reload plugins" and a dozen more), Claude in Chrome connection errors ("Browser extension is not connected", "no browser answered"), the cloud provider names for the account panel, queued-message labels ("You, queued", "Sender not recorded"), and gives the Rewind picker a checking step before its confirmation, which takes its "Rewind to…" title but builds the prompt list #16 filters exactly as before. Every selector the page code matches on is where it was, the hard usage limit still reads "You've hit your" once, the six `banner_<hash>` CSS-module classes are unchanged, `safeguards` holds at 12, `compact_boundary` at eight occurrences and `CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP` at four. 2.1.285 costs no signature: #3's env helper went `bk1(A,H===!0)` → `xp1(_,q===!0)` and its options local `D` → `F`, #2's icon pair stayed `light:G,dark:G` for a third release, and all sixteen signatures matched the shapes they already matched. `extension.js` grew 207,620 bytes (3,112,091 → 3,319,711) and the webview 88,180 (5,417,853 → 5,506,033). `contributes.commands` holds at 31, VS Code settings at 21 and webview actions at 33, the Model section's sort order is 2.1.284's six ids with one hit, and the seven `b3({binaryInfo,subcommand})` subcommands are the same seven. What did break is something no signature covers: the agent map's *Open transcript*. The session method went from `async getSubagentTranscript($)`, resolving to the message array, to `async getSubagentTranscript($,J)`, which passes a cursor (`after: {count, uuid}` of the last frame already drawn) and resolves to `{frames, from?}`; the dialog destructures that, so the page's array reached it as `frames: undefined` and the card stayed on "Loading…". The page now reads the shape off the stock method — its source spells `frames:` from 2.1.285 on and not before — and answers in it (see "The agent map is one Map on the session"). Entries built from `Agent`/`Task` calls gain `model` (the call's own), `resultAt`, `servedModel`/`servedModelAt` and `textRemoved`, and the card's model segment is now the served model when it is a Claude one, else the entry's `model`, else the call's; a delegated run sets none of them, so its card reads as it did. The page cap behind #14 was rewritten: it still returns everything up to 600 messages, then budgets tool rows and the rest separately (a hundred recent rows protected, ten of them harder), keeps teleported rows and grouped calls together, and returns early a second time when nothing is over budget; #14 lifts the first return exactly as before. The transcript reader in front of #12 now resolves to `{entries, delivered}` instead of the bare list, and the caller hands `entries` to the walk and adds after it the queued commands that trail the chosen leaf (`attachment` lines of type `queued_command`); the walk's head and its relink loop are unchanged, and that trailing pass reads the lines as they are on disk, not the map #12 stitches. Two launch changes touch the provider switch, which closes the channel and calls `conn.launchClaude(channelId, resume, cwd, permissionMode, thinkingLevel)`. `launch_claude` loses `refuseIfHeldElsewhere` and gains `waitForHolderToLetGo` and `openedHereAnyway`, and the held-elsewhere check now runs on every launch that resumes, not only on one that asked for it: it first waits up to 10 s while the window's own CLI may still hold the session — which is exactly the CLI the switch has just closed — then up to 2 s for another process, and an own CLI still busy after that is launched over rather than asked about, so a switch waits for its old process to let go instead of racing it. And `spawnClaude`'s pre-spawn callback can now cancel: when the channel was closed or replaced while the launch waited, it returns `false` and the spawn throws "The launch was closed or replaced before its CLI process started" instead of starting a CLI only to tear it down. #3's `envFor` runs just before that check, and everything it does is safe to throw away: the resume guard only reads the disk, and the foreign-id strip is idempotent. The CLI settings schema gains one top-level key, 172 → 173 (258 → 259 counting every nested one), and `$comment` moved `2026-09-28T02:28:48.814Z` → `2026-09-29T01:37:45.784Z`. The key is the one overlap in this release: `allowedProviders`, read from managed settings only, lists the providers a machine may use (`anthropic`, `customEndpoint`, `bedrock`, `vertex`, `foundry`, `anthropicAws`, `mantle`, `gateway`) and refuses a session on any other at startup, at login and at its next request. Every profile that sets `ANTHROPIC_BASE_URL` is `customEndpoint`, admitted only for the address the same managed source pins in its `env`; nothing in this project writes managed settings, and none of it is enforced in the patched files. The webview also learns to name a failed resume: the error text is classified ("No conversation found with session ID:" → `not_found`, "Failed to resume session" → `load_failed`) and a banner offers "Start a new conversation" — the case `envFor` already turns into a fresh start before the CLI sees it, by dropping a `resume` whose transcript is not on disk. The rest of the webview's new strings are the plugin manager's errors, a notice for a tab whose extension host restarted under it ("Claude Code stopped responding in this tab"), the answers to a question the model asked ("The user answered:"), and a coordinator's messages to its subagents ("Your directive:"). `extension.js` adds a Windows file backend for held directories ("another program holds the file", online-only files skipped), `z.compile` and its errors, the sandbox settings' descriptions, and a check on a `.git` link that points outside the repository — whose `"elsewhere"` verdict is the first stock use of the word the auto-repatch test had used to recognise a foreign hook, so that test now matches the hook's whole path. The environment variables it knows by name gain nine and lose six, none of them one `envFor` sets or strips; three of the new ones join the model-selection list (`CLAUDE_CODE_3P_SEEDED_SONNET_DEFAULT`, `CLAUDE_CODE_3P_SEEDED_OPUS_DEFAULT`, `CLAUDE_CODE_3P_PROBE_WROTE_HAIKU_DEFAULT`). The SDK reader in `extension.js` keeps a turn's error text across the model-less turns that follow it and clears it on a `compact_boundary` — the ninth occurrence, seven in `extension.js` and two in the webview. Every selector the page code matches on is where it was, the hard usage limit still reads "You've hit your" once, the six `banner_<hash>` CSS-module classes are unchanged, `safeguards` holds at 12 and `CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP` at four. 2.1.286 costs one signature, and not to a rename: #3's assigned env stopped being the helper's return value and became an object literal spreading it together with a new 15th `spawnClaude` parameter (`F.env=xp1(_,q===!0)` → `O.env={...Wl1(P,q===!0),...N}`), so the env half is matched as a one-level object literal or the older identifier/call, whichever the release has; the options local moved `F` → `O`, the binary `A` → `_` and the args `O` → `x`, #2's icon pair stayed `light:G,dark:G` for a fourth release, and the other fifteen signatures matched the shapes they already matched. Between the two win32-x64 packages, `extension.js` grew 42,444 bytes and the webview 29,140. The settings schema is 2.1.285's exactly but for its generation timestamp, and `package.json` differs only in its version string. 2.1.287 costs nothing either, and this time there is not even a rename worth the table above beyond `Wl1` → `_d1`: all twenty-one anchors matched the shapes they already matched, and the code around every one of them is the same string 2.1.286 carried once the minifier's names are blanked out — checked around #1, #2, #3, #5 and the webview's session-list, search, model-section, login and history anchors. What it adds is elsewhere. The host exposes `backgroundTasks` on the session's control object and the page gains a **move to background** action for a running task with a per-session switch it can be turned off with ("Background tasks are disabled in this session.", "Failed to move a task to the background"); the plugin marketplace gains an add path in the editor (`addMarketplace`, "Added marketplace: ${…}", "Marketplace ${…} is already added as …") with its own validation for a source that is not a repository, a URL or a file; and the classification of a permission request whose stream died moves out of the page and into the host — `Tool permission request failed` and `Tool permission stream closed before response received` are now an error-signature list beside `HE4=["stream-closed"]` in `extension.js`, where 2.1.286 matched them in the webview, over a `canUseTool:Q,onUserDialog:V` that did not move. Between the two win32-x64 packages, `extension.js` grew 27,334 bytes and the webview 14,770; `webview/index.css` grew 1,184 and keeps its six `banner_<hash>` classes; the settings schema holds at 2,251 keys with one plugin `path` description reworded and a new generation timestamp; `package.json` differs only in its version string, so no command and no setting was added. Auto mode is where 2.1.286 left it — `safeguard` 1, `autoModeUnavailable` 6, `CLAUDE_CODE_AUTO_MODE_SERVER` 2 and the page's 12 `safeguard` mentions — as is the usage-limit selector ("You've hit your", once). 2.1.288 costs nothing either: all twenty-two anchors — the optional `canUseTool` wrapper included — matched as written, and the code around them differs only in minifier names (`canUseTool:Q,onUserDialog:V` → `Q,q`; #3's spread `q` → `U`, the one worth the table above; #6, #11, #12, #13 and #20 the same kind of shuffle). Between the two win32-x64 packages, `extension.js` grew 3,725 bytes and the webview 571; `webview/index.css` is byte-for-byte 2.1.287's. The settings schema gains exactly one key — a per-model `autoCompactWindow` (100,000–1,000,000 tokens, or `"auto"`) that `/autocompact` saves and that replaces the top-level window within one settings file — and `package.json` differs only in its version string. The page rewords the coordinator card ("Activity in the bound conversation, not a new message from a person and never approval for a pending prompt:" where 2.1.287 read "The coordinator sent a message"), and the MCP server config gains a described `requestTimeout` ("Maximum time to wait for the server to answer a request (milliseconds). Defaults to 60000."). Auto mode is where 2.1.287 left it — `safeguard` 1 in the host and 12 in the page, `autoModeUnavailable` 6 — as is the usage-limit selector ("You've hit your", once) and the icon pair, `light:G,dark:G` for a fifth release. 2.1.289 takes all twenty-two current hooks unchanged: an isolated apply of the working runtime against pristine win32-x64 backups writes seven hooks into `extension.js` and fifteen into `webview/index.js`, reports `ccx-result: patched`, and both outputs pass `node --check`. The pristine host grows 200 bytes (3,421,273 → 3,421,473); the pristine webview stays at 5,551,844 bytes, and its stylesheet is byte-for-byte unchanged. These sizes are the untouched `.ccx-orig` files, not the already patched installed files. The extension manifest is unchanged except for its version and installation metadata; the CLI settings schema is unchanged except for its generation timestamp. No new command or settings-schema overlap was found; this does not establish that the CLI binary has no new functionality. Compatibility is recorded in `verifiedAgainst`, and the extension version is 2.1.289. 2.1.291 takes all twenty-two current hooks unchanged: a fresh apply against the pristine win32-x64 bundle writes seven hooks into `extension.js` and fifteen into `webview/index.js`, and both outputs pass `node --check`. Compared with 2.1.289, the untouched host grows 51,332 bytes (3,421,473 → 3,472,805), and the webview grows 17,567 (5,551,844 → 5,569,411). The manifest changes two existing settings: `claudeCode.showMessageTimestamps` defaults to `true` instead of `false`, and `claudeCode.continueAfterReload` explicitly covers extension-host restarts as well as window reloads. The timestamps overlap is already resolved: Vannevar removed its own timestamp rendering after 2.1.284 and relies on the stock feature. New webview strings describe plugin command/download consent, marketplace-source conflicts, update and uninstall restrictions, and resumed or unanswered messages after an extension-host restart. None of those features replaces per-tab provider switching or the window-owned channel relay. This comparison covers the extension bundles and manifest, not every change in the native CLI binary. 2.1.292 takes all twenty-two current hooks unchanged: an isolated apply against the pristine win32-x64 bundle writes seven hooks into `extension.js` and fifteen into `webview/index.js`, and both outputs pass `node --check`. Compared with 2.1.291, the untouched host grows 4,858 bytes (3,472,805 → 3,477,663), while the webview shrinks 2,401 (5,569,411 → 5,567,010); its stylesheet is byte-for-byte unchanged at 436,408 bytes. The manifest differs only in its version and installation metadata, and the CLI settings schema differs only in its generation timestamp (`2026-10-06T02:27:07.457Z` → `2026-10-06T05:27:59.644Z`). The webview removes the Fable 5 launch notice's temporary plan-inclusion wording, including "Included in your plan limits"; `account-usage` remains at three occurrences, `safeguards` at twelve, `compact_boundary` at two and `getSubagentTranscript` at four in the webview. 2.1.293 takes all twenty-two current hooks unchanged: an isolated apply against the pristine win32-x64 bundle writes seven hooks into `extension.js` and fifteen into `webview/index.js`, and both outputs pass `node --check`. Compared with 2.1.292, the untouched host grows 3,162 bytes (3,477,663 → 3,480,825), the webview grows 450 (5,567,010 → 5,567,460), and the stylesheet remains 436,408 bytes. The manifest remains at 31 commands and 21 settings; the 3,604-key CLI settings schema adds no keys and changes only the `syncClaudeAiSkills` sync-frequency description. The native CLI adds first-party agent/task functionality: named spawned agents addressed via `SendMessage`, cloud sessions and scheduled/background tasks. This broadly overlaps with Vannevar's delegated-agent MCP feature, but is not a direct replacement: Claude's native tasks use the first-party Anthropic provider, while Vannevar delegates to other providers. This is a targeted native-string comparison, not an exhaustive binary audit. 2.1.294 takes all twenty-two hooks unchanged: an isolated apply against the pristine win32-x64 bundle writes seven hooks into `extension.js` and fifteen into `webview/index.js`, and both outputs pass `node --check`. Compared with 2.1.293, the JavaScript bundle byte sizes remain 3,480,825 and 5,567,460; the stylesheet remains 436,408 bytes. The manifest still has 31 commands and 21 settings, and the 3,604-key CLI settings schema is unchanged apart from `$comment` (`2026-10-07T06:39:27.474Z` → `2026-10-08T02:44:07.366Z`). The native CLI binary remains 256,155,808 bytes; its changed agent-related strings concern agent/skill hook parsing and remote-agent metadata cleanup. The first-party Agent/Task and cloud/scheduled-task functionality from 2.1.293 remains adjacent to, but does not replace, Vannevar's cross-provider delegation. This is a targeted string comparison, not an exhaustive binary audit. Everything below comes from the bundle itself: line numbers refer to a formatted `extension.js` (`prettier 3.x --parser babel`, 143,324 lines), signatures to the minified original. Minified identifiers are renamed on nearly every release — they are quoted to make a spot findable, not as stable names.

Claude Code 2.1.312 takes the current hooks: a clean apply against pristine win32-x64 copies writes ten hooks into `extension.js` and eighteen into `webview/index.js`, and both outputs pass `node --check`. Compared with 2.1.296, the untouched host grows 192,590 bytes (3,492,946 → 3,685,536), the webview grows 467,174 (5,562,015 → 6,029,189), and `webview/index.css` grows 35,186 (435,918 → 471,104). The manifest stays at 31 commands and adds `claudeCode.attachSelection`; it attaches the current selection and does not replace any Vannevar feature. The settings schema grows from 174 to 180 top-level keys (`attributionProject`, `attributionProjectPolicy`, `sshHostCommands`, `skipAutoPermissionPrompt`, `useAutoModeDuringPlan`, `autoMode`) and moves its generation timestamp to `2026-10-27T16:56:58.031Z`. In `extension.js` the session options are now one object literal handed to the constructor, so the env hook rides on its `resume:` property; the composer model pill gains an `ultracode` prop, and the native launch is wrapped in `.finally(...)` before `.query(`. The native CLI is 38,200,832 bytes larger; this is a targeted string comparison, not an exhaustive binary audit.

## Package contents

| File | Size | What it is |
|---|---:|---|
| `resources/native-binary/claude.exe` | 304 MB | the CLI itself — bun standalone + Authenticode |
| `webview/index.js` | 4.7 MB | UI: React 18.3.1, marked, parts of monaco |
| `extension.js` | 2.7 MB | the extension host (bun bundle) |
| `webview/index.css` | 378 KB | UI styles |
| `resources/audio-capture/*/audio-capture.node` | 498 KB | native module for dictation |

## Provider model selection

The injected page owns the Switch model action and the composer model button. Both open one picker
which asks the host for the active profile's catalog. `runtime/model-catalog.js` resolves configured
adapter upstreams, performs authenticated discovery, follows pagination, and normalizes model IDs and
supported pricing data. Profiles whose base URL points at the bundled adapter query its
`GET /<upstream>/models` route: the adapter uses the same configured credentials, headers and ChatGPT
OAuth authorization as inference, asks the provider's models endpoint (Codex with its required
`client_version` query, keeping visible subscription entries in priority order), and returns the
normalized catalog. Placeholder API keys are reported without a provider request. The adapter is
spawned with loopback in `NO_PROXY` so a local upstream is reachable through an environment proxy.
Credentials never travel to the page. Authenticated fetches reject redirects;
responses are cached briefly by a digest of profile, environment and adapter configuration. Request
sequence and profile checks prevent an old response from repainting a different provider's picker.
The native subscription retains the CLI catalog as its data source, not its old picker UI.

`runtime/model-preferences.js` stores pinned IDs and an optional default in
`~/.claude/vannevar/model-preferences.json`, keyed by profile, plus explicit session selections under
a reserved `_sessions` map. Mutations reload the latest state and replace the file atomically. Corrupt
state can be displayed as empty but is not silently overwritten. The store is loaded lazily, so profiles
without preferences need no file access beyond existence. Session selections record the profile that
chose them, so a model selected for one provider cannot become the active model of another provider.
Launch options always carry the explicit model when one is available: an explicit provider switch uses
the profile default, an ordinary resume restores that session's recorded selection or the profile
default, and a profile with no user default falls back to its configured model. This overrides the
CLI's global selected model setting for the launched session. Launch records distinguish a switch from
an ordinary resume. Editing the default is not a request to change a running session's model.

The page passes an exact model ID to the session's native `setModel` and requires its confirmation.
Replaced sessions reject selection; a running session can switch models through the native setter. Pins and defaults use a separate host message and do
not call the model setter. Discovery failures preserve configured models and manual ID entry; saved
IDs absent from the current catalog remain visible with an explicit notice. Pricing is displayed only
with known currency and units: explicit per-million values are used as given, OpenRouter-style
`prompt`/`completion` per-token values (including gateways such as Kilo) are converted to USD per
million, and explicit per-million USD fields (including TokenHarbor's `*_usd_per_1m` schema) are read
directly. Unknown rates are omitted, while explicit zero prices remain visible.

## Two activation paths

`activate()` (`thr`, line 142918) brings up two independent things:

1. **Native UI** — the webview/session manager (class `rZ`, line 139511): providers `claudeVSCodeSidebar`, `…SidebarSecondary`, `claudeVSCodeSessionsList`, the `claudeVSCodePanel` panel, 23 contributed commands, a status bar item, and the `_claude_vscode_fs_left/right/readonly` FS providers used for diffs.
2. **IDE MCP server** (tool registration `zNe`, line 142549; listener `BNe`, line 142827 — lines 142549–142861) — what a terminal-launched CLI talks to: HTTP+WebSocket on `127.0.0.1`, authorization via the `x-claude-code-ide-authorization` header (a random UUID), a lock file and the `CLAUDE_CODE_SSE_PORT` handoff.

MCP server tools: `openDiff`, `getDiagnostics`, `close_tab`, `closeAllDiffTabs`, `openFile`, `getOpenEditors`, `getWorkspaceFolders`, `getCurrentSelection`, `getLatestSelection`, `checkDocumentDirty`, `saveDocument`, `executeCode` (Jupyter). Notifications: `diagnostics_changed`, `log_event`.

## How Claude is launched

The extension embeds **Claude Agent SDK 0.3.232** (the same version published on npm as `@anthropic-ai/claude-agent-sdk`) and calls `query()` with a transport pointing at `claude.exe`:

```
--output-format stream-json --verbose --input-format stream-json
```

`spawnClaude` (line 138141, in class `fs` at line 137881) assembles the options:

- `systemPrompt: { type: "preset", preset: "claude_code", append: … }`
- `settingSources: ["user", "project", "local"]`
- `enableFileCheckpointing: true`
- hooks: `PreToolUse` — `Edit|Write|MultiEdit` (baseline snapshot) and `Edit|Write|Read` (autosave); `PostToolUse` — diagnostics collection
- `extraArgs: { debug, debug-to-stderr, enable-auth-status, no-chrome, replay-user-messages }`
- env: `CLAUDE_CODE_ENTRYPOINT=claude-vscode`, `MCP_CONNECTION_NONBLOCKING=true`, `CLAUDE_CODE_ENABLE_TASKS=0`

The environment comes from `Dm()` (line 139477): `process.env` plus the `claudeCode.environmentVariables` setting. **It is frozen at spawn time** — a provider cannot be swapped inside a live process, the channel has to restart.

The host's own network children read the same setting: the local provider adapter and the channel relay are spawned from the extension host, whose `process.env` the setting is not part of, so `editorEnv()` in `runtime/host.js` merges it for them. The relay uses `process.env` plus editor settings; the adapter also takes defaults from `~/.claude/vannevar/proxy.json`'s `env`.

For the editor-launched adapter, precedence is `process.env < proxy.json.env < claudeCode.environmentVariables < ELECTRON_RUN_AS_NODE=1`. Settings are read through the editor API, not a hard-coded settings-file path; entries are `{ name, value }`, null values become empty strings, and the merge does not mutate the extension host's environment. The MCP server already inherits the CLI's effective environment, including editor settings, and preserves that environment over adapter defaults.

Both ChatGPT entry points, the command palette and the Settings menu row, use `runtime/chatgpt-signin.js`. It merges `proxy.json.env` defaults and editor settings with the same precedence as the editor-launched adapter, then starts `login-chatgpt.mjs` with `--use-env-proxy`. Replacing runtime files requires reloading open editor windows to discard loaded modules; changing environment settings requires a new login or adapter process. An open adapter port is reused, so an editor reload does not replace a running detached adapter.

The assignment, minified, is injection point #3 (line 138215 formatted):

```js
f.pathToClaudeCodeExecutable=m,f.executableArgs=g,f.env=v;
```

Every identifier there is a minified local, and the minifier reshuffles them release to release; assignments observed through 2.1.294:

| Release | Assignment | Terminator |
|---|---|---|
| 2.1.220 | `f.env=w,g)` | `,<nodePath>)` |
| 2.1.221–2.1.223 | `f.env=x,_)` | `,<nodePath>)` |
| 2.1.224 | `f.env=b,g)` | `,<nodePath>)` |
| 2.1.226 | `f.env=x,g)` | `,<nodePath>)` |
| 2.1.227 | `f.env=b;` | `;` |
| 2.1.228 | `f.env=v;` | `;` |
| 2.1.229 | `f.env=v;` | `;` |
| 2.1.231–2.1.235 | `f.env=v;` | `;` |
| 2.1.238–2.1.241 | `h.env=y;` | `;` |
| 2.1.245 | `q.env=Z;` | `;` |
| 2.1.246 | `N.env=D;` | `;` |
| 2.1.247–2.1.250 | `N.env=F;` | `;` |
| 2.1.251–2.1.252 | `N.env=D;` | `;` |
| 2.1.257–2.1.258 | `N.env=L;` | `;` |
| 2.1.259 | `N.env=F;` | `;` |
| 2.1.265–2.1.266 | `N.env=M;` | `;` |
| 2.1.267 | `O.env=R;` | `;` |
| 2.1.268–2.1.273 | `Z.env=R;` | `;` |
| 2.1.274 | `M.env=Ba$(E,H===!0);` | `;` |
| 2.1.276 | `M.env=ye$(E,H===!0);` | `;` |
| 2.1.278 | `O.env=E$4(E,H===!0);` | `;` |
| 2.1.280 | `M.env=N44(I,H===!0);` | `;` |
| 2.1.282 | `L.env=aS$(R,H===!0);` | `;` |
| 2.1.283 | `M.env=Ib$(v,U===!0);` | `;` |
| 2.1.284 | `D.env=bk1(A,H===!0);` | `;` |
| 2.1.285 | `F.env=xp1(_,q===!0);` | `;` |
| 2.1.286 | `O.env={...Wl1(P,q===!0),...N};` | `;` |
| 2.1.287 | `O.env={..._d1(P,q===!0),...N};` | `;` |
| 2.1.288 | `O.env={..._d1(P,U===!0),...N};` | `;` |
| 2.1.289 | `O.env={...Rd1(P,q===!0),...N};` | `;` |
| 2.1.291 | `O.env={...sn1(I,H===!0),...N};` | `;` |
| 2.1.292 | `j.env={...No1(I,H===!0),...M};` | `;` |
| 2.1.293–2.1.294 | `j.env={...Lo1(I,H===!0),...N};` | `;` |
| 2.1.296 | `O.env={...to1(I,B===!0),...N};` | `;` |
| 2.1.312 | `pathToClaudeCodeExecutable:Cf,env:$5,forkSession:a,…,resume:iH,resumeSessionAt:` | — |

2.1.227 is the one that changed the **shape**, not just the names. Up to 2.1.226 the three assignments were the condition of an `if`, with the node path as the last operand of the comma expression:

```js
if(f.pathToClaudeCodeExecutable=m,f.executableArgs=h,f.env=x,g)f.executable=g;
```

`resolveClaudeBinary()` used to fall back to `resources/claude-code/cli.js` run under `process.execPath`, and `nodePath` carried that interpreter. 2.1.227 dropped the fallback — the returned object is now just `{pathToClaudeCodeExecutable, executableArgs, env}` — and the whole `if(…)` wrapper went with it, leaving a bare comma-expression statement. Corroborating counts, 2.1.226 → 2.1.227: `nodePath` 3 → 1, `f.executable=` 1 → 0, `process.execPath` 2 → 0, `"cli.js"` 1 → 0. No behavioural loss on a Windows install: neither version ships `resources/claude-code/`, so that branch never fired.

A literal signature breaks on almost every update, and a structural one that assumes the `if` breaks here. Capturing the terminator whole and re-emitting it verbatim covers both shapes:

```js
/(\w+)\.pathToClaudeCodeExecutable=(\w+),\1\.executableArgs=(\w+),\1\.env=(\w+)(,\w+\)|;)/
```

One match in every release from 2.1.220 to 2.1.227. The terminator must stay *inside* the capture and be echoed unchanged — a character class like `[,;]` would match all seven too, but re-emitting only `;` would swallow the `g)` on the older bundles and produce an unbalanced `if(`.

The env half is the one capture whose *shape* has now moved twice. 2.1.274 made it a helper call (`M.env=Ba$(E,H===!0)`) rather than a bare local, and 2.1.286 spread that call into an object literal beside the new 15th `spawnClaude` parameter (`O.env={...Wl1(P,q===!0),...N}`). The signature therefore takes either `\{[^{}]*\}` or `[\w$]+(?:\([^()]*\))?`, so the 2.1.227–2.1.285 releases still match on the shorter branch and 2.1.286 on the longer. It is the whole matched span that is re-emitted inside `envFor(...)`, not a rebuilt expression: `envFor` strips the managed keys from whatever object it is handed and its profile wins over the stock `...N` that is spread last.

The back-reference pins all three assignments to the same options object, and the resume session id is read back off that object (`resume:t` in the literal) rather than from the `spawnClaude` parameter, which is renamed just as often.

## The webview ↔ host protocol

Request/response with a `channelId`; dispatch lives in `processRequest` on the base class `lL` (line 127031, `processRequest` at 128070) with roughly 90 message types, and the session class `fs` overrides it (line 138069) for the handful it handles itself. The host sends `{type:"from-extension", message}` to the UI; the process stream arrives as `{type:"io_message", channelId, message, done}`.

Messages from the webview that matter to a patcher:

| Message | Carries | Used for |
|---|---|---|
| `launch_claude` | `channelId, cwd, resume, permissionMode, thinkingLevel` | intercepted right before the spawn to inject the profile |
| `close_channel` | `channelId` | clean process shutdown before a restart |
| `request.update_session_state` | `sessionId, state, title` | a **weak** hint of the tab's session — see below |
| `request.rename_tab` | `title, hasPendingPermissions, hasUnseenCompletion` | overwrites the tab title and icon |

### Two sources of the session id, and only one is safe to resume

The id a tab is *really* on is announced by the CLI itself: `system/init` in the `io_message` stream carries `session_id`, and `host.js` reads it by wrapping `webview.postMessage`. That is the **strong** source: the CLI has written that session, so it can be bound to a profile and handed back as `--resume`.

`update_session_state` also carries a `sessionId`, and it arrives earlier — but it is a **weak** source, for two reasons. It is emitted once more for the session that just *stopped* being active, so it can name a neighbouring tab. And on a tab that has not sent anything yet the page already holds a provisional id per channel: the CLI has written nothing under it, and resuming it is answered with `No conversation found with session ID …`. That was a real failure (2.1.233, five phantom `codex` bindings in `bindings.json`, all born this way): the host already refused to *bind* on a weak id, but it still echoed it in `ccx:state`, the page adopted it as `state.sessionId`, and `ccx:apply` handed it straight back as the id to resume.

So a weak id is kept on the host only — it still resolves the profile and the models — and never travels to the page: `stateFor` sends `sessionId: null` while `__ccxSessionWeak` is set, and `restartChannel` in the page resumes only from what the channel itself announced or was launched with, never from `state.sessionId`. A switch on a tab with nothing said in it therefore restarts **fresh** (the toast says so), and the first `system/init` binds the real session to the profile that was chosen. Nothing is lost, because there was nothing to keep.

**And even the strong source is early.** `system/init` proves the CLI *minted* the id, not that it *wrote* it: the transcript `<projects>/<slug>/<sessionId>.jsonl` appears on the first user turn. A session that is launched and dies before anyone types leaves an announced id and no file — and the extension's own `launchClaude()` passes `this.sessionId.value` on every relaunch of that tab, so from then on every restart repeats `--resume=<id>` → "No conversation found". Seven ids in the log had been launched that way (five of them from the weak path above, two from this one). Neither signal can decide this; the disk can. So `envFor` gets the options object as a third argument (injection point #3 now reads `envFor(env, opts.resume, opts)`) and clears `opts.resume` unless the transcript exists — the SDK builds `--resume=${w}` from that field after the assignment has run, so the spawn simply starts fresh. The check scans every project folder, because the id is unique and the slug is not ours to reconstruct.

## Traps found while patching

### `rename_tab` overwrites the icon

The handler (line 138094) **unconditionally** rewrites both title and icon:

```js
this.panelTab.title = e.request.title;
let r;
if (e.request.hasPendingPermissions) r = "claude-logo-pending.svg";
else if (e.request.hasUnseenCompletion) r = "claude-logo-done.svg";
else r = "claude-logo.svg";
this.panelTab.iconPath = ge.Uri.file(On.join(this.context.extensionPath, "resources", r));
```

It fires on every title change, so an icon set once gets wiped. The fix is to intercept the `iconPath` setter on the panel object and substitute all three stock logos — letting `claude-logo-done.svg` through would replace the provider icon with the stock one the moment a message arrives.

The two indicator variants are just the logo with a hole punched in the corner and a dot dropped into it (`cx=19.5 cy=4.5`, hole `r=6.5`, dot `r=4.5`, `#D97757` for done and `#3B82F6` for pending). The hook repeats that geometry over the profile icon and caches the result in `~/.claude/vannevar/icons/badged/<profile>-<state>.svg`, so the brand and the indicator both survive. The profile icon is embedded as a `data:` URI rather than referenced by path: a tab icon is painted as a CSS background, and an SVG in that mode may not load external resources.

The state the extension last asked for is remembered on the panel (`__ccxIconState`), because `decorate()` also repaints the icon on profile changes and would otherwise reset the indicator.

The hook is installed at the first `iconPath` assignment in `setupPanel` (line 139865) — injection point #2. It carries the same minified-name problem as #3, and 2.1.226 is where it bit: `light:a,dark:a` became `light:s,dark:s` and the literal signature stopped matching. The structural form anchors on the shape and on the `.webview.options=` that always follows, which is also what keeps the panel variable available — the injected call needs that one name:

```js
/(\w+)\.iconPath=\{light:(\w+),dark:\2\},(\1\.webview\.options=)/
```

### An existing session's panel cannot be reopened

`createPanel` (line 139803):

```js
createPanel(e, t, r) {
    if (e) {                              // e = sessionId
        let a = this.sessionPanels.get(e);
        if (a) {
            if ((a.reveal(), t))          // t = a prompt to seed — silently dropped
                It.window.showInformationMessage(
                    "Session is already open. Your prompt was not applied — enter it manually.",
                );
            return { startedInNewColumn: !1 };   // does NOT create a new panel
        }
    }
```

So `claude-vscode.editor.open` with a live `sessionId` only reveals the existing panel, and any prompt handed to it is dropped with a notice. The panel's `onDidDispose` (line 139941) does drop the entry from `sessionPanels`, so a *closed* session reopens cleanly — but there is no path that gives you a second panel on a session that is still open. The working approach for a provider switch is to restart the channel, not the panel.

### Channel shutdown is asynchronous

`close_channel` does not complete instantly: roughly 0.5 s pass between "Closing Claude on channel" and the channel actually being freed. Sending `launch_claude` on a timer before that returns `Channel already exists`, after which the host finishes killing the channel and the tab is left without a process (`Channel not found for io_message`). The trigger must be the **incoming** `close_channel`, not a timeout.

### Window-owned channel plugin tools

The active relay is the plugin's MCP client. Sessions reach it through `channel_tools` (the original
`tools/list` schemas) and `channel_call` (an advertised `tools/call` name and arguments). The atomic
outbox/result protocol carries these operations alongside legacy `channel_send` requests. Generic
calls preserve MCP content and `isError`; discovery follows pagination, and unknown names are refused
before invocation. The plugin remains responsible for chat allowlists and file restrictions.

`channel_send` forwards `files` and `format` to `reply`, alongside text and optional threading. Inbound
attachment type, size, MIME, filename and file ID survive the relay/host/webview path as escaped
channel attributes. Photos carry their downloaded path; other attachments are downloaded on demand
through the advertised plugin tool. Neither downloading voice nor delivery implies transcription.
The host tracks in-flight outbox files so polling cannot dispatch a pending call twice.

The SDK channel-enable path below describes the older session-owned integration, not the current
window-owned relay. The current path does not require CLI channel feature gates.

### `--channels` cannot be reached from the spawn options, so a channel is started at runtime instead

Plugin channels — the Telegram bridge, whose terminal launch line is `--channels
plugin:telegram@claude-plugins-official` — look like a spawn flag, and the SDK even has an option for
one. The argv builder inside `extension.js` reads it:

```js
if(this.options.channels&&this.options.channels.length>0)for(let Q1 of this.options.channels)rA1(a,"channels",Q1)
```

but the object it reads is not the one the extension hands the SDK. The Query class rebuilds the
transport's options from a literal that names every field it forwards —

```js
let N61=new kS1({abortController:N,additionalDirectories:M,projectConfigRoot:F,agent:j,betas:x,cwd:R,debug:P,debugFile:I,
  executable:f,executableArgs:p,extraArgs:G61?{...r,workload:G61}:r,pathToClaudeCodeExecutable:NC,env:a6,forkSession:m,…})
```

— and `channels` is not among them, so the flag can never leave the panel however the spawn options are
written. That is also why `extraArgs:{channels:"…"}` is not the answer: it does reach the argv builder
(`for(let[Q1,Y1]of Object.entries(h))…rA1(a,Q1,Y1)`, and `rA1` emits `--<key> <value>`), but it is fixed
at spawn, and it would be the only thing in this project that has to be decided before the user asks for
it.

The runtime path is the one Remote Control takes, and it is the same shape of feature: a connection
opened on a session that is already running. The SDK's query object carries

```js
async enableChannel($){return $8("sdk_mcp_enable_channel",async()=>{await this.request({subtype:"channel_enable",serverName:$})})}
```

which sends the `channel_enable` control request. The CLI resolves the server's `pluginSource` from it —
"server `<x>` is not plugin-sourced; channel_enable requires a marketplace plugin" is its refusal for a
plain MCP server — then applies the organization's policy: `channelsEnabled` in managed settings, and
`allowedChannelPlugins` as the allowlist. The argument is an **MCP server name**, not the plugin spec:
`telegram` for `plugin:telegram@claude-plugins-official`, which is the plugin's only declared mcpServer
in the catalog. Present in the CLI binary of 2.1.280 through 2.1.286, and `enableChannel` in the SDK of
every one of them; 2.1.281, which never landed here in a verified release, has both too.

That name is not a constant here. Which servers a machine has is `installed_plugins.json` and each
plugin's own `.mcp.json` (or its manifest's `mcpServers`, a map in one shape and a list of names in the
other), read off disk and memoised on the manifest's mtime — so the menu offers whatever is installed
and a second channel plugin costs no code. What a manifest cannot say is whether a server really pushes
channel notifications: the MCP server declares that (`claude/channel`) in its own handshake, which is
why the CLI answers "server did not declare claude/channel capability" for one that does not, and why
the list offers candidates rather than a verified set.

What the host is missing is the session manager, and the only place it and a channel id are in reach
together is the manager's own

```js
channelInitialized($){let J=this.channels.get($);if(!J)return;this.initializedChannelIds.push($);…}
```

— a class method, so the minifier leaves its name alone (like `toggleRemoteControl`, `enableChannel` and
`closeChannel`), called once per channel right after `system/init`, by which time `this.channels.get($)`
already holds the record with the `query` in it. One match in each of 2.1.280–2.1.286. The injected call
hands over `this` and the id; the host keeps the manager and later calls `enableChannel` on the record's
`query` — as a method, never detached, since the request is sent through `this`.

The other half of the join is `webview.__ccxChannelId`, taken from `launch_claude`. Until this, the
extension's channel id was read in exactly one place in `host.js` — a `dlog` — and thrown away; a
relaunch is a new channel with a new id, so the previous record is dropped with it unless another tab
still points at it.

Two things about the answer a row shows. `enableChannel` resolving means the CLI **took** the control
request, not that the bridge behind it is live, so a row says `enabled` and never `connected` — the same
claim the stock Remote Control pill makes only once it has a session URL. And there is no way back: no
`channel_disable` exists in any of these releases, `closeChannel` ends the whole session, so the rows are
start-only and say so.

The status is kept per server, not per tab, because one session can run several channels and each is
started on its own: the record under the channel id holds `{supported, servers: {<server>: {status,
error}}, pending}`. The `pending` list is the one piece of timing here — a click can arrive between the
launch and the manager being handed over, and it is remembered, its row reset from the "starting…" it
was left in, and run by `onChannelReady`. A click on a build where the hook never ran is answered on the
spot instead, since there is nothing to wait for.

This anchor is the one signature in `apply-patch.mjs` declared `optional: true`. It has to be: 2.1.274,
2.1.276 and 2.1.278 are on `verifiedAgainst` and were not installed on the machine this was written on,
so a miss there cannot be distinguished from a release that never had the method — and refusing the whole
patch over a feature a bundle never had would be worse than the feature being off. A miss is still not
silent: `EXPECTATIONS` carries the same regex and prints
`NOTE: extension.js no longer has channelInitialized()` when nothing matched, and the menu reports
itself unavailable rather than doing nothing. `test/auto-repatch.test.mjs` pins both ends — the hook
present in a patched real bundle, and a fixture with the method renamed taking the patch with the note
and no hook.

### Two host-kind lists, and only one of them matters

The CLI layers `~/.claude/settings.json`'s `env` block over the spawn environment and only filters
provider keys for hosts it treats as managed. That gate is `bIc` in the CLI bundle:

```js
bIc = new Set(["claude-desktop", "claude-desktop-3p", "local-agent"]);
function rj() { let e = J.CLAUDE_CODE_ENTRYPOINT; return e !== void 0 && bIc.has(e) }
```

`claude-vscode` is not in it, so nothing is filtered for the VS Code spawn and whatever sits in that
`env` block silently outranks the per-tab profile. `host.js` warns about that on a switch rather than
editing the user's file.

The trap is that the bundle keeps growing *other* entrypoint sets, and three of them now do contain
`claude-vscode`. By 2.1.229 there are four in total, and only the first is the settings filter:

| Set | Members | What it actually gates |
|---|---|---|
| `BLc` (`bIc` in 2.1.228) | desktop, desktop-3p, local-agent | **the settings.json env filter** — no `claude-vscode` |
| `nRs` (`xFa` in 2.1.228) | desktop, local-agent, vscode | delegating OAuth token refresh to the host |
| `AsS` — new in 2.1.229 | vscode, desktop, desktop-3p | deletes `CLAUDE_CODE_ENTRYPOINT` from a child env |
| `t1_` — new in 2.1.229 | vscode | whether disabled models are listed in the picker |

`AsS` is the dangerous lookalike: same three-member shape as `BLc`, two members in common, and it
does include `claude-vscode`. It is a different function entirely. Resolve these by their *use site*,
never by membership — grepping for `claude-desktop` and eyeballing the arrays gives the opposite
answer. Through 2.1.229 the settings filter is still `BLc`, consulted via `wj()`, and still excludes
`claude-vscode`, so the warning stands.

### The CLI does not remap `claude-fable-5` (2.1.232, still in 2.1.252)

Fable shipped as a model but not as a *family* in the two places the CLI remaps a requested model onto
the `ANTHROPIC_DEFAULT_*_MODEL` env vars. In `resources/native-binary/claude.exe`:

```js
function t5p(e){let t=Vw(e)?.family,
  r={opus:X.ANTHROPIC_DEFAULT_OPUS_MODEL,sonnet:X.ANTHROPIC_DEFAULT_SONNET_MODEL,haiku:X.ANTHROPIC_DEFAULT_HAIKU_MODEL},
  n=t!==void 0&&Object.hasOwn(r,t)?r[t]:void 0; …}
function Rci(e){if(e.startsWith("sonnet"))return"sonnet";if(e.startsWith("opus"))return"opus";if(e.startsWith("haiku"))return"haiku";return}
```

Neither `t5p`'s `r` object nor `Rci`'s prefix match knows `fable`, even though the model exists
elsewhere (`latest_per_family:{fable:"claude-fable-5", …}`). So `claude-opus-5` / `claude-sonnet-5` /
`claude-haiku-4-5` remap everywhere, but `claude-fable-5` only remaps through the adapter's
`profileModelRules` — i.e. only for profiles routed through `127.0.0.1:8787` (codex/openai/gemini). Direct
providers (`qwen`, `deepseek`, `glm`, `minimax`) send `claude-fable-5` verbatim and get a 400.

Decision: not worked around — waiting on an upstream fix. Re-check both sites in the CLI bundle on
each version bump; the day `fable:` appears in that `r` object, the direct providers recover it for free.

2.1.246 is where this got easier to check and no closer to fixed. The extension stopped shipping its
own copy of the catalogue entirely — `claude-opus` occurrences in `extension.js` fell 177 → 35, every
`display_name`, `provider_ids`, `knowledge_cutoff` and `effort_cost_index` went to zero, and the CLI
binary is the only place any of it exists now. Both remap sites survived the move unchanged, under
new minified names (`t5p` → `EPn`, and `Rci` is now the `l` beside the family table):

```js
function EPn(e){let t=nP(e)?.family,
  n={opus:V.ANTHROPIC_DEFAULT_OPUS_MODEL,sonnet:V.ANTHROPIC_DEFAULT_SONNET_MODEL,haiku:V.ANTHROPIC_DEFAULT_HAIKU_MODEL}, …}
function R(e){return{sonnet:{envVarPriority:["ANTHROPIC_DEFAULT_SONNET_MODEL"],defaultKey:E},
  opus:{envVarPriority:["ANTHROPIC_DEFAULT_OPUS_MODEL"],defaultKey:e},
  haiku:{envVarPriority:["ANTHROPIC_SMALL_FAST_MODEL","ANTHROPIC_DEFAULT_HAIKU_MODEL"],defaultKey:M}}}
function l(e){if(e.startsWith("sonnet"))return"sonnet";if(e.startsWith("opus"))return"opus";if(e.startsWith("haiku"))return"haiku";return}
```

Still three families in all three places, still no `fable`, even though `ANTHROPIC_DEFAULT_FABLE_MODEL`
has been a recognised settings key since well before this release (58 hits in the 2.1.245 binary) and
`latest_per_family` still names `fable:"claude-fable-5"` right beside the three that do remap. The gap
is in the family tables, not in the catalogue, so the move changes nothing about the workaround status:
direct providers still get `claude-fable-5` verbatim.

Re-checked on the 2.1.247 binary, and again on 2.1.250 (226,715,296 bytes, now read out of the cached
VSIX at `…/CachedExtensionVSIXs/anthropic.claude-code-2.1.250-win32-x64!extension/resources/native-binary/claude.exe`).
Both sites are still there and still three families wide — one
`{opus:<X>.ANTHROPIC_DEFAULT_OPUS_MODEL,sonnet:<X>.…,haiku:<X>.…}` object (one hit in the whole binary) and one
`startsWith` chain, with `startsWith("fable")` at zero hits anywhere in the file:

```js
function ct(e){let t=dc(e)?.family,r={opus:a.ANTHROPIC_DEFAULT_OPUS_MODEL,sonnet:a.ANTHROPIC_DEFAULT_SONNET_MODEL,haiku:a.ANTHROPIC_DEFAULT_HAIKU_MODEL}, …}
function l(e){if(e.startsWith("sonnet"))return"sonnet";if(e.startsWith("opus"))return"opus";if(e.startsWith("haiku"))return"haiku";return}
```

The names moved again (`EPn` → `ct`, `nP` → `dc`, the family object's holder `V` → `a`); the shapes did not.
`latest_per_family` still names `fable:"claude-fable-5"` and `ANTHROPIC_DEFAULT_FABLE_MODEL` is still a
recognised settings key — 34 hits in both 2.1.247 and 2.1.250, down from 58 in 2.1.245, which is the
catalogue move taking dead copies with it rather than the key going away. Nothing to change.

Re-checked again on 2.1.251, this time straight out of the extension folder rather than the VSIX cache — the
binary ships at `resources/native-binary/claude.exe` and is 217,360,032 bytes, 9,355,264 fewer than 2.1.250's.
Both sites survive: the family object still has exactly one hit in the whole binary and the `startsWith` chain
one, both still three families wide, `startsWith("fable")` still at zero hits anywhere in the file. The names
moved again (`ct` → `ut`, `dc` → `Zl`; the family object's holder is still `a`), the shapes did not:

```js
function ut(e){let t=Zl(e)?.family,r={opus:a.ANTHROPIC_DEFAULT_OPUS_MODEL,sonnet:a.ANTHROPIC_DEFAULT_SONNET_MODEL,haiku:a.ANTHROPIC_DEFAULT_HAIKU_MODEL}, …}
function l(e){if(e.startsWith("sonnet"))return"sonnet";if(e.startsWith("opus"))return"opus";if(e.startsWith("haiku"))return"haiku";return}
```

`ANTHROPIC_DEFAULT_FABLE_MODEL` is at 35 hits, one more than 2.1.247 and 2.1.250, and `latest_per_family` still
reads `{fable:"claude-fable-5",opus:"claude-opus-5",sonnet:"claude-sonnet-5",haiku:"claude-haiku-4-5"}`. Nothing
to change.

2.1.252's binary is 217,406,624 bytes, 46,592 more than 2.1.251's, and is the whole of that release — the two
bundles carry nothing but their own version string. Every count that matters is unmoved: `ANTHROPIC_DEFAULT_FABLE_MODEL`
35, `latest_per_family` 5, `ANTHROPIC_DEFAULT_OPUS_MODEL` 55, `ANTHROPIC_BASE_URL` 83, `ANTHROPIC_AUTH_TOKEN` 57,
`startsWith("fable")` still 0. `ut` and `Zl` kept their names — only their neighbours moved (`Dte` → `Mte`, `GP` → `VP`,
`jzt` → `zzt`) — and the family object is still three families wide. Not one human-readable string in the binary changed
(2,569 before and after, no additions, no removals); the only new identifier-shaped tokens are a build hash and
`scratchpadDirectory`, a field appended to the environment block of the system prompt:

```js
function Gue({cwd:e,additionalWorkingDirectories:t}){ … return{workingDirectory:e,isWorktree:…,isGitRepo:r,
  additionalWorkingDirectories:[...t??[]],platform:a.platform,shell:q$e(),osVersion:o,...u&&{scratchpadDirectory:u}}}
function V$e(e){return`Scratchpad directory: ${e} — always use it for temporary files … instead of `/tmp``}
```

It is suppressed for background sessions (`CLAUDE_CODE_SESSION_KIND==="bg"`), and a companion notice —
"The scratchpad directory announced earlier is no longer available; use it no further." — covers it going away
mid-session. Nothing there touches a provider, an endpoint or a credential. Nothing to change.

### The session is not reachable from the context object

Injection point #4 used to hand over only the command registry: `onRegistry(n, b)`. That is enough for
the menu entry, but not for anything that has to *talk to the conversation* — `send()`, `messages`,
`busy` and `lastServedModel` all live on the session, which is a different class (`MX`) from the
context object the registry hangs off (`t_e`). Enumerating `t_e` settles it: forty-odd members,
`forkConversation` and `renameTab` among them, and nothing session-shaped at all. So `ctx.activeSession`
— the obvious-looking read — is permanently `undefined`, and anything gated on it silently does nothing.
That is exactly how the compaction offer shipped broken: `canCompact()` returned false every time, so
the switch never asked, and the `lastServedModel` reset was dead on arrival for the same reason.

Both objects are in scope at the registration, so the signature became structural and passes the
session too:

```js
/let ([\w$]+)=([\w$]+)\.modelSelection\.value,([\w$]+)=[\w$]+\(\2\.claudeConfig\.value\),([\w$]+)=[\w$]+\([^;]*?,\2\.lastServedModel\.value,\3\);([\w$]+)\.commandRegistry\.registerAction\(\{id:"model",label:"Switch model…",description:"Change the AI model",trailingComponent:\4\?([\w$]+)\("span"/
```

The three reads in front are what pin the capture to the session rather than to whatever else the
minifier happens to call `t`, and the back-references keep all three on one object. One match in
2.1.227–2.1.241, always `session=t, ctx=n`.

The first argument to the label helper is `[^;]*?` rather than a back-reference because 2.1.266 put an
expression there: the selection is now resolved through the config — `N_(cfg,sel)?.value??sel` — before
the label is built. That argument is not captured and not re-emitted, so nothing depended on its
spelling; the signature simply named it, and stopped matching when it grew. A minified expression
cannot contain a `;`, so the lazy run cannot overshoot the `);` that ends the statement.

Two halves of it stayed name-shaped for six releases, and 2.1.239 collected on both. The helper
calls were spelled `\w+`, and 2.1.239 renamed the `claudeConfig` one to `$b` — so the signature fell to
zero hits over a name it was not even capturing, the identifier-class trap the content-search points
below document at length. And the jsx factory went into the *replacement* as a bare `b`. That one has
never been renamed, but it is the worse of the two failure modes: a broken signature stops the
patcher with a hit count, while a stale `b` patches cleanly and throws a ReferenceError the moment
the composer renders. It is now captured off the `trailingComponent:` expression three literal
strings further into the same registration — `label:"Switch model…"`, `description:"Change the AI
model"`, then `trailingComponent:<label>?<jsx>("span"` — which is the most stable anchor available
without leaving the statement.

A DOM-level test cannot catch a mismatch here on its own — a fake context object carrying an
`activeSession` field passes while the real one has none, which is precisely how this got through the
first time. So the test also reads both sources and asserts that the patcher passes a third argument,
that it no longer writes the jsx factory in by name, that the hook accepts the session, and that the
page never reads the session off the context object.

### Content search reuses the session-list handoff — and needs `$` in its identifier class

Points #6–#11 sit in the same session-list component as #4, and exist for the same reason: the row
array and the title filter are local to that component, so anything wanting to widen the filter has
to be injected right where they already live, not called in from outside.

`\w` does not match `$`, and this component’s row parameter is `$e` — a plain `\w+` capture group
matches zero times here and nowhere else in the 4.7 MB bundle, which is a quiet way to fail: no
error, just a signature that happens to sit at hit-count 0 instead of 1 and gets caught by
`apply-patch.mjs`’s count check rather than by the regex itself. `[\w$]+` is what every capture group
in points #6–#11 uses instead.

Point #6 is the state declaration, anchored on the query state, the rename-target state and the per-row
ref map — three declarations that used to be adjacent and, since 2.1.259, are not:

```js
,\[([\w$]+),([\w$]+)\]=([\w$]+)\(""\),([\s\S]{0,160}?)\[([\w$]+),([\w$]+)\]=\3\(null\),([\w$]+)=([\w$]+)\(new Map\)
```

It inserts two more state pairs right after the query state — the ids the host reports back for
content search, and the pinned session ids — and hands both setters to `globalThis.__ccx` in the same
expression, the same trick point #4 uses for the registry and session.

Both hook aliases are captured rather than hardcoded, the same reasoning as everywhere else in this
file: they are locals among many, and the minifier renames them at will. This signature has been
broken twice by exactly that, once per alias, and each time the fix was to stop naming it:

| Release | `useState` | `useRef` | What broke |
|---|---|---|---|
| 2.1.233–2.1.234 | `ne` | `ge` | — |
| 2.1.235 | `ie` | `ge` | `useState` was hardcoded as `ne` |
| 2.1.238 | `ie` | `_e` | `useRef` was hardcoded as `ge` |
| 2.1.259 | `Y1` | `H1` | neither — two declarations moved *between* them |

That is the general shape of these breaks: never every local at once, always some subset, and never
predictably which one — `useState` moved while `useRef` held, then the reverse. The failure is quiet
either way (hit count 0, not an exception), so `apply-patch.mjs`'s count check is what surfaces it.

2.1.259 broke it a third way, and not by renaming anything: it inserted the status filter's own state
and the predicate derived from it — `[M1,c]=Y1(by),_1=IJ0(M1),` — between the query state and the
rename state. The three declarations the signature named in a row are no longer in a row. The fix is a
lazy `([sS]{0,160}?)` gap, captured and re-emitted verbatim, so anything the app slides in there
survives untouched. The outer pair still brackets the insertion, which is what keeps the match unique —
a bare `useState("")` matches all over the bundle.

Point #7 is the filter expression itself:

```js
([\w$]+)=([\w$]+)\.toLowerCase\(\),([\w$]+)=\2\?([\w$]+)\.filter\(\(([\w$]+)\)=>([\w$]+)\(\5\)\.toLowerCase\(\)\.includes\(\1\)\|\|\(\5\.gitBranch\.value\?\.toLowerCase\(\)\.includes\(\1\)\?\?!1\)\):\4
```

It ORs in a content match and — in the same expression, via the comma operator — assigns the
unfiltered row array to `globalThis.__ccxSearchCandidates`. That assignment is the only reason point
#10 does not need to capture the row array’s own name: it is a different statement, a good way down
the same component, and re-anchoring across that whole span for one variable would trade two small,
independent matches for one large, fragile one. Reading it off `globalThis` instead costs nothing —
the component re-runs the assignment on every render, so the global is never more than one render
stale, and the value is only ever read synchronously, inside the same render’s own event handlers.

2.1.259 hoisted the lower-cased query out of the callback. What was
`filter((s)=>{let q=query.toLowerCase();return …})` is now `q=query.toLowerCase(),result=…filter((s)=>…)`,
with a concise arrow body — so the hoisted local is the signature's *first* capture rather than one
declared inside the match, and the rewritten predicate has to stay an expression. A `{…}` body without
a `return` would have filtered every row out while matching perfectly and passing the syntax check.

The rewritten predicate also decides which of the two kinds of hit a row is, because this is the only
place the name half is ever evaluated. Written out of the minifier's names, it becomes:

```js
V1=u.toLowerCase(),E1=(globalThis.__ccxSearchCandidates=q4,globalThis.__ccxTitleMatches=u?new Set():null,
u?q4.filter((X1)=>(JL(X1).toLowerCase().includes(V1)||(X1.gitBranch.value?.toLowerCase().includes(V1)??!1))
?(globalThis.__ccxTitleMatches.add(X1.sessionId.value),!0)
:(ccxContentMatches?ccxContentMatches.has(X1.sessionId.value):!1)):q4)
```

A ternary rather than the `||` chain it replaced: the row is kept either way, but only the name branch
records the id. Point #9 reads that set and ranks the name hits above the transcript-only ones. The set
is rebuilt on every render — the expression rides the component's own `let` chain, and a set left over
from an earlier query would rank rows by a word no longer in the box — and a query-less render assigns
`null`, which is the sort's signal that there is nothing to rank by. Both points sit in the same chain
with the filter first, so the set is always the current render's when the sort reads it.

Points #8 and #9 are the sort, split in two by 2.1.259; both are described in the next section.

Point #10 is the search input’s `onChange`, anchored on the literal `placeholder:"Search sessions…"`
that follows it — the one piece of this trio that survives minification unchanged, because it is
user-facing text:

```js
onChange:\(([\w$]+)\)=>\{([^{}]*)\},placeholder:"Search sessions…"
```

The handler body is captured whole and re-emitted verbatim, rather than rebuilt from a captured setter
name. Through 2.1.269 it was a single bare call, `(X1)=>i1(X1.target.value)`; 2.1.272 turned it into a
block with a second setter in it, `{X0(Y1.target.value),I2(!0)}`, and a signature that spelled out one
call matched zero times. Taking the block as an opaque statement list means the next statement they add
inside it rides along instead of stopping the patch — which is why this is the only signature here that
captures a *body* instead of a name. The cost is that a nested `{…}` in that body would end the match
early, so it fails loudly rather than quietly if they ever put a closure in there.

It forwards every keystroke to `globalThis.__ccx.onSearchQuery` alongside the id list read off the
global above. `runtime/webview.js` owns everything from there: a 250 ms debounce, an immediate clear of
the previous result on every keystroke (so a slow answer to an abandoned query can never outlive the
query it answered), and a sequence number that drops any answer that is not for the newest request.
The host side greps each requested session’s raw `.jsonl` text case-insensitively rather than parsing
it — the query sits in the encoded message content either way, and parsing every line just to throw
the structure away would buy nothing — and caches the lowercased text per session on file mtime, so a
session unchanged since the last keystroke costs nothing to check again.

Point #11 is the one place ordering alone could not reach: the archived fold. The list the sort
produces is not rendered as one run of rows — a grouping call splits it into sections and the page
emits them in a fixed order, `[...grouped, ...ungrouped, ...archived]`, so the archived block is last
whatever rank the sort gave its rows. An archived session matched by name therefore sat under the
*Archived sessions* header, below every transcript hit:

```js
([\w$]+)=([\w$]+)&&!([\w$]+),([\w$]+)=([\w$]+)\(\1\?([\w$]+):\[\],([\w$]+),([\w$]+),([\w$]+)\)
```

That matches `F1=y1&&!u,R0=mR1(F1?N:[],h0,i8,EZ)` — the grouping flag (already `&&!query`, because the
app turns groups off while a query is typed), the sorted list, the id accessor, and the is-archived
predicate the partition runs on. Only that last argument is rewritten, into
`globalThis.__ccx.archivedFilter(EZ, globalThis.__ccxTitleMatches)`: a predicate that answers `false`
for an archived row whose id is in the name-match set, so the row lands in `ungrouped` — the block the
sort just ordered — and `true` for everything else. Content-only archived hits stay in the fold; the
section is how a session is kept out of the way, and emptying it of everything a query touches would
undo that.

Wrapping the argument rather than the predicate is the whole trick. `EZ` — three characters, and all it
does is `return $.archived.value` — is read at fourteen other call sites in this component: the Archive
and Unarchive controls, the drag rules, the status filter, the group tallies, and the two id lists
range-selection works over. Every one of them still calls the app's own, so a lifted row is archived in
every respect except which list it is drawn in. Without a query the page hands `EZ` straight back, identity included, and the
partition is byte-for-byte the stock one.

### Pinning is a sort, not a DOM move

The row a pin acts on is not the page's to keep. The session list is re-derived from the app's own
array on every render, and the array is ordered by recency — move the node and the next commit puts
it back. So pinning is point #9: a sort spliced into the same `let` chain the list is built in, run
before the component ever maps it to rows — with point #8 handing it the accessor it ranks by.

The sort is a stable partition into blocks rather than a comparator: pinned ids, then the sessions
running a turn or waiting for input, then the ones open in a tab but idle, then the rest — each block
keeping the order it arrived in, so neither a pin nor a turn starting reorders anything around it.
Under a query those last three ranks appear twice, once for the rows whose own name matched and once
for the rows found only in a transcript (see below). The block a row lands in is its own status dot,
read through the component's `openState`
accessor, which answers `"waiting"` / `"running"` / `"idle"` / `"unread"`, or nothing at all for a
session that is neither open nor holding unread output. Idle and closed are indistinguishable without
it — both have `busy === false` — which is the whole reason the signature reaches for it.

`"unread"` arrived in 2.1.257, and it is the one dot value that does not say whether the session is
open: the accessor returns it for an open idle session with unread output *and* for a closed one.
Both have something to show, which is what this sort orders by, so it ranks with the open-but-idle
block. Reading it as "unknown" instead would have sunk every open unread session to the bottom — the
exact opposite of the point — and nothing in the accessor's answer distinguishes the two cases.

Where the sort goes changed in 2.1.257, and the change is the interesting part. Through 2.1.252 the
app rendered the filter's own result, and the accessor was declared some 400 bytes further down the
same `let` chain — its name in a temporal dead zone at the filter, so the sort could not run there.
Point #7 therefore matched from the filter across that whole span, closed the chain with a `;`, ran
the sort as a plain assignment and reopened the chain with a fresh `let`.

2.1.257 ended that. A memo now sits between the filter and the render and partitions open sessions to
the front — `YA1(list, isOpen)`, `[...open, ...rest]`, stable within each half, the same array back
when either half is empty — and the grouping call takes *that* memo, not the filter's result. Sorting
the filter's result would be discarded a line later. So the sort moved onto the memo, which happens to
be declared immediately before the accessor:

```js
…,s4=C2(()=>{if(!w5)return d5;return YA1(d5,(K1)=>m5(K1)===!0)},[d5,w5,m5]),g2=H0(…),ccxPinSorted=(s4=globalThis.__ccx.pinSort(s4,ccxPinnedIds,g2)),[$4,l4]=…
```

Two adjacent declarations instead of a 700-byte span, appended to rather than rewritten, and #7 goes
back to being only about the filter. The stock partition is a coarser version of the same idea — open
first, everything else after, no pins and no running/idle distinction — so pinSort re-blocks its
output into all its own ranks and the two compose rather than fight.

2.1.259 undid the adjacency. The accessor moved to *above* the memo — the component now derives its
status-filter counts from it, so it has to exist first — with the search filter (#7) between the two.
A single anchor spanning them would have contained #7's own match, and two patches whose regions
overlap cannot both be applied to the same source. So the pair became two points that never touch:

```js
// #8, anchored on a property name rather than a local — the steadiest anchor in the component
ccxOpenStateHandoff=(globalThis.__ccxOpenState=T6),r1=z0((b1)=>({openState:T6(b1),remoteStatus:…
// #9, ~600 bytes later, appended to the memo it reassigns
…,y2=S2(()=>{…},[Q2,Q4,y4]),ccxPinSorted=(y2=globalThis.__ccx.pinSort(y2,ccxPinnedIds,globalThis.__ccxOpenState,globalThis.__ccxTitleMatches))
```

The handoff rides the same `let` chain, so it re-runs on every render and a `useCallback` identity
change never leaves a stale accessor behind — the same reasoning that lets #10 read its candidate
list off `globalThis` instead of capturing a name.

That release also gave the search row filters of its own: an **Active** toggle ("sessions that need
input, are working, or are unread") and a **Filter by status** multi-select over `needs_input`,
`working` and `completed`. They subtract rows before the memo the sort reassigns, so they compose
with pinning the way search already does — with the same consequence: a pinned session the stock
filter excludes is not shown at all. A pin is a position, not an exemption, and now there are two
ways to filter it off the screen.

The fourth argument is the search half, and it is why the filter records the ids it matched by name.
Both kinds of hit come back from the same `filter`, interleaved in the app's recency order, and a
session that merely said the word once should not sit above the one whose name the user typed. So the
liveness ranks are emitted twice — name hits first, transcript-only hits after — while the pin block
stays on top of both, since that is the one position a user set by hand and a search that should hide
it filters the row out rather than sinking it. Without a query the set is `null` and every row counts
as a name hit, which is the ordering as it was before.

A list already in block order is returned as the same array, so a render that needs no move allocates
nothing, and an accessor that throws (or is missing, on an older patcher) drops the sort back to the
raw `busy`/`pendingInput` signals rather than failing.

That placement buys two things a DOM reorder cannot. The sorted array is what the component maps to
rows *and* what it derives its keyboard-navigation index from — a flattened `[...grouped, ...ungrouped]`
and a `Map` of row to position, both downstream of the memo the sort reassigns — so arrow keys walk the
list in the order that is actually on screen. And it composes with
search for free: the sort runs on whatever survived the filter, so an empty query puts the pins at the
very top and a query puts them at the top of the matches, with a pinned row that does not match simply
absent. A pin is a position, not an exemption.

The one thing the sort cannot do is re-render itself. Nothing in the component depends on the page's
copy of the pinned set, so a toggle would sit invisible until some unrelated state changed — which is
why point #6 declares a state pair for it and `onPinState` takes the setter. The page stays the owner:
`pinned.json` on the host is the record, `broadcast()` tells every tab, and `pushPinned()` writes a
fresh `Set` into the component's state, the new identity being the whole re-render signal. It is
skipped when membership is unchanged, so an ordinary state push does not re-render the list for
nothing. The click updates the page's own set first and sends to the host second — a pin that waited
for the round trip would read as a dropped click.

The control itself is the one decoration in the session list that could not be a pseudo-element:
`::before` on the row is already the provider mark, and neither can be clicked. It is a real `<span
role="button">` appended as the row's last child — past `sessionMeta`, so it lands at the right edge —
and the observer pass that draws the provider icons re-appends it if a commit ever moves it. React
reconciles the row's own children by position and never sees a trailing node that is not in its list.
The click handler reads the session id back off `dataset` rather than closing over it, because the
list re-keys and a DOM node can be reused for a different session.

Group headers are where this stops being exact. When the app is showing session groups it renders
`[...grouped, ...ungrouped]`, and the grouping runs *after* the sort — so a pin rises to the top of its
own section, not above the groups. Hoisting across that boundary would mean rebuilding the list's JSX
rather than reordering its input, which is a much larger and much more fragile patch for a case the
panel does not show until groups are created.

### Compacting before a switch rides on the stock `/compact`

The offer is a two-button toast; *Compact & switch* calls the page's own `session.send("/compact")` — the same thing the command menu's Compact entry does (`nn=()=>{i("/compact")}` in the composer). The CLI answers on the `io_message` stream with `{type:"system", subtype:"compact_boundary", compact_metadata:{trigger, pre_tokens}}`; the page already listens to that stream for `system/init`, so the boundary is the release for the restart. Two guards keep the switch from being held hostage: a boundary on another channel is ignored, and `COMPACT_WAIT_MS` (90 s) restarts uncompacted with a toast if none arrives. `send()` rejecting does the same at once. The offer itself is not asked when there is nothing to compact — no assistant turn yet, or a turn already running (`session.busy`) — and never on a fresh tab, which starts fresh with nothing to resume. `session.busy.value`, `session.messages.value` and `activeSession.value` are read off the app object the registry hook already hands over; none of them is patched.

### The usage-limit banner has a second tenant (2.1.247)

The auto-resume gesture tells a hard block from a soft notice by wording, because both render as
`[class*="banner_"][data-color="warning"]` — "You've hit your …" gets the prompt, "Approaching …"
and "You've used N% of …" do not. 2.1.247 adds a third possible text in that same slot.

The session class grew `usageLimitGrace`, a `null | "covered" | "finishing" | "stopped" | "dismissed"`
signal written by `setUsageLimitGrace(rateLimitInfo)` off the `rate_limit_event` stream. The render
reads it only through an experiment gate — `config.experimentGates.tengu_lantern_sconce===!0` — and
when it is set, its message takes precedence over the stock one:

```js
C0 = gate ? session.usageLimitGrace.value : null
r0 = C0 ? VA1(C0) : null          // "Usage limit reached · finishing up"
                                  // "Usage limit reached · a little extra on us, then your credits"
E2 = r0 ?? session.rateLimitWarning.value   // the stock "You've hit your …" only when r0 is null
```

Two things keep this from breaking anything. `VA1` returns `null` for `stopped` and `dismissed`, so the
moment the limit actually blocks, `E2` falls back to the stock text and the wording match works as it
always did. And `covered` renders `color:"normal"`, which the `[data-color="warning"]` selector does not
even see. So the grace window is silent for vannevar — correct, since nothing is halted while the
run is still allowed or still finishing.

Worth recording anyway: this is the first stock change since the gesture was written that puts new
text into the exact markup it reads, and the gate means it can switch on for an account without a new
extension version.

### `send()` has no hidden-message flag — retract hides via the DOM

`send(text, …)` (`async send(e,t,i,n,o)` on the session class) always builds a `{type:"user", uuid:crypto.randomUUID(), …}` turn, appends it to `messages.value` and pushes it to the CLI with `h.sendInput(u, l, !1)`. There is no `hidden`/`isMeta` option in that path — the bundle's own injected turns (`askDebuggerHelp()`, `enableJupyterMcp()`) are ordinary visible user messages, and `isMeta` does not appear in `webview/index.js` at all (it is a CLI-side transcript flag). So the retract gesture cannot ask the page to send an invisible turn; it sends the "ignore it" instruction through the ordinary `send()` and then hides its bubble — and the retracted exchange's bubbles — by a `data-ccx-hidden` attribute read off the same `messagePropOf` fiber walk the timestamps use.

The retract accounts for three turns, not one: the erroneous message and the assistant's answer (hidden immediately), the instruction turn, and the assistant's answer to *it* (an orphan reply to nothing, hidden too). The instruction's `uuid` is only knowable once `send()` has appended it, so the page tracks `pendingRetractBefore` (the `messages.value` index where the turn should land), resolves it the moment the turn appears — from the DOM observer and again from the `send()` promise's settle — and then hides the first `type:"assistant"` turn after it. The pending state is cleared by that resolution, *not* by `send()` resolving, which is what keeps the instruction from ever lingering visible: `send()` appends the turn to `messages.value` before its promise settles, so a `.then` that nulled the index would lose the race and leave the bubble showing forever.

A streaming turn is retracted too, but never mid-stream: `retractLastMessage` calls `session.interrupt()` (the same method the stop button and Escape use) and then polls `busy.value` — which clears when the CLI's `result` arrives — before running the retract proper. Polling is the ground truth rather than awaiting `interrupt()`'s promise, because the stop happens over the wire and only the `result` message finalises the partial response into `messages.value`. Sending the instruction any earlier would be a real bug, not just noise: the "first assistant message after the instruction" scan would match the still-settling old response instead of the instruction's own answer, so that answer could never be hidden. The poll is bounded (10 s) so a CLI that never answers leaves the turn alone with a toast instead of hanging.

The interruption itself then has to be skipped. When a turn is stopped, the CLI records it as an ordinary `type:"user"` turn whose text is `[Request interrupted by user]` (or `[Request interrupted by user for tool use]`) — with **no** `isSynthetic` flag, so the usual synthetic-turn guard does not catch it. Without an explicit check, `lastUserMessage` would take that marker as "the last message to take back": the instruction would quote the interruption, and the actual message (and its answer) would stay visible. `lastUserMessage` therefore skips any `type:"user"` turn whose text is exactly one of those two markers (`isInterruptTurn`), so the retract reaches past the interruption to the message the user really sent.

The retracted text also goes back into the composer for editing. `replaceComposerText` writes `textContent` directly — the same way the app's own `setInputText` does (`ne.current.textContent = ae; _(ae)`) — because `execCommand("insertText")` on a `contenteditable="plaintext-only"` box only lands when a live, collapsed selection is in place, and the select-all + delete that would clear the old draft leaves that selection invalid, so the text silently never appears. A direct write always lands, and a synthetic `input` event dispatched after it makes the app's `onInput` (`os`) read the text back and sync the draft signal (`v`), so the app's `se(()=>{ if(ne.current&&v==="") ne.current.textContent="" },[v])` effect does not wipe the fill.

Reading the text back out was the subtler half of the bug: `messages.value` entries are `Fp` objects whose `content` is an array of `Bp` wrappers, each holding the real block one level down — the text is `block.content.text`, not `block.text` (the bundle's own `LX` builds `new Bp({type:"text", text})`, and `Fp.isEmpty` reads `e.content`). `messageText` must therefore unwrap `b.content`; a flat `b.type`/`b.text` reads `undefined`, so `last.text` came back empty and the composer was never filled. The instruction wording is deliberately **not** localised like the attachment/resume prompts are — those are written into the visible composer and must read like the user's own prose, while the instruction is hidden machinery and the extension's UI is English, so `host.js` sends the same English sentence for every `/config` language. The hidden uuids are persisted in `~/.claude/vannevar/hidden-messages.json` so a resume re-hides them, and the host's content search parses the `.jsonl` per line (only for sessions that have retracted something) so a retracted message stops matching.

### The stock model indicator names the last provider that answered

`Switch model… → <model>` in the command menu is the extension's own `modelIndicator`, fed by `session.lastServedModel`. That signal is written in `processMessage` from `e.message.model` on every assistant turn — and `loadFromMessages` runs `processMessage` over the whole transcript while seeding a resume, before the CLI has said a word. So after a provider switch the menu says, truthfully but misleadingly, which model the *old* provider answered with, until the new one answers. The stock reset is in the `system/init` branch and fires only when `session_id` changes, which a `--resume` never does. `performRestart` therefore clears `lastServedModel.value` on every switch, so the menu falls back to the selection.

### A foreign `previous_message_id` closes the way back to Anthropic (2.1.247)

Every request the CLI builds can carry one diagnostic field:

```js
...Ie && p && Se && !S_ ? { diagnostics: { previous_message_id: u ?? null } } : {}
```

`u` is the id of the answer before this one, read back off the transcript (`message.id`), and the field is its prompt-cache-break diagnosis — the same machinery behind `tengu_prompt_cache_diagnosis_received` and the `[PROMPT CACHE BREAK]` warning. The conditions restrict it to Anthropic, which is exactly why it never shows up while a tab is running on someone else's backend: it is the *return* that breaks.

An id from another provider does not have Anthropic's shape. OpenRouter answers with `gen-1787815743-Wd0oDf0iH9SHXerqJ6DS`, and sending that back gets

```
400 diagnostics.previous_message_id: must be the `id` from a prior /v1/messages response (starts with `msg_`)
```

Nothing recovers from it. The CLI knows the failure by name but only to label it:

```js
if (e instanceof xn && e.status === 400 && e.message.includes("diagnostics.previous_message_id"))
    return "previous_message_id_invalid";
```

— a telemetry classification, not a retry. And since `u` is read from the `.jsonl`, relaunching the channel reproduces it: the session answers `400` to every turn from Anthropic, forever, while the same session on the old provider still works. In the run that turned this up (openrouter → claude) two turns died this way three minutes apart, one of them after a full process restart, and the tab had to be abandoned.

`envFor` therefore strips the offending ids from the transcript before the spawn (`stripForeignMessageIds`), and only when that spawn is the one going to Anthropic (`targetsAnthropic`: the profile's own `ANTHROPIC_BASE_URL` when it brings routing of its own, otherwise `settings.json` then the ambient environment — the CLI's own layering). `previous_message_id: u ?? null` accepts null, so deleting `message.id` is the whole repair; an id that already starts with `msg_` is left in place, and so is every line that is not an assistant turn — including a half-written trailing one, which is why each line is parsed on its own and written back verbatim unless it is the one being fixed.

This is the only place vannevar writes into a file the CLI owns. It rewrites in place rather than through a temp file and a rename, because on Windows a rename over a path the CLI still holds open fails outright, and it runs in the gap between the old process going away and the new one starting. The content-search cache keys on mtime+size, so it is dropped for that session afterwards.

### Menu ordering

The command registry (`class AX` in `webview/index.js`) sorts each section by a hard-coded id list; unknown ids fall to the end:

```js
if (t === "Model") {
    let r = ["model", "effort-level", "toggle-thinking", "switch-models-on-flag", "account-usage"];
    n.sort((s, a) => { /* indexOf, missing ones → r.length */ });
}
```

So the position of a custom entry is set by adding its id to that array, not by registration order.

The array is the stock one, and it is not fixed: 2.1.284 put `"ultracode"` into it after
`"effort-level"`, for a stock row of its own. Injection point #5 therefore names only the three ids the
page's entries are placed against — `"model"`, `"toggle-thinking"` and `"account-usage"` — and carries
whatever stock ids lie between them over in the order the release gave them.

### Borrowing the app's own switch instead of drawing one

A row that carries state — *Auto-compact before cache expiry* sits directly under *Thinking* — has to wear the same control *Thinking* does, or it reads as an add-on wedged into the section. The component is `TP({isOn, label})`, purely presentational, and it is a module-scope local: not reachable from the registry, not exported, and renamed on every build.

It does not have to be reached. The registry keeps two maps, and they hold different things:

```js
sections = new Map;        // section -> the action objects, trailingComponent and all
commandActions = new Map;  // id -> the handler only
```

`registerAction` puts the whole action into `sections`, so the element *Thinking* registered is sitting there in plain view — and a React element carries its component on `.type`. `registry.sections.get("Model")`, find `id === "toggle-thinking"`, read `.type` off its `trailingComponent`, and the same switch re-renders with our own `isOn`. No tenth injection point, and no glyph that drifts from the stock control the next time it is restyled.

Two orderings make this safe. The action objects in `sections` are replaced by id rather than appended, so re-registering on every state push updates the row in place. And the first pass may genuinely run before *Thinking* has registered — those are separate effects — so a miss leaves the slot empty and the next state push fills it with the real switch.

Nothing is drawn in its place when the lookup fails. A pill of our own shaped like the switch was written first and then taken out: the only case it survives into is a build that moved either the map or the row, and there the visible drift *is* the finding — a lookalike would hide it while the row kept working, which is exactly the failure this project spends its count checks avoiding.

### `message_delta` never reaches a webview

Auto-compaction needs one number the CLI reports and nothing else records: which tier the prompt cache was written at. It rides `usage.cache_creation`, and the first version went looking for it on `message_delta` — the Anthropic event that carries the closing usage of a streamed response. The branch matched nothing, every turn, and the feature simply never fired. Nothing failed loudly, because a type guard that is never true looks exactly like a quiet feature.

`message_delta` does occur in `extension.js`, six times — all of them inside the **bundled SDK's own SSE accumulator**, the `switch` that folds `message_start` / `content_block_delta` / `message_stop` back into one response object. That is upstream of the channel. What crosses `io_message` is an SDK message, and the usage arrives whole, on the assistant turn:

```jsonc
{ "type": "assistant",
  "message": { "type": "message", "role": "assistant",
               "usage": { "cache_creation_input_tokens": 197994,
                          "cache_read_input_tokens": 0,
                          "cache_creation": { "ephemeral_1h_input_tokens": 197994,
                                              "ephemeral_5m_input_tokens": 0 } } } }
```

The session `.jsonl` is the cheap way to check this — it is written in the same shape, so one line of a real transcript settles what a guard should match without a reload and a live turn.

The second trap is in the numbers. Only a turn that **wrote** cache names a tier; a turn that merely read one reports the split as `{1h: 0, 5m: 0}`, which means *no write this time*, not *no longer 1h*. Reading zeros as a reset drops the tier on the second turn of every conversation — and the page's own indicator says the same thing in its own code, returning `undefined` for all-zeros and falling back to the ttl it already held. So the tier is remembered per webview and cleared only when the session changes, while the anchor moves on every cached turn: a read renews the cache's lifetime exactly as a write establishes it, so the deadline has to follow both.

### The session history carries no session id

The history row (`webview/index.js`, minified `ELt`, anchor `` className:`${bn.sessionItem}` ``) is a bare
`<button>` whose entire prop object is `{ref, className, onClick, onMouseMove, children}` — no `id`, no
`data-*`, no `title`, no `aria-label`. The session id exists only as the React key at the call site,
`Ue.sessionId.value ?? et`, and React never serialises keys to the DOM. `data-session-id` and
`data-session` have zero occurrences in the whole 4.6 MB bundle.

React writes `__reactFiber$<random>` onto every host node it creates, but that pointer is set at mount
(`createInstance`) and never refreshed — `commitWork` updates only `__reactProps$`. With double buffering,
`el[__reactFiber$…]` is therefore the *stale alternate* on roughly every other commit, so `memoizedProps`
cannot be trusted for scalar props. `createWorkInProgress` does copy `key` onto the alternate, which makes
`fiber.key` the one stale-proof read — and it is exactly the session id.

A non-UUID key is the array-index fallback: the session had no id when it rendered. Those rows are refused
outright, which also removes the only case that could yield a *wrong* session — two index-keyed rows
swapping positions and rebinding a reused fiber pair.

That refusal is what makes the *other* fallback safe. A row whose id resolves but carries no entry in
`bindings.json` ran on whatever `settings.json` said at the time, so it takes the mark of the profile that
matches `settings.json` now — the stock Claude logo on an untouched install. The host computes that once
(`fallbackIcon`) and withholds it entirely when `settings.json` names a base URL no profile describes,
because then the answer is genuinely unknown. The distinction that matters: an id that resolved but has no
binding is a session we can reason about, while an id that did not resolve is a row we cannot attach
anything to without risking the wrong session.

The icon is painted as a `::before` pseudo-element with `background-image:var(--ccx-icon)` rather than an
injected `<img>` child: React reconciles host children by index, and `className` is rewritten on every
`isActive`/`isFocused` change, so a class or a child node of ours would be wiped. `data-*` attributes and
inline `style` are not React-managed on that button and survive. The row is
`display:flex;align-items:center;gap:8px`, so the pseudo-element simply becomes its leading flex item.

The list is reachable at all because `resolveSessionListView` builds the sidebar view through the *same*
`getHtmlForWebview` as the chat panel — the injected script is already present in both surfaces, so this
needed no sixth injection point.

### The message behind a bubble is read off the same stale-prone fiber, on purpose

Each transcript bubble (`data-testid="assistant-message"`, or the `userMessageContainer_` div) is rendered
from a `message` prop — `{type, uuid, content, timestamp, …}`, the same shape as the `.jsonl` line it came
from — and nothing of it is anywhere else: not in the DOM, not in `ccx:state`. `messagePropOf` reads it off
`fiber.memoizedProps.message`, walking up the `.return` chain the same way `sessionIdOfRow` walks up for
`.session` — the div's own host fiber carries only its own DOM props, the component fiber above it is the
one that actually received `message` in JSX. Taking back the last message is what uses it: the hidden
turns are found by uuid, and the bubble is hidden by a `data-ccx-hidden` attribute on the outermost node
that leads to one of them.

That is the same `memoizedProps` read the section above calls untrustworthy for scalar props, and it is used
here anyway, deliberately: the risk it describes is a fiber slot being *reused for a different logical row*
— list virtualization or reordering handing the same DOM node to a different session between commits, which
is a real hazard in a picker that groups and re-sorts. The transcript has neither: messages are appended,
never reordered or virtualized away, so a bubble's fiber stays bound to the same message for its entire
life, and a message's `uuid` is written once when it is created.

The walk accepts only an object with the whole transcript shape — `type` user or assistant, a string
`uuid`, an array `content` and a `timestamp` — because an intermediate wrapper can carry a `message` prop of
its own that is something else entirely, a live status object for one.

This read was first written for message timestamps, which vannevar drew beside every bubble from the
`.jsonl` until Claude Code 2.1.284 shipped its own (`claudeCode.showMessageTimestamps`). Those were removed
then, and only the read survives.

### A subagent's turns reach the page in two shapes, and neither is drawn

Everything a `Task` subagent says arrives on the same `io_message` stream as the rest of the tab, and the
page keeps all of it. `N8` (the SDK-envelope → message converter) copies `parent_tool_use_id` onto every
turn it builds, under two names with slightly different rules:

```js
let t = e.type === "user" ? e.parent_tool_use_id : null,
    i = e.parent_tool_use_id ?? null;
… new Up(e.type, …, { parentToolUseId: t, sdkParentToolUseId: i })
```

So a **user** turn carries the id under both names, an **assistant** turn rebuilt from an envelope only
under `sdkParentToolUseId` — while an assistant turn assembled from a live stream gets it under
`parentToolUseId`, because the assembler creates it that way (`new Up("assistant", [], {parentToolUseId: o})`,
and `processStreamEvent(e.event, e.parent_tool_use_id)` is what partitions the stream by parent in the
first place). Reading both is not belt-and-braces; each name alone misses a case.

They are then filtered out at render: `_be` returns `null` for a user message with a `parentToolUseId`, and
the assistant ones are folded into a `focus-fold` row keyed off `subagentSpans` — a tool count and nothing
else.

**But that path is not the one the `Agent` tool takes.** Measured on 2.1.241: an `Agent` call — foreground
and background alike — runs as a *task* (`task_type: "local_agent"`), and its turns never reach the page.
They go to the task's own `.output` file, and the parent transcript gets no `isSidechain` lines at all
(checked on a session with two `Agent` calls: `"isSidechain":true` count zero, `"name":"Task"` count zero —
the tool is called `Agent`, not `Task`, in this release). `CLAUDE_CODE_ENABLE_TASKS="0"` in `Qh()` does not
prevent this.

What the page gets for a task instead is `subagentTasks`, a signal fed by
`system/task_started|task_progress|task_notification`:

```js
{ taskId, toolUseId, description, prompt, taskType, startTime, status,
  usage: {totalTokens, toolUses, durationMs}, summary, recentTools /* last 3 */ }
```

`toolUseId` is the `Agent` call's own `tool_use` id, so it keys straight onto the block in the transcript.
Nothing in the render layer reads any of it — all eighteen references sit in the session model and in one
telemetry field (`subagent_count`) — and `handleTaskNotification` **deletes** the entry as soon as the task
ends, so anything that wants to show a final state has to keep its own copy.

The practical consequence for a patcher: a live view of a subagent needs **no new plumbing**, but it does
need both sources — the message walk for an inline subagent, `subagentTasks` for a task-shaped one, and the
former is the one to prefer where it has anything, since a summary is never as good as the turns. The
property names survive minification the same way `message.uuid` does — bun's minifier renames locals,
not properties.

What it cannot do is show an old run. `B5t`, the transcript → SDK-message converter, drops sidechain lines
outright (`if (e.isSidechain) return !1`), so a session replayed from disk comes back without any of its
subagents' turns. Watching a run is live-only unless the `.jsonl` is read separately.

### The agent map is one Map on the session, and it takes entries from outside (2.1.274)

The agent map — the "N agents" pill beside the model picker and the dialog it opens — is drawn
entirely from one signal on the session object, `agentMapAgents`: a `Map` of task id → entry. The session
fills it from `system/task_*` events and rebuilds it from the transcript on load (`T61`, which walks the
`Agent`/`Task` tool calls only). Every reader is on the page — the pill (`QF0`: working count and dot),
the dialog (`kH0`), the footer's width budget and one telemetry count — so an entry put there from outside
is drawn like the app's own and reaches nothing that talks to the CLI.

The dialog needs only these fields of an entry:

```js
{ taskId, toolUseId, parentToolUseId, description, prompt, subagentType, isBackgrounded,
  startTime, endTime, status /* working|finished|failed|stopped */, usage: {totalTokens, durationMs},
  result, error }
```

`lb1` nests an entry under the one whose `toolUseId` equals its `parentToolUseId` (`null` is the top),
and `ab1` fills in a missing `parentToolUseId` from the message that made the call — only when it is
`undefined`, so an entry that sets it is left alone. The selection key is `toolUseId ?? taskId`, which is
why a call's entry keeps its card open when it switches from "built from the call" to "built from the
run".

Two things about writing to it. The app rewrites the Map on its own: `T61` replaces it on load, and `ub1`
marks every working entry `stopped` when the tab's process ends. So `syncAgentMap` in `webview.js` puts its
entries back whenever a pass finds them missing or altered — and, because the check is object identity and
an unchanged entry is the very object written last time, an intact Map is never written, which is what
keeps a write (a re-render, a mutation, another pass) from feeding itself.

And the card's two buttons go to the CLI: `getSubagentTranscript(taskId)` reads a subagent file under the
tab's session, `stopSubagent(taskId)` sends `stop_subagent` down the channel. Both are session methods on
the prototype, so an own property on the instance shadows them; the page wraps them for ids starting with
`ccx:` and passes everything else through. "Open transcript" feeds whatever comes back through `WH0` →
`lw`, the same accumulator the stream uses, so the host answers with the run's `.jsonl` lines reshaped as
SDK messages (`type`, `message`, `uuid`, `timestamp`, `is_meta`, `parent_tool_use_id: null`).

2.1.285 made that read page-wise: `getSubagentTranscript(taskId, after)` takes the count and uuid of the
last frame the dialog already holds and resolves to `{frames, from?}`, where `from` says which frame the
answer starts at. The dialog destructures the result, so the bare array earlier releases took arrives there
as no frames at all. The page decides the shape by the stock method's own source — `frames:` appears in it
from 2.1.285 on and nowhere before — and answers `{frames}` without `from`, ignoring the cursor. Without
`from` the dialog compares every frame it receives with the ones it has (`JSON.stringify` of each) and
appends only the new ones, so the whole transcript each time is a correct, if unhurried, answer.

What an entry cannot say. The card's meta line prints `subagentType` and then a model of its own: the
`model` field of the call's input (capitalised when it is a bare alias), or the *tab's* model when the
input has none. A delegated run sets `subagentType` to the model that actually answered, so the line reads
right when the call named a model and carries the tab's model after it when it did not. The card's "Tool
calls (N)" list is built from the tab's messages under the call's id, which a delegated run never writes,
so it reads 0; the transcript behind "Open transcript" has them all. Up to 2.1.284 fixing either means a
signature in the dialog, and every signature is required, so both are left as they are. 2.1.285 puts the
entry's own `model`, and a Claude model the subagent's messages report, ahead of the call's — an opening
for the model segment that a delegated run does not use yet, so its line reads the same on every release.

### A run's manifest is the map's only source, so it has to be closed by whoever opened it

`~/.claude/vannevar/agent-runs/<session>.json` is written by the MCP server before it spawns the CLI and
is the only thing that tells the extension host a run exists: `session`, `owner` (the CLI's session id,
which is how a tab claims a run no call of its own explains), `description`, `background`, `profile`,
`model`, `state`, `startedAt`, `finishedAt`. The host reads the directory, adds what only the transcript
knows and forwards the lot to the page, which turns each into an entry of the agent map. `state` is
`running` until the run ends, and the entry's status — the word on the card, whether the row is counted
as working, whether **Stop agent** is drawn at all — comes from it.

That makes the manifest the whole of what the page knows, and a manifest left `running` is not a stale
detail but a live-looking run: the row sits in the dialog with a working clock, and **Stop agent** on it
reaches `requestAgentStop`, which checks the manifest, finds `running`, writes `<session>.stop` beside it
and answers `ok`. Nothing else happens, because the only thing that ever reads a stop request is the
server that owns the child, and that server is gone.

The server is gone because it exits when its client closes the pipe — a window reload, a session that
ended — and the exit path used to kill the children and stop there. `abandonRuns` now closes every
manifest the process still has open (`stopped`, with the ids remembered so `execute` does not write a
failure over it when the killed child breaks its own answer) before `main` exits. What it cannot cover
is a server killed outright, where no code runs at all: for that there is only the sweep, which drops
manifests older than two hours on the next run a server opens.

### The row's meta line is a pure function of the entry, and one patch reaches all of it (2.1.286)

`gF0(entry, now)` builds the `5m 1s · 77.9k tokens` line: the duration out of `Kz5` — the running clock
while the run works, `usage.durationMs` once it is finished, nothing at all under a second — then the
token count, joined with ` · `, with the stock filter dropping whichever half the entry has nothing for.
Two call sites reach it, both through `uF0`: the row in the list (`Dz5`) and the `<div class=meta>` the
card prints under "Spawned by". So one signature reaches every subagent the dialog draws — the app's own
as much as a delegated one — and neither of them ever said when the run was called, which is the one
thing two runs of the same length cannot be told apart without.

Vannevar splices the call's clock time in as the first element of that array (`__ccx.callTime`,
runtime/webview.js — local hours and minutes, zero-padded, 24-hour, the epoch in `startTime` being all
an entry carries; a run from another day gets its date in front of the clock, and its year too once
that is not the current one, since the map is rebuilt for a reopened session and a bare clock there
reads as this morning's). The stock filter then drops it back out for an entry with no start time, so
nothing else about the line changes. The signature is structural rather than named: the function's
second `let` is the `usage?.totalTokens` read, which no other function in the bundle makes, and the
duration local in front of it comes out of the match. It matched once in each of 2.1.280–2.1.286.

### The resource list hangs off the agents pill, and one Map dedupes four kinds

The agent map is the one place a session's subagents are counted and listed, and the pill beside the
model picker is the whole of its entry point. A session's *resources* — links written in it, pages its
tools fetched, files its tool calls touched, images and documents attached to a prompt — have no such
place, so Vannevar adds one beside it: `decorateResourcePill()` inserts a button after the stock pill
and `openResources()` (runtime/webview.js) draws the dialog behind it.

The anchor is the interesting part. The pill renders as

`F("button",{type:"button",className:`${T7.modelPill} ${ZS.agentsPill}`,"data-agents-dot":J,...})`

— both class names hashed per build, which is the handle that breaks on a release that renames a CSS
module. Everywhere else in this file a hashed name is worked around: the model tags are found by walking
text nodes, the footer classes are lifted off the live DOM by `stockClass()`. Here the workaround is not
needed, because `data-agents-dot` is a data attribute the app writes for its own dot styling and no
minifier touches it — present in every installed build 2.1.280–2.1.286. The pill still borrows
`modelPill_<hash>` and `footerButton_<hash>` so it reads as part of the row; only its *position* is
asked for by attribute. Placement is re-made on every pass rather than taken once — the same walk the
countdown takes in `placeCachePill()`, and for the same reason: the composer renders its chips only
when their state calls for them, so a pill placed at the first opportunity would spend the session at
whichever end the row happened to have just then. A build with no agents pill falls back to the model
pill's far side, then to the position after the menu button; never to the end of the footer, which is
where an unanchored insert lands and what put the first version of this past the send button. Our own
pill wears the model pill's class, so that search has to skip the pill itself — the same trap the
countdown documents, and the same bug when it is missed.

Which side of the conversation a resource came from is the one thing a reader cannot recover from the
value: a URL pasted into a prompt and a URL the model wrote look exactly alike. So the row carries it —
a `you` tag, and the user's rows ahead of the model's inside each section, first-seen order kept
within each half. It is the *first* sighting that decides, not any of them: the model echoing a link
the user pasted keeps it theirs, while a link the model wrote and the user quoted back later stays the
model's, and only the first word on a resource can tell those two apart. The flag comes from
`userVoice()`, which is a little less trivial than it looks: a message of type `user` is not always the
user's, since a tool result arrives on the same side of the conversation, a subagent's prompt and its
results do too (those carry `parentToolUseId`/`sdkParentToolUseId`), and the app's own injected turns
carry `isSynthetic`. Only a `user` message that is none of those counts, and an attachment always does —
the app has no other way to put one into a transcript.

Each row also carries when its first mention was written, off the clock the CLI stamped the turn with
(`createdAt`) rather than the one the page built the message object at (`timestamp`), which on a session
reopened from disk is hours later. The format is not written again here: it is `callTime()`, the same
function the agent map's rows lead with — clock for today, date in front, year when it is not this one —
because two clocks in one extension that disagree about how a day is spelled is a bug waiting to be
reported. A message with neither field is a row with no time, which is honest and rare.

A compaction summary is not scanned at all, rather than scanned and unmarked. It is the whole
conversation again in a single message of the user's (`isCompactSummary`, and the uuids the host hands
over in `noteCompactSummaries()`), so every link in it was already counted where it first appeared:
scanning it would double the counts and hand the user links the model wrote. A copy is not a mention.

The count is a set count, which is what the stock one is: `N agents` is how many subagents there are,
not how many task events arrived. So one `Map` holds all four kinds keyed by the resource itself — a URL
normalised for case in scheme and host, a path with backslashes folded to forward slashes, a base64
image or document by media type, decoded length and a prefix of the payload — and the first sighting
fixes both its section and its position. A URL written three times and fetched once is one row reading
`×3`, with both origins in its tooltip, and the pill counts one. Counting mentions instead would make
the number track how often the model repeated itself, which is the one thing it must not measure.

There is no timer behind the pill, unlike the cache countdown: minutes pass on their own, resources do
not. The number moves when a message arrives or a session is swapped, and both are React commits the
debounced `MutationObserver` pass already sees. The scan is memoised on a stamp of the transcript's
shape — length, last uuid, the last message's text length, the session id — because that pass runs every
60 ms while a turn streams. The text length is in the stamp precisely so a URL arriving halfway through
a streamed reply is counted then rather than when the reply ends.

An attachment has no name to be keyed by: a pasted image is base64 and a media type and nothing else,
which is the same reason `attachmentNoun()` reads the composer's DOM to tell images from documents. So
media type, decoded length and the first 32 characters of the payload stand in for the name. The row
then leads with the picture itself, in an `<img>` whose `src` is the payload as a data URI and whose
class is the composer chip's own `thumbIcon_<hash>` — so an attachment is recognised in the dialog the
way it was recognised in the composer. The chip's 12px is a chip's size, though, so a second class of
ours raises it to 28px: two classes beat the stock rule wherever the two stylesheets land, where one
class would have depended on which was written last. The pixel size is added on `load` rather than
guessed from the payload length, and a document gets no thumbnail at all — the composer draws it an
icon instead, and an `<img>` of a PDF is a broken image. The payload is kept out of the key, but it is
what the thumbnail and the click both need, and it is the only copy there is. The composer's *draft* chips are deliberately not a source — a draft is not
part of the session, and counting it would make the number flicker while the user attaches.

Three of the sections are the repository rather than the transcript, and they are the only ones read out
of a *command*. That is normally the thing not to do — the paths inside a shell line are guesswork, and
the file section takes `file_path`/`notebook_path`/`path` and nothing else for exactly that reason. What
makes these different is that they come from git's grammar rather than from the shell's: `git switch -c
x` names a branch, `git worktree add … <path>` names the path as its first non-option argument, and a commit's hash and subject exist
only in what git prints back (`[main 4f2a1c3] subject`), which is why the output is read as well as the
command. Two deliberate omissions keep it from filling with noise: a bare `git checkout x` is not read
from the command, since that call may be restoring a file — a branch moved to is taken from `Switched to
branch 'x'` instead — and a `git log` full of hashes contributes nothing, because the list is of what the
session did, not of what it looked at. A branch and a commit carry no `open` target, so their rows are
drawn without one rather than failing at the host.

The first version of this read exactly one shape — `[main 4f2a1c3] subject` — and so lost every commit
made with `git commit -q`, which prints nothing at all, and every commit written through a heredoc,
which prints the same blank. Both are ordinary, and the fix is the second source: a push names the hash
in its `old..new` range, and a one-line `git log` on the same command line names the subject. A commit
usually arrives twice, once from the push as a bare hash and once from the log with its subject, so
`note()` lets a label that is only the short hash give way to one that is not: the row is read by its
subject, and the hash is what it is filed under.

Reading the log without that guard means the section also holds what the session merely looked at — which
is the right answer, as long as the row says so. So commits and worktrees carry a `made`/`seen` tag, set
from the command rather than guessed: `git worktree add` and a `[branch hash]` line are the session's own.
"First non-option argument" is a rule rather than a heuristic, and the first version of this used a
heuristic instead — the last token of the line — which read the branch as a worktree on a command that
put a commit-ish after the path, and read `2>` as one on a command that redirected its output. Both of
those are ordinary lines; the token scan skips an option's own value (`-b`, `-B`, `--reason`) and stops
at a redirection, which is where the arguments ended anyway.
work, a `git log` or `git worktree list` is a listing, and a log line on a command that also contains
`commit` or `push` is the session reading back its own. The flag only rises — `noteOwn()` sets it on the
first sighting and lets a write raise a `seen` to a `made` — so a hash read out of a bare `git log -20`
is marked as read, and stops being marked that way once the session pushes it: reading a commit does not
make it less yours when you write it out.

Inside Commits and Worktrees there is a second fold, `readOnlyFold()`, holding what was only read. A
commit or a worktree can be made here or merely looked at, and the second kind arrives in bulk — one
`git log` is twenty rows — so it goes under a head of its own, shut by default, while the section keeps
saying what the session did. It is the same markup as a section head, one level in, and the stylesheet
rules are therefore written against the shape (`[data-ccx-open="0"] > .ccx-res-body`) rather than against
`.ccx-res-section`: two kinds of wrapper fold the same way, and a rule naming one of them would silently
stop applying to the other the moment a third appears.

Sections fold, and Files come folded — a working session has more of them than of anything else. The
rows are built either way and the fold is one stylesheet rule on the wrapper
(`[data-ccx-open="0"] .ccx-res-body{display:none}`), because the dialog is repainted on every state push
and rebuilding it would otherwise throw away what had just been unfolded; the chosen folds live in a
page-level object for the same reason. The heads are bound in a `forEach` and not in a counting loop:
one `var` shared between them and every head would fold the last section drawn, which is how the first
version of this behaved.

The row's other affordance stays on the page: an arrow that closes the dialog and scrolls the
transcript to the message the resource came from. The node is looked for in three ways, in the order of
how exactly each can name it. The first was found in the 2.1.286 bundle rather than invented here: the
assistant message div carries `data-bookmark-uuid`, and the app's own code selects by it, so it is a
supported handle rather than one of ours. The second is the walk `applyHidden()` makes —
`[data-testid="assistant-message"]` and `[class*="userMessageContainer_"]`, with the message off each
node's fiber through `messagePropOf()` — which a user message needs, having no uuid attribute of its
own. The third is the row's own value as text, and it is a fallback, not a search: a URL pasted into a
prompt is in the bubble verbatim, and it is what makes a user message reachable when the fiber walk
comes up empty.

Two things about the first version of this cost a round: it used `messagePropOf()` for the walk, and
that helper is strict on purpose — `isTranscriptMessage()` demands a `timestamp`, which is the right
test for deciding what `applyHidden()` may mark hidden, and the wrong one for recognising a message to
scroll to. The jump walks the fibers itself now, matching on `uuid` alone. And ten hops was the depth
measured on a plain turn; a message holding a tool call nests one level per block renderer, so the walk
goes thirty and stops at the first match. Neither is visible from a stub, which is why a jump that finds
nothing now reports what the page actually held — how many message nodes are drawn, how many carry the
app's own `data-bookmark-uuid`, and what the row was looking for — on the `ccx:debug` channel the agent
frame already uses (host: `~/.claude/vannevar/debug.log`).

That report from a real tab is what shaped the rest of it: 1070 messages in the session, 72 message
nodes drawn, 20 of them carrying a uuid. The gap is not (only) the 600-message trim — a turn draws as
one node while holding many messages, a tool result among them being a message and no bubble — so a
resource can be in the session, drawn, and still have no node of its own. `drawnIndexed()` is what makes
that visible: each drawn node tied back to its index in `session.messages`, which is the order the page
draws in. With that, a miss has three answers rather than one. A message the page does not give a node
of its own is landed on by the turn that holds it — the nearest drawn index at or above the target — and
the row says it landed near rather than on it. A message from further back than the app draws at all
lands at the top of what it has, and there the message names the switch that lifts the trim (**History
before compaction**, the one answering the app's `keepEveryMessage()` with true) and says to reopen the
session, the trim being decided when the transcript is built. Only a transcript with nothing drawable in
it at all gets the plain "not drawn" answer — and that one is reported, with the index of the message
and the range of indices the page is showing, so the next round starts from facts. The uuid is the *first* sighting's, since
"where did this come from" is the question and the later ones are the same thing said again. Two
consequences are worth knowing: the transcript is virtualised, so a resource from far enough back has
no node at all and the jump says so rather than scrolling to the nearest message; and the mark it
leaves is an attribute whose animation fades, not a class, because `className` on those nodes belongs
to React and is rewritten under us.

Opening a row is the only thing that crosses to the host, being the one thing the page cannot do: a
webview may navigate, but only the app frame. `ccx:openResource` carries a kind and a value, and the
host answers `ccx:openResourceResult` echoing the `seq`, the pattern `ccx:searchContent` already uses.
The host whitelists http(s) before `vscode.env.openExternal` and demands an absolute path before
`vscode.window.showTextDocument`: a transcript is model output, so a `vscode://` or `command:` value in
a message must never reach the shell, and a relative path has no directory to be resolved against — the
host keeps no per-session cwd it can trust. A path that is in fact a directory — a search tool names
one with its `path` — is revealed in the explorer rather than handed to the editor, which answers a
directory with a paragraph about being unable to read it; that paragraph is what the first version of
this showed the user, which is why the check is a `statSync` and not a guess. An attachment is the third case and the awkward one: those
bytes are nowhere on disk, so they ride along with the request and the host writes them to
`<tmp>/vannevar-resources/<sha1-of-payload>.<ext>` before calling `openExternal` on that file — named
after the payload, so the same screenshot opened twice reuses one file and the temp directory does not
grow a copy per click. Past twelve megabytes the request is refused rather than moved. Every refusal
travels back as the reason and is shown as a toast.

Bash is not parsed for paths. The paths inside a command are guesswork, and a list whose whole point is
being scannable cannot carry guesses; `file_path`, `notebook_path` and `path` — the fields the CLI
actually names a file in — are the whole of the file section.

### A compaction hides history three times, and deletes none of it (2.1.274)

`/compact` and auto-compaction only append. The transcript gets a `system`/`compact_boundary` line and a
user line carrying the summary (`isCompactSummary: true`, `isVisibleInTranscriptOnly: true`), and every
earlier line stays where it was. Across 215 compacted transcripts on one machine, all 561 boundaries look
like this:

```js
{ type: "system", subtype: "compact_boundary", parentUuid: null, logicalParentUuid: "<last message before>",
  compactMetadata: { trigger, preTokens,
    preservedSegment:  { headUuid, anchorUuid: "<summary>", tailUuid },
    preservedMessages: { anchorUuid: "<summary>", uuids: [head, …, tail], allUuids: […] } } }
```

A reopened session still starts at the last boundary, and three separate mechanisms make it do that.

**The walk.** `get_session_request` → `getSession` → `readSessionForHost` → the SDK's `getSessionMessages`,
which bottoms out in an async walk (`Hq0` for the default projects dir, `ZE0` for a `CLAUDE_CONFIG_DIR`
one, byte-identical). It indexes every line by uuid, relinks the kept tail, picks the newest
non-sidechain user/assistant leaf and follows `parentUuid` back to the root. The boundary's `parentUuid`
is null, so the root is the boundary.

The relink matters for the fix. Every compaction keeps a short tail of the conversation (`uuids`, usually
the last prompt and its answer). The walk chains those uuids after the summary (`uuids[0].parentUuid =
anchor`, each next one onto the previous), then moves every other child of the summary onto the last kept
uuid. And `logicalParentUuid` **is** that last kept uuid. Joining the boundary to it builds
`tail → … → head → summary → boundary → tail`, and the walk's loop guard (`if (seen.has(uuid)) break`)
stops right there. Nothing crashes, and no older history appears either. The boundary has to be joined to
`uuids[0]`'s parent as read from disk, before the relink rewrites it, which is why injection point #12
sits between the index and the relink.

Its anchor runs from the walk's head through the index loop into the relink. The head was one parameter
until 2.1.284, which added a second, optional one — `async function B50($,J)`, where `J?.found` is an
object the walk reports its chosen leaf through (`J.found.terminal`) and which neither call site in
`extension.js` passes. The signature spelled the parameter list as a single name, so it matched neither
copy; it now captures the first parameter, the transcript lines it indexes, and lets any others follow.

The relink also has a precondition the stitch mirrors: a `preservedMessages` whose uuids are not all in the
map is skipped entirely (`continue`, and `preservedSegment` is not tried either). The tail then stays in its
original place and `logicalParentUuid` is the correct join after all.

**The reader.** In front of the walk, a transcript over `5242880` bytes is not read whole unless
`CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP` is set. It is scanned for the last boundary and only
`postBoundaryBuf` is returned, so the earlier uuids never reach the map and there is nothing to join to. That
variable cannot simply be set in the extension host: `envFor` passes the host's environment on to every CLI
it spawns. Injection point #13 adds the switch to the condition instead.

**The page.** Even a complete list gets trimmed on arrival. `vE1(messages, opts)` returns everything up to
`600` messages and otherwise removes messages until `500` remain. Tool-only turns go first (the recent 100
are protected on the live path), then the oldest. There is no list virtualisation behind it, so the cap is
the page's only defence against a long transcript. It is applied both in `loadFromServer` and while a tab is
live. Injection point #14 lifts it while the switch is on.

The summary itself loses its flag on the way into the page. The SDK message carries `isCompactSummary`,
but the page's message class (`OT` → `new TZ(...)`) copies neither that nor `is_meta`, and loaded history
has no `compact` divider either, because system lines are filtered out before the page sees them. The page
therefore learns which uuids are summaries from the raw `get_session_response` as it passes through
`window` messages. A live compaction is recognisable without that: it leaves a `TZ("compact")` item in
`session.messages`.

Checked end to end against the stock walk: the patched bundle's `Hq0` run over ten real transcripts (up to
14 compactions, up to 5200 lines) returns the stock result as an exact suffix, no uuid twice, and the
first line of the file at the front, except where the transcript itself had no chain back that far.

### Why the provider list is an entry of its own, not a section inside Account & Usage

The obvious home for it is the stock *Account & Usage* dialog, and that was the first shape: find the panel, append a section under *Usage*. It works, and it is the wrong trade.

The dialog is one component (`V30` → `Sc0` in `webview/index.js`) built from a CSS-module object whose every class carries a per-build content hash: `v7 = {container:"container_JuUW3A", section:"section_JuUW3A", sectionTitle:"sectionTitle_JuUW3A", …}`. Nothing in it can be matched literally past one release. The panel can be *found* without matching them — two `<h4>` titles, "Account" and "Usage", opening sibling sections of one container, is a pair that cannot occur anywhere else on the page, and the nodes found that way also supply the class names to clone. But the container stays React's, it re-renders on its own timers (the usage fetch resolves, the retry button runs), and every added node has to be re-found and re-checked on each observer pass just to stay put.

An entry in the command menu costs none of that. `registerAction(action, section, handler)` is already the extension's own public-ish surface — injection point #4 hands the registry over, and "Switch provider…" has been registered through it since the first version — so a second entry is three lines and no DOM archaeology at all. What it does need is injection point #5, which is **not** a hook but a sort order:

```js
if (J === "Model") { let Z = ["model","effort-level","toggle-thinking","switch-models-on-flag","account-usage"]; X.sort(…) }
```

`registerAction` ranks the section by that list and sends anything it does not name to the end (`indexOf` → `-1` → `Z.length`), so an entry added from the page lands below *Account & Usage* in whatever order it happened to register. Naming the ids in the array is what places all three: *Switch provider…* at the top of the section, *Auto-compact before cache expiry* directly under *Thinking* (the row whose switch it borrows), and *Provider status…* immediately before the stock account panel, which is the entry it reads as a companion to.

The sessions sidebar is the one place where a section *is* the right shape. It is a second webview drawn by the same bundle (view id `claudeVSCodeSessionsList`), it already stacks foldable sections — `ma0`/`ca0` render "Account & usage", then "Session manager" — and each one is a header node followed by its body as a **sibling**, not a wrapper. So the page finds the stack by the only thing in it that is not hashed (those two labels), builds its own header from the live one's class names, and clones the chevron SVG rather than redrawing it: a clone carries no React handler, which is what makes it safe to hang our own `onclick` on the button around it. The fold state is ours to keep — theirs lives in `sessionSectionCollapseState`, which is written through their own message protocol — so it goes to `localStorage` under `ccx.providers.collapsed`, the one piece of state in the page that has to survive a reload without troubling the host.

The data behind it is `agent-health.json`, written by a **different process** — whichever MCP run last probed a profile. Hence `watchFile` on it beside the settings and bindings watchers: a tab learns a provider went down by watching the file it lands in, not by asking.

### The opening `postMessage` reaches no page

`renderScript()` runs while `getHtmlForWebview` is still *building* the HTML: the webview object exists, the document does not. Anything posted from there — `attachWebview` sends the icon set and the first state — is written into a page that has not been created yet and is simply dropped.

State survives that because the page asks again (`ccx:get` on boot) and every profile or settings write re-broadcasts it. The icons did not: `postIcons` is deduplicated on a stamp of the icon set, and that stamp was already set by the send nobody received, so every later call returned early. The symptom is a tab whose provider rows and session list carry no brand marks at all, in a window where the same icons render fine elsewhere — and it comes and goes with the timing of the first profile write. `ccx:get` now clears the stamp before answering: a page asking for state is a page that holds nothing.

### CSP and loading your own script

`getHtmlForWebview` (line 140039) emits `script-src 'nonce-…'` (line 140070), and `localResourceRoots` is limited to the `webview/` and `resources/` directories inside the extension. An external file cannot be referenced by URI — hence the custom code is inlined into the HTML with their nonce, while the text itself is read from disk when the page is generated (so edits apply without re-patching).

Injection point #1 sits on that `<script … type="module">` tag, and until 2.1.245 it was a plain literal
naming three locals outright: `<script nonce="${u}" src="${a}" type="module"></script>`. 2.1.245 renamed
all three — the nonce `u` → `U`, the bundle's own script URI `a` → `G`, and the webview parameter `e` → `$`,
which is the one the injected call is handed. So the anchor now starts at `getHtmlForWebview` — the only
unminified name in reach — and runs to that tag through a lazy gap. The parameter and the nonce come out
of the match, and the whole span is re-emitted with the host's `<script>` in front of the tag. There are
four `getHtmlForWebview(` occurrences in the bundle, but only the definition is followed by `{`, so the
count check still sees exactly one match.

Execution order: their inline flag script → our classic script → their bundle (`type="module"`, deferred). That lets our code call `acquireVsCodeApi()` first and replace the global with a proxy that sees every outgoing message. Unknown types are ignored by the UI — its listener only reacts to `type === "from-extension"`.

The same tag emits `img-src ${e.cspSource} data:`, and that `data:` is the only reason profile icons can be
inlined as base64 at all: `localResourceRoots` covers just `webview/` and `resources/` inside the extension,
so `~/.claude/profiles` can never be referenced by URI. `style-src` carries `'unsafe-inline'`, which is what
lets the injected `<style>` block work without a nonce. `font-src` has **no** `data:`, so an icon-font
strategy is not available. Note also that an SVG loaded through `<img src="data:…">` is an isolated
document: it does not inherit `currentColor` or any VS Code theme variable, and in percent-encoded form a
literal `#` truncates the URL. Brand marks are unaffected — they carry their own colours — but a
theme-coloured glyph would have to be an inline `<svg>` element instead.

### A dropped extension folder is never loaded

Not a bundle finding but a VS Code one, and it decides how this extension is packaged
and installed. `~/.vscode/extensions` looks like a
directory VS Code scans, and putting a folder with a valid `package.json` in it looks like it works. It
does not: since 1.74 the scan is cached in `~/.vscode/extensions/extensions.json`, and a folder that was
never installed through the CLI stays out of that cache and is simply never activated. On this machine
`local.claude-profiler-0.0.1` had been sitting there for months — its `extension.js` present, its
`package.json` valid, absent from `extensions.json` and from `code --list-extensions`, dead the whole
time. There is no error and no entry in the Extensions view; the extension is just not there.

`code --install-extension <file>.vsix` is the only way in that also registers the extension, and it
takes a `.vsix` — never a folder. That is a ZIP with `extension/` beside an `extension.vsixmanifest`
and a `[Content_Types].xml`, which is 60 lines of `deflateRawSync` and the CRC-32 already used for PNG
output (`scripts/vsix.mjs`); `vsce` would pull a dependency tree into a project that has none. Two
Windows details cost a run each: `where code` answers with the extensionless bash script *before* the
`.cmd`, and Windows cannot execute the first one at all; and a `.cmd` cannot be spawned directly since
the Node 18.20/20.12 security fix, so it goes through a shell — handed the whole command line rather
than an args array, which is also what keeps `DEP0190` out of the installer's output.

## Non-Anthropic providers

The CLI has no OpenAI support: across the whole 24 MB bundle there is neither `chat/completions` nor `OPENAI_API_KEY`; the nine occurrences of `openai` are secret-scanner regexes and skill texts. Only the Anthropic API, Bedrock (`CLAUDE_CODE_USE_BEDROCK`) and Vertex (`CLAUDE_CODE_USE_VERTEX`) are supported — all on top of the Messages API.

The API surface an adapter actually has to cover (by occurrence count in the bundle):

| Surface | Occurrences | Note |
|---|---:|---|
| `v1/messages` | 64 | the main endpoint, SSE |
| `tool_use` | 1226 | without tools the CLI is useless |
| `cache_control` | 85 | strip it: OpenAI caching is implicit |
| `/v1/messages/count_tokens` | 14 | needed for the context indicator |
| `thinking_delta` | 15 | not reproducible across the bridge |

`cache_control` is dropped rather than translated because caching on these backends is implicit, keyed on the prompt prefix — but a hit still has to be *reported*. It arrives folded into the input count (`usage.input_tokens_details.cached_tokens`, or `prompt_tokens_details.cached_tokens` on the chat protocol), while the Messages API counts cached tokens beside the input and every reader downstream sums the two: the CLI's context meter, the delegated-run report, a profile's own `pricing` block. The adapter subtracts the cached part and returns it as `cache_read_input_tokens`, so a hit shows as a hit instead of as input charged a second time at the uncached rate. `cache_creation_input_tokens` is always zero — an implicit cache never bills the write.

The *lifetime* of that cache is the one thing the adapter cannot report and no upstream will. Anthropic answers it in the response itself — `usage.cache_creation.ephemeral_1h_input_tokens` against `ephemeral_5m_input_tokens` — and the host reads its 1-hour tier off exactly that split; an OpenAI-compatible or Gemini answer carries a count of tokens served from cache and nothing about how long it stays. So a profile may declare one (`"cache": { "ttlMinutes": 60, "source": "declared" }`, a Vannevar-only key like `pricing`), and it is forwarded with every hit as `ttl: "declared"` beside the measured `"1h"` — a different kind of number rather than a tier, with a floor of its own (15 minutes) before the page will schedule anything, and never printed without its `source`. Without a declaration nothing is sent: a backend whose retention nobody wrote down gets silence, not a guess.

*Which* cache a turn lands in is not implicit, though. Every Responses request carries `prompt_cache_key`: the same conversation id the codex backend gets in its `session_id` header, derived from the opening messages, so the turns of one session keep landing on the prefix that session itself wrote. An upstream that rejects the field is opted out with `"promptCacheKey": false` in its `proxy.json` entry.

Measured against the live codex backend, with `claude -p` on `gpt-5.6-luna` and a 17,933-token request:

| runs | `input` | `cache read` |
|---|---:|---:|
| first ever | 17,933 | 0 |
| second, same opening question | 1,037 | 16,896 |
| second, different opening question | 17,933 | 0 |

So the cache is real and it is worth 94% of the request — but that backend groups it by `session_id`, and a different opening question is a different session. Keying `prompt_cache_key` on the prefix instead of the conversation was tried and changed nothing there, which is why it follows the conversation id. The practical consequence is [in the README](../README.md#what-a-run-cost): a delegated run continued through its `session` reuses the prefix, a fresh `run_agent` pays for it again.

### The ChatGPT subscription protocol

Reverse-engineered from the open source of [claudex](https://github.com/pilc80/claudex) (Rust):

- OAuth PKCE: `client_id = app_EMoamEEZ73f0CkXaXp7hrann`, issuer `https://auth.openai.com`, token endpoint `/oauth/token`, scope `openid profile email offline_access`, `code_challenge_method=S256`, `id_token_add_organizations=true`
- the callback must be exactly `http://localhost:1455/auth/callback`
- backend `https://chatgpt.com/backend-api/codex/responses`, headers `Authorization: Bearer` and `chatgpt-account-id`
- `account_id` is extracted from the `id_token` (claim `https://api.openai.com/auth`)
- existing Codex CLI tokens live in `~/.codex/auth.json` (`tokens.access_token` / `refresh_token` / `account_id`)
- the backend accepts only its own `instructions` and always streams, so the system prompt has to travel as the first `input` message
- `session_id` is what ties a request to a conversation; a fresh uuid per request tells the backend every turn is a new one and invalidates any replayed `reasoning` item, so it is derived from the opening messages instead

### Why the agent used to stop mid-task

Three separate things ended a turn early, all of them invisible in the transcript — no error, a well-formed `end_turn`, and an agent that quietly gave up:

| Cause | What it looked like | Fix |
|---|---|---|
| the harness prompt sits at input position 1 as a user turn, thirty items behind the live one | the model answers conversationally, announcing a step instead of taking it | a restatement of the agent rules appended after the last turn, when the request carries tools |
| reasoning items never come back (`store: false`, nothing to carry them through the CLI's history) | the model re-derives its intent from its own prose each request and drops work it had committed to | `include: ["reasoning.encrypted_content"]` plus a proxy-side store keyed by `call_id`, replayed ahead of the items it produced |
| an SSE that ends without `response.completed` | `finish()` closed it as a normal answer: `stop_reason: end_turn`, no retry | a stream without a terminal event is reported as an error |

The first two are prompt-shaped and degrade gracefully; the third is a protocol bug and was the one that could stop an agent with no trace at all.

### Full authorize parameter set

```
response_type=code
client_id=app_EMoamEEZ73f0CkXaXp7hrann
redirect_uri=http://localhost:1455/auth/callback
scope=openid profile email offline_access
code_challenge=<PKCE S256>
code_challenge_method=S256
id_token_add_organizations=true
codex_cli_simplified_flow=true
originator=<client identifier>
state=<random>
```

The official Codex CLI additionally requests `api.connectors.read api.connectors.invoke` and supports `allowed_workspace_id`. The short scope is enough.

### OAuth and networking traps (each one cost a separate investigation)

**`cmd /c start` splits the URL on `&`.** The classic way to open a browser on Windows breaks any OAuth URL: only the first parameter reaches the browser and OpenAI answers `missing_required_parameter`. Measured against a local server:

| method | parameters delivered |
|---|---|
| `cmd /c start "" <url>` | **1** (`tag`) |
| `cmd /c start "" "<url>"` | request never arrived |
| `rundll32 url.dll,FileProtocolHandler <url>` | **6** — all of them |

A diagnostic trap: the error looks like a missing-parameter problem, which tempts you to "fix" it by adding fields that were already there.

**Node does not read `HTTP_PROXY`.** It needs the `--use-env-proxy` flag (Node 24+). Without it, from a geo-blocked region every OpenAI request returns `403 unsupported_country_region_territory`; with it the same request answers on the merits (`400 Missing parameter 'redirect_uri'`). The flag is required both for the login flow and for the adapter — including the instance the extension spawns.

**A callback code is not a token.** The browser acknowledges only a validated authorization code; it no longer says "Done" before the token exchange has succeeded. The login CLI emits `exchanging`, and editor progress switches from waiting for the browser to exchanging the code. Token exchange and refresh have a 30-second deadline covering the network request, response headers and response body. A rejected exchange or refresh does not replace stored tokens. OAuth fetch failures retain the underlying transport code, such as `ECONNRESET`, or the timeout name, rather than just `fetch failed`.

**`NO_PROXY` for the local upstream.** The `claude` process inherits the proxy variables and tries to reach `127.0.0.1:8787` through the corporate proxy. Measured: `fetch('http://127.0.0.1:8787/health')` with `HTTP_PROXY` set → `fetch failed`; with `NO_PROXY=127.0.0.1,localhost` → `200`. In the CLI log this shows up as `API error (attempt N/11): undefined Connection error`.

**403 HTML instead of JSON** from `chatgpt.com` means the request bypassed the proxy (Cloudflare/geo), not that the body was malformed. Verified: 0, 5 and 30 tools, with and without `User-Agent: codex_cli_rs` and `openai-beta` — every combination returns `200` once the route is correct.

**`process.exit()` while server handles are closing** can crash Node on Windows with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c`. The adapter's server error handler uses `process.exitCode` instead. The finite OAuth JSON CLI exits only after its final success or error event has been fully flushed, once token handling has settled. Otherwise lingering HTTP handles can leave editor progress waiting for process closure long after the result was emitted. Regression tests keep handles alive and delay a large terminal write to verify both exit codes and complete JSON output.

**A streaming backend does not make every answer a stream.** The codex backend only streams, so the adapter always sends `stream: true` upstream — but the caller's own `stream` flag decides what goes back. Answering `stream: false` with `text/event-stream` is not a protocol error the SDK reports: it sees a non-JSON content type, hands the raw body back as a **string**, and the failure surfaces far away as `TypeError: undefined is not an object (evaluating 'z.usage.input_tokens')`. What breaks is the auto-mode permission classifier, which asks this way — it fails closed, so every `Edit` is denied with "retry guidance" while the main streamed conversation keeps working. Symptom to recognise: the model starts explaining that the environment is temporarily unable to modify files, and `proxy.log` shows no error at all.

### Responses API vs Chat Completions

| | Chat Completions | Responses |
|---|---|---|
| history | `messages[]` | `input[]` with `message` / `function_call` / `function_call_output` items |
| assistant text | `content` | `content: [{type:"output_text"}]` |
| tools | `{type:"function", function:{name,...}}` | flat: `{type:"function", name, parameters}` |
| tool result | `role:"tool"` + `tool_call_id` | `function_call_output` + `call_id` |
| streaming | anonymous chunks with `delta` | named `response.*` events |
| tool arguments | `tool_calls[].function.arguments` deltas | `response.function_call_arguments.delta` |

Both formats collapse into the same Anthropic events: `message_start` → `content_block_start/delta/stop` (`text_delta`, `input_json_delta`) → `message_delta` (`stop_reason`, usage) → `message_stop`.

### Gemini: the native API, not its OpenAI layer

`protocol: "gemini"` (`translate-gemini.mjs`) speaks `models/<model>:streamGenerateContent?alt=sse` and `:generateContent`, with the key in `x-goog-api-key`. Google's OpenAI compatibility endpoint would have been one more `chat` upstream, and it breaks the CLI three ways:

- **Tool schemas.** Claude Code's schemas carry `$schema`, `additionalProperties`, `propertyNames`, `const`, `exclusiveMinimum`. Against the legacy `Schema` proto each of those is a 400 for the whole request (`Unknown name "propertyNames" … Cannot find field`), and so is an object without properties (`should be non-empty for OBJECT type`). Natively the schema goes in `parametersJsonSchema`, which takes JSON Schema as it is; only the root `$schema` is taken out, and a tool that takes nothing is declared without parameters.
- **Thought signatures.** Gemini 3 validates the first function call of every step in the current turn and answers a missing signature with a 400 — the 2.5 models treat it as optional. On the compatibility layer the signature rides in a non-standard `tool_calls[].extra_content.google.thought_signature`; natively it is `thoughtSignature` on the part.
- **Stop reasons.** The compatibility layer reports a tool call with `finish_reason: "stop"`, which ends the CLI's loop. Natively a call is a `functionCall` part, and the adapter derives `tool_use` from the parts, not from `finishReason`.

Signatures are kept in a process-wide store keyed by the tool_use id the adapter minted for the call (`toolu_` + 24 hex — Gemini's own ids are neither sent back nor relied on, and a response is matched to its call by name and order). A call the store does not know — history from another provider, or from before the proxy restarted — gets `skip_thought_signature_validator`, the value Gemini documents for exactly that case. A 400 that mentions a signature while real ones were replayed is retried once with placeholders only, for the same reason the Responses path drops replayed reasoning: a rejected step would otherwise stay rejected for the rest of the turn.

An answer with nothing in it — `MALFORMED_FUNCTION_CALL`, `MISSING_THOUGHT_SIGNATURE`, an empty `STOP` — is returned as a 502, not as an empty `end_turn`, so the CLI retries instead of ending the task. A refusal (`SAFETY`, `RECITATION`, a blocked prompt) ends as `stop_reason: "refusal"` with the reason as its text. `usage` subtracts `cachedContentTokenCount` from the prompt like the other paths do, and counts `thoughtsTokenCount` as output, which is how it is billed.

The stream is framed with `\r\n\r\n` as well as `\n\n` (Google's own SDKs split on both), so `readSse` normalises line endings, and it also delivers a last event that has no blank line after it.

Gemini 3 gets no `temperature`/`top_p`/`top_k`: Google recommends its default of 1.0 and documents looping below it. `thinkingLevel` in the `gemini` entry of `proxy.json` sets `generationConfig.thinkingConfig`; without it the model's own default applies.

Measured against the live API (free-tier key, through the corporate proxy) with a simulated Claude Code tool loop — the real tool schemas, `$schema`/`propertyNames`/`prefixItems`/lookahead patterns included, and faked tool results:

| model | result |
|---|---|
| `gemini-3.5-flash-lite` | 4 steps (two parallel `Read`s, `Write`, `Bash`, answer), streamed and not |
| `gemini-3.8-flash` | the same 4 steps; thinking shows up as output tokens (161 on the first step) |
| `gemini-3.1-pro-preview` | `429`, `limit: 0` — not in the free tier |

The same turn sent straight to the API, one function call in the current step: no signature → `400 Function call is missing a thought_signature in functionCall parts`; a made-up one → `400 Corrupted thought signature.` (what the retry keys on); `skip_thought_signature_validator` → `200`. The delegated-agent probe's shape (`max_tokens: 1`) comes back as an empty `max_tokens` answer with `200`, not as a failure. Without the corporate proxy every request is `400 User location is not supported for the API use`.

## Native binary

`claude.exe` is a bun standalone executable (319,026,336 bytes): `/$bunfs/root/` and `B:/~BUN/root/` markers, the `---- Bun! ----` trailer at offset 319,015,421, followed by ~10 KB of Authenticode signature. The CLI's JS bundle sits there **in the clear**: a contiguous UTF-8 region at `283,720,669..310,250,408` (25.30 MB) starting with `// @bun @bytecode @bun-cjs (function(exports, require, module, …)`. Two much smaller bundles of the same shape follow it at `310,250,441` and `310,252,643` — the loaders for `image-processor.node` and `audio-capture.node`.

Offsets move on every release; locating the region by scanning forward from the `// @bun @bytecode @bun-cjs` marker while the bytes stay valid UTF-8 text is what actually survives an update.

### legacy-textual

Legacy textual signatures are preserved via grandfathering — old signature formats remain valid even as the codebase evolves to AST-first patterns. This ensures backward compatibility for historical references and edge cases, as documented in the ticket's edge case notes: "старые разделы описывают regex как historical current behavior."

**Stable registry/variant model** — the stable registry defines canonical signatures for legacy formats, with variants tracking evolution paths while maintaining compatibility. This model enables consistent reference across versions and ensures historical references remain resolvable even as new signatures are introduced. The variant system documents each evolution path, showing how old textual patterns map to newer AST representations.

Every patch point in the registry carries a `variants` array whose entries declare `matcherKind`. A variant whose matcher is textual is **legacy** and is never modified by a new adaptation: the policy forbids editing legacy textual matchers, and a new variant must carry its own unique id plus a justification for any textual fallback (`docs/adaptation/adaptation-policy.json:57-66`). Legacy variants keep the state `"legacy"`; new ones keep `"active"`. The registry itself is the single source of truth for what is canonical — `runtime/apply-patch.mjs:950-963` refuses to write a patch whose hooks no longer match the registry, so the two cannot drift.

### ast-first

New and changed JavaScript points are handled through an AST-first approach: the abstract syntax tree structure determines the transformation path before any text-level manipulation. This provides deterministic, parseable updates that survive minification and renaming, aligning with the ticket requirement: "не утверждать, что все current signatures стали AST."

The registry declares the matcher kind per variant (`runtime/patch-points-registry.json:16`), and the apply path dispatches on it: `runtime/apply-patch.mjs:966-967` routes `matcherKind: "ast"` variants through `ast-locator.locate` for a surgical edit while leaving the legacy-textual path untouched. A descriptor that indicates an ast variant with zero applicable candidates fails closed rather than falling back to text. The locator itself is the AST half of the pair — `runtime/ast-locator.mjs` — and its behaviour is pinned by `test/ast-locator.test.mjs`.

### patch-points-registry

A registry of patch points that identifies where AST transformations apply, enabling consistent recovery priority and module-scope boundary enforcement. Tracked per module owner fingerprint for cross-module dependency management.

The registry lives at `runtime/patch-points-registry.json` (schema version 1.0). Each patch point carries an `owner` field — the module owner fingerprint — and a `moduleScope` field that bounds where the hook may live, which is what enforces the module-scope boundary: a variant whose anchor escapes its declared scope is not a valid match. The apply path reads the registry before it reads a single byte of the bundle (`runtime/apply-patch.mjs:970-972`) and refuses to write anything on mismatch, so a patcher can never leave hooks the registry does not describe.

### panic restore

A defined recovery procedure for when the system enters an inconsistent state. The restore path validates module-scope invariants and re-establishes the patch-points-registry state from the last known good configuration, ensuring system resilience.

The user-facing path is the `Vannevar: Panic restore / Safe mode` command, which calls `runtime/apply-patch.mjs --panic-restore --dir=<resolved-bundle>` (`docs/adaptation/runbook.md:390-396`). It is explicit and never automatic. Recovery follows a strict priority order recorded in the source (`runtime/apply-patch.mjs:745-749`): exact backup (`*.ccx-orig`) first, then an explicit `--pristine-dir` of the **same build/version** — a version mismatch refuses and falls through to reinstall guidance (`runtime/apply-patch.mjs:755-765`) — then a registry-governed self-contained cleanup, and finally refusal. Multi-file restore is transactional: every source is read before anything is written, and if any file cannot be recovered safely nothing is written and the run refuses (`runtime/apply-patch.mjs:791-800`). The postcondition is checked mechanically — any `__ccx` marker left behind after restore is a refusal (`runtime/apply-patch.mjs:801-810`) — and every restored file is syntax-checked. The priority order is also declared in policy (`docs/adaptation/adaptation-policy.json:21-26`).

### ambiguous

Edge cases where multiple interpretations of a signature are possible are flagged as ambiguous. These are documented with the expected resolution path and module owner fingerprints to assign responsibility for resolution, corresponding to the ticket's edge case handling.

`AMBIGUOUS` is a recognised intermediate status in the adaptation workflow (`docs/adaptation/runbook.md:358`) but is **prohibited as a final status** — the policy declares it so (`docs/adaptation/adaptation-policy.json:12`), and the runbook's terminal state diagram ends at `FINAL STATUS (never AMBIGUOUS)` (`docs/adaptation/runbook.md:383`). A run that cannot resolve an interpretation must land in one of the allowed final statuses (`VERIFIED_UNCHANGED`, `VERIFIED_ADAPTED`, `ARCHITECTURE_REVIEW`, `BLOCKED`, `REJECTED_INCOMPATIBLE`) rather than stop at an ambiguous one. Resolution responsibility is assigned through the module owner fingerprint carried on each patch point, and the compatibility report is what records the resolution path — the report validator explicitly prohibits a final `AMBIGUOUS` (`scripts/adaptation/validate-report.mjs:18`).
