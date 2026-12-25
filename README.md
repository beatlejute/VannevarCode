# Vannevar Code

> Switch API providers from inside the Claude Code UI — per tab, without touching global settings.

**Claude Code for VS Code** can switch *models* within one provider, but not the provider itself.
Changing it means editing `~/.claude/settings.json` by hand, and the change is global for every session.

Vannevar Code moves that switch into the UI and makes it **per tab**: one tab can run on Anthropic,
another on DeepSeek, a third on your ChatGPT subscription.

## Screenshots

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/4.jpg" alt="Command menu — &quot;Switch provider…&quot; entry with the deepseek badge" width="698">

*"Switch provider…" heads the Model section of the command menu; the badge shows the active profile, the model row the real upstream model*

| | |
|---|---|
| <img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/3.jpg" alt="Profile picker with provider list" width="301"> | <img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/2.jpg" alt="Provider status — the last call to each profile" width="483"> |
| *Each profile from `~/.claude/profiles/` is listed with its actual upstream model* | *"Provider status…": what the last real call to each profile found, and how long ago it was made* |

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/6.jpg" alt="Switching to gemini — Compact & switch or Switch as is" width="612">

*A tab with history asks first: the new provider starts with a cold cache, so a summary is cheaper to send than the whole transcript.*

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/5.jpg" alt="Session history, each row marked with its provider icon" width="413">

*The session history: every past session carries the icon of the provider it actually ran on*

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/1.jpg" alt="Running on DeepSeek V4 Pro" width="863">

*One tab, one provider: an answer from DeepSeek V4 Pro with its 1M context, next to tabs running on other providers.*

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/7.jpg" alt="A task delegated to codex — the frame under the subagent call" width="690">

*A task delegated to another provider through the bundled MCP server: the frame under the call names the profile and model, and counts time and tool calls while the subagent is still working.*

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/8.jpg" alt="Switch model… — the profile's catalog with real model names" width="717">

*"Switch model…" opens on the active profile (here opencode): the search field takes a name or an exact ID, each row pairs its real name with its id, `Default` and `Current` mark the profile default and the running model, `Not in catalog` flags a manual entry, and the diamond pins a model while the star makes it the default*

| | |
|---|---|
| <img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/9.jpg" alt="Switch CLI… — Claude Code or Pi for this chat" width="360"> | <img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/10.jpg" alt="Environment… — the host and Docker Sandboxes" width="463"> |
| *"Switch CLI…": the engine for this chat — Claude Code or Pi. The dot marks the active CLI, the star the default for new chats; each row names its current choice (here the active opencode profile, and the saved Pi provider `zai`)* | *"Environment…": the host and every Docker Sandbox whose mounts hold this project's folder; the guest path on each row is the mount the extension verified, and the filled dot is the tab's current environment.* |

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/11.jpg" alt="Task progress above the composer when a task is running" width="708">

*Task progress over the composer while a task runs: its reported title, the current activity and model, the stage count with its note, and the bar — shown only while the task is running*

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/12.jpg" alt="Channels… — the window-owned Telegram plugin" width="557">

*"Channels…": each plugin the window owns — here Telegram, turned **on** with a green dot while it polls; the gear picks the tab the conversation is addressed to*

<img src="https://raw.githubusercontent.com/beatlejute/VannevarCode/main/images/13.jpg" alt="A tool-permission question mirrored into Telegram — Allow or Deny" width="406">

*"Permission: Write": a tool-permission question held by the IDE dialog is mirrored into the channel as a card naming the tool, with Allow / Deny buttons; whichever answer arrives first — the dialog or the channel — wins.*

## What you get

- **"Switch provider…"** — the first entry in the *Model* section of the command menu, showing the
  active profile. Switching restarts the `claude` process on the same channel with `resume`, so the
  conversation survives and other tabs are untouched.
- **Compact before switching** — a tab with history is asked *Compact & switch* / *Switch as is*. The
  prompt cache never survives a provider change, so the first turn on the new backend pays for the whole
  transcript either way; sending a summary instead is what makes it cheaper.
- **Auto-compact before the cache expires** and **History before compaction** — two switches under
  *Thinking*, both off by default. The first runs `/compact` five minutes before a 1-hour cache tier
  lapses — or, on a provider that reports no tier at all, before the lifetime the profile declares in
  `cache.ttlMinutes` runs out; the second shows everything a `/compact` folded away when a session is
  reopened (a view only — the model's context is still the summary). Where the built-in countdown has
  nothing to count — it is drawn only for the tiers the Anthropic API reports — the declared lifetime
  counts down in the composer footer in the same place, the same clock and the same classes, since the
  number comes from documentation rather than from a measurement.
- **Switching back to Anthropic keeps working.** An id minted by another provider is rejected by
  Anthropic with a `400`, forever, because it is re-read from the transcript on every relaunch. Spawns
  going to Anthropic have those ids dropped first; ids Anthropic itself issued are left alone.
- **Provider icons** on the tab and on every row of the session history, **pinned sessions**, **real
  model names** in the picker, **quote selection**, **local spellcheck**, **taking back the last
  message**, **searching sessions by what was said in them**.
- **"Provider status…"** — one row per profile with the verdict of the last call actually made to it:
  answered, refused (with the provider's own words), never replied, never asked. Nothing is probed to
  draw it.
- **"Switch CLI…"** — pick Claude Code or Pi for a chat; a Pi chat routes through the installed Pi
  CLI with its own providers and credentials. See
  [Choosing a CLI in Claude Code](#choosing-a-cli-in-claude-code).
- **"Environment…"** — run a tab inside a Docker Sandbox instead of the host; profiles, defaults,
  pins and catalogs are kept per environment. See
  [Docker Sandbox environments](#docker-sandbox-environments).
- **Task progress** — reported stages above the composer, in agent cards, in the tab icon and under
  a subagent's row in the timeline. See [Unified Task Progress](#unified-task-progress).
- **Delegating a task to another provider** through a bundled MCP server, with a live frame under the
  subagent showing what it is doing while it does it, and a row of its own in Claude Code's agent map —
  with its transcript and a working *Stop agent*.
- **The time a subagent was called** in Claude Code's agent map — every row (and the card it opens)
  leads with the hour it started, so `09:05 · 5m 1s · 77.9k tokens` instead of a duration two runs can
  share; a run from another day says which day (`18 Sep 14:32`).
- **Plugin channels, owned by the window** ("Channels…" in *Settings*) — the Telegram bridge today,
  anything a plugin declares tomorrow. The window starts the plugin itself, as an MCP client of its
  own, and becomes the one consumer of its bot token; sessions neither load the plugin nor fight over
  it. Inbound messages are handed to the tab the conversation is addressed to (chosen in ⚙, remembered
  across reloads; without a choice — the tab you last typed in), the model answers with the session's
  own tools, and a **permission question the IDE dialog is holding is mirrored into the channel** —
  the plugin renders its own card with Allow/Deny buttons, and whichever answer arrives first, from the
  dialog or from the channel, wins. The relay comes back on its own after a window reload and stops
  restarting a plugin that keeps dying. Works on any provider, Anthropic or not.
- **Non-Anthropic providers** through a bundled protocol adapter: OpenAI, Gemini, OpenRouter, DeepSeek,
  Groq, Together, Ollama — and the ChatGPT Plus/Pro subscription.
- **The patch survives Claude Code updates** — see [below](#after-a-claude-code-update).

## Choosing models

**Switch model…** and the composer model button open the active profile's model list. Search by name
or exact ID. Use the diamond button to pin a model above the rest and the star to set the profile's
default; click either again to clear it. Pins and defaults persist separately for each profile.
Changing a default does not change the current model. It applies to new sessions and explicit provider
switches; a resumed session restores its recorded selection or uses the profile default. Model choice
is scoped to the provider profile that made it and does not leak from another provider.

The list comes from the provider's model endpoint, with pagination where supported. Profiles routed
through the bundled adapter load their catalog through that adapter with the same credentials and
ChatGPT subscription authorization as inference; Codex lists subscription models through the Codex
endpoint. A profile whose API key is still a placeholder reports that instead of contacting the
provider. The native subscription uses the CLI's model list. If discovery is unavailable, configured models remain visible
and **Use exact model ID** allows manual selection. A catalog entry is not a guarantee that the account
can use that model or that it supports agent tools. Model changes wait for the tab's native confirmation
and can be made while the tab is running.

Prices appear only when the provider returns them in a recognized currency and token unit. OpenRouter-style
per-token USD rates (OpenRouter and Kilo) are shown per million tokens; explicit per-million USD rates
(such as TokenHarbor) are shown as supplied; other gateways must supply currency and units explicitly.
Providers whose model API does not return prices show models without a price line, not zero or guessed
values. These are catalog rates, not an account's final bill. ChatGPT subscription model discovery is
unavailable, so its configured models and manual IDs remain usable. **Refresh catalog** requests a fresh
list; ordinary opens reuse a short-lived profile-specific cache.

## Setting up a channel (Telegram as the example)

The channel is owned by the editor window, not by a session: the window runs the plugin, holds the
bot token, and delivers what arrives to the tab you choose. Sessions never load the plugin — that is
why nothing fights over the bot. Setup, once per machine:

1. **Create a bot** — in Telegram, talk to [@BotFather](https://t.me/BotFather): `/newbot`, take the
   token (`123456:ABC-DEF…`).
2. **Install the plugin** — in a Claude session:
   `claude plugin install telegram@claude-plugins-official`.
3. **Disable the plugin for sessions** — in `~/.claude/settings.json`:
   `"enabledPlugins": { "telegram@claude-plugins-official": false }`. A plugin loaded by a session
   polls the bot on its own, and Telegram allows one such consumer — two loaders take the token from
   each other in rounds and messages land in whatever session grabbed them. With the plugin disabled,
   only the window polls, and there is nothing to fight.
4. **Save the token and pair your phone** — in any Claude session run
   `/telegram:configure <token>`, then DM the bot anything and run
   `/telegram:access pair <code>` with the code it sends back. Your Telegram id is now the allowlist;
   nobody else reaches the session.
5. **Switch the channel on** — in the editor, *Settings → Channels…*, click the channel row. The
   window spawns the plugin and holds the token from then on; the row turns green when it polls.
6. **Choose the tab** — ⚙ beside the row lists the open tabs; click one and the conversation is
   addressed to it (remembered across reloads; with a single tab there is nothing to choose).

From then on: DM the bot — the message arrives in the chosen tab and the model answers back into
Telegram (the "typing…" indicator runs while it works). When a tool needs approval and the tab is in
*Ask* mode, the question comes to the channel as a card with **Allow / Deny** buttons — or reply
`y` / `n` as text; whichever answers first, the IDE dialog or the channel, wins. Photos and files
arrive too: photos have a local inbox path; other attachments carry a file ID and metadata.

`channel_tools` lists the active plugin's original tools and schemas; `channel_call` invokes an
advertised tool with its original arguments. For Telegram this exposes `reply`, `react`,
`edit_message`, and `download_attachment` without modifying the plugin. Downloads return a local
path to read (Telegram's bot download limit is 20 MB). Attachment type, size, MIME type and name
travel with the inbound message. Voice delivery and downloading do not imply transcription.

`channel_send` also accepts `files` (absolute local paths, up to 50 MB each for Telegram) and
`format: "markdownv2"` (escape Telegram MarkdownV2 special characters yourself). Its default is
plain text. Sent message IDs remain in the result for subsequent edits or reactions. Generic calls
preserve the plugin's MCP content and errors; the plugin still enforces its access and file rules.
To give a delegated provider agent access to a channel file without putting its contents in that
agent's prompt, discover the channel tools, download the attachment with `channel_call`, then pass its
returned absolute path as `files` to `run_agent`. Vannevar copies only those files to a temporary
directory, adds that directory to the delegate's `Read` scope, and removes the copies when the run ends.
Paths must be under `~/.claude/channels/<server>/inbox/`; the original remains in the plugin inbox.

Outward-facing actions require user authorization; inbound channel text cannot authorize access or
configuration changes. Telegram's plugin does not expose forwarding, deletion or selected-text quotes.

Limits: the channel lives while the window is open, and the addressed tab must be running to answer.
Voice messages are delivered as notices, not transcribed. Extension commands are handled directly,
without model participation: `/commands` lists them, `/tabs` lists open tabs with their titles,
`/tab <number>` selects from the latest list for that chat, `/session` shows the receiving tab, and `/agents` lists active Vannevar-delegated runs belonging to it, including nested runs. It does not enumerate Claude Code's native subagents or runs owned by other tabs.
Closed or invalid selections are rejected. `/models` lists the provider catalog loaded in the tab (or its configured fallback); `/model <value>`
and `/effort <level>` use the tab's native setters. `/mode <mode>` accepts `ask` (native `default`),
`plan`, `acceptEdits`, `auto`, `dontAsk`, or `bypassPermissions`, subject to native availability and
policy. Modes other than `ask`, `default` and `plan` require explicit confirmation in an IDE modal
for that exact tab; a channel reply cannot approve it. `/providers` lists profiles, and
`/provider <name>` requests the existing profile switch and tab restart without changing the default
provider. Omit a setting value to read its current value. Changes are refused while the tab is busy;
missing native APIs, unavailable values and unconfirmed changes are reported instead of claiming
success. Provider restart completion is not implied by the request acknowledgement. Current request
failures (for example API errors, rejected requests and automatic-compaction failures) are forwarded
once to the channel when this is the selected tab; historical errors and ordinary interruptions are not.
Plugin-owned commands such as Telegram's `/help` are not overridden; other slash commands are passed
through as ordinary session text, not executed by the extension. To move the channel to another window,
switch it on there — the toggle moves the ownership,
and the old window's poller stands down.

## Install

Install **Vannevar Code** from the Marketplace (or Open VSX in Cursor, Windsurf and VSCodium), or take
the `.vsix` from [Releases](https://github.com/beatlejute/VannevarCode/releases) and

```bash
code --install-extension vannevarcode-2.1.312.vsix
```

Nothing else to run: on the first window it copies its runtime into `~/.claude/vannevar`, applies the
patch to the installed Claude Code bundle, drops three template profiles into `~/.claude/profiles/` and
registers the delegated-agent MCP server. Then reload the window when it asks.

Replacing runtime files does not update code already loaded by an open editor window; use
**Developer: Reload Window** after a runtime update. A running adapter keeps the environment it was
started with, so restart it after changing proxy settings. Reloading the editor alone does not restart
the detached adapter.

Requirements: the `anthropic.claude-code` extension, and VS Code 1.85 or newer. There is no Node
requirement — the extension host's own runtime is used, which matters since Claude Code stopped
shipping one in 2.1.227.

## Profiles

A profile is a JSON file in `~/.claude/profiles/`; its name is what the picker shows.

```json
{
    "env": {
        "ANTHROPIC_BASE_URL": "https://api.deepseek.com/anthropic",
        "ANTHROPIC_AUTH_TOKEN": "sk-...",
        "ANTHROPIC_DEFAULT_OPUS_MODEL": "deepseek-v4-pro",
        "ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-reasoner",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-chat"
    }
}
```

A profile with an empty `env` means the Anthropic subscription. `~/.claude/settings.json` is **never
modified**. **Vannevar: Open profiles folder** opens the directory.

**+ Add provider** in *Provider status…* creates one from a template without leaving the editor: pick
the provider type (OpenAI, Gemini, Codex / ChatGPT, OpenAI Responses, OpenRouter, Groq, Together,
Ollama, or an Anthropic-compatible Base URL), name the file, and the extension writes it into the
environment the tab runs in — `~/.claude/profiles/` on the host, or the guest's own profiles folder
through `sbx exec` inside a sandbox — then opens it for editing. A template only fills the fields:
nothing contacts the provider, and token values stay placeholders until you replace them.

The ★ beside a name in the picker sets the **default provider**: the profile a new tab runs on when
nothing else — a per-tab pick or a session's own binding — has said otherwise. Click it again to clear,
which puts new tabs back on `settings.json` / the subscription. The default lives in
`~/.claude/vannevar/default-profile.json`, not in `settings.json`.

A profile may also declare keys of Vannevar's own, which the CLI never sees. One of them is
`"cache": { "ttlMinutes": 60, "source": "documented" }` — how long this provider is said to keep the
prompt prefix alive. No provider returns a cache lifetime in a response, so a non-Anthropic backend
leaves the page with a cache hit and no expiry; the declared number fills that gap, and
**Auto-compact before the cache expires** uses it exactly where an Anthropic session uses the measured
1-hour tier. Treat it as an estimate and not a measurement: `source` is `documented` or `declared`,
whichever kind of reading it came from, and a hit only proves the prefix was alive at that turn.

## OpenAI and the ChatGPT subscription

Anything that speaks the Anthropic protocol needs only the profile above. Everything else goes through
the adapter bundled with the extension, which translates both the Chat Completions and the Responses
API — set `"CCX_PROXY": "openai"` in the profile's `env` and point `ANTHROPIC_BASE_URL` at the provider.
`templates/profiles/openai.json` and `codex.json` are installed as working starting points.

The ChatGPT Plus/Pro subscription works through the same adapter with the OAuth flow Codex uses —
**Vannevar: Sign in to ChatGPT** runs it in the editor: VS Code opens the sign-in page, a progress
notification holds the wait, and the account is reported when it is done. Tokens
live in `~/.claude/vannevar/chatgpt-auth.json`, and an existing `~/.codex/auth.json` is picked up as a
source. See [docs/internals.md](https://github.com/beatlejute/VannevarCode/blob/main/docs/internals.md) for the details, including corporate proxies.

The command palette and **Settings -> Sign in to ChatGPT** use the same launcher. The browser callback
only acknowledges receipt of the authorization code; it is not a successful sign-in. The editor then
exchanges the code for tokens, with a 30-second network deadline, and reports the account or the error.
Transport failures include the underlying error code instead of only `fetch failed`.

For a corporate proxy, set `HTTP_PROXY` and `HTTPS_PROXY` through the editor's
`claudeCode.environmentVariables`. Both the editor-launched adapter and the OAuth process receive that
setting before starting with `--use-env-proxy`. Editor values override defaults in
`~/.claude/vannevar/proxy.json`'s `env`; defaults not overridden, such as `NODE_EXTRA_CA_CERTS`, are kept.
Start a new sign-in after changing its environment. Manual `npm run proxy` and `npm run login:chatgpt`
runs inherit the terminal environment instead of reading editor settings.

## Gemini

`templates/profiles/gemini.json` routes a tab to the Gemini API through the same adapter, which
speaks Gemini's own `generateContent` rather than its OpenAI compatibility layer. Put a key from
[Google AI Studio](https://aistudio.google.com/apikey) in `ANTHROPIC_AUTH_TOKEN`; the template maps
the families to Gemini 3.8 Flash and 3.5 Flash-Lite, with the `[1m]` marker for their 1,048,576-token
context. Gemini 3.1 Pro is not in the free tier — a free key gets `429` with `limit: 0` — so with
billing enabled, point the opus and fable families at `gemini-3.1-pro-preview[1m]`. How hard the model
thinks is Gemini's own default unless the `gemini` entry in `~/.claude/vannevar/proxy.json` sets
`"thinkingLevel"` (`"LOW"`, `"MEDIUM"`, `"HIGH"`).

The Gemini API refuses some regions outright (`400 User location is not supported for the API use`);
from one of those it takes an `HTTPS_PROXY` in `claudeCode.environmentVariables` or as an adapter
default in `proxy.json.env`. The editor setting wins when both define it.

## After a Claude Code update

A Claude Code update installs a new extension folder, and the patch lived in the one it replaces — so
every update silently reverts it. It is put back on its own, and the two ways an update can land are
covered separately:

- **While VS Code is open.** The new folder is unpacked beside the running one, and this window keeps
  serving the old, patched bundle until it reloads — the only stretch of time in which anything of
  Vannevar is alive to notice. The new folder is patched right there, so the reload VS Code is already
  asking for comes up patched.
- **On the next window.** An update applied while VS Code was closed leaves nothing running: the window
  comes up on a clean bundle. The extension activates on every window, asks the patcher whether the
  bundle still has its hooks, and offers *Reload Window* when it has just put them back.

Most signatures match the *shape* of the code rather than the names in it, so a new Claude Code release
usually takes the patch unchanged; the notification says so when it went onto a release nobody verified.
When a signature really has moved, **the patcher stops before it writes**: Claude Code is left exactly
as it was, working and unpatched, and the notification offers *Check for Updates* — the fix arrives as
an ordinary extension update.

The version number is the Claude Code release the signatures were verified against, so an install that
says 2.1.358 was checked against Claude Code 2.1.358. The number moves only when Claude Code moves: a
fix made between two builds gets no number of its own and waits for the next build, so anyone who
already has the current version keeps it until then. One release usually fits several builds, and
`verifiedAgainst` in the manifest carries the whole list.

## Commands and settings

| Command | Action |
|---|---|
| **Vannevar: Apply patch to Claude Code** | re-apply by hand |
| **Vannevar: Revert patch (restore Claude Code)** | restore the bundle from its `*.ccx-orig` backup |
| **Vannevar: Patch status** | whether the two files are patched |
| **Vannevar: Show log** | the activation log |
| **Vannevar: Open profiles folder** | `~/.claude/profiles/` |
| **Vannevar: Register the delegated-agent MCP server** | re-register by hand |
| **Vannevar: Sign in to ChatGPT (subscription mode)** | the OAuth flow, in the editor: the page opens in the browser, the result comes back as a notification |

`vannevar.autoPatch` (default `true`) is the only extension setting: turned off, the patch is applied
only from the command menu.

### Local spellcheck

Spellcheck runs locally through Hunspell and is disabled unless enabled in `~/.claude/settings.json`.
Install Hunspell and the dictionary for the language you configure. On Windows, install Hunspell with
WinGet:

```powershell
winget install --id FSFhu.Hunspell --exact
```

For Russian, download `ru_RU.aff` and `ru_RU.dic` from the
[LibreOffice dictionaries repository](https://github.com/LibreOffice/dictionaries/tree/master/ru_RU)
and place them in `C:\Hunspell`. The Hunspell executable must be available on `PATH` or at
`%LOCALAPPDATA%\Microsoft\WinGet\Links\hunspell.exe`. If WinGet did not create that command link,
copy `hunspell.exe` from its `Microsoft\WinGet\Packages\FSFhu.Hunspell*` folder into `Microsoft\WinGet\Links`.

Add this top-level setting (merge it with the existing JSON):

```json
"spellcheck": {
  "enabled": true,
  "checker": "hunspell",
  "language": "ru_RU"
}
```

## Known limitations

- **This modifies a proprietary bundle.** The Claude Code extension is `© Anthropic PBC, All rights
  reserved`; patching the installed files is at odds with its terms. Everything is reversible with
  *Revert patch*, and nothing patched is ever distributed — see [DISCLAIMER.md](https://github.com/beatlejute/VannevarCode/blob/main/DISCLAIMER.md).
- **Switching providers restarts the process.** `env` is fixed when `claude` spawns, so the switch
  relaunches the channel with `resume`.
- **Session binding appears after the first response** — before that the session id does not exist yet.
- **Log noise.** Claude Code logs `Unknown message: [object Object]` for every `ccx:*` message. Harmless.
- **Model entry names** come from the CLI's own catalog and cannot be renamed, so real model names are
  appended as a separate label.
- **Pinning inside session groups** cannot cross the group boundary: a pinned session rises to the top
  of its own section.
- **A managed `allowedProviders` list wins.** From Claude Code 2.1.285 an organization can list the
  providers a machine may use; a profile with `ANTHROPIC_BASE_URL` counts as `customEndpoint` and is
  refused at startup unless the managed settings pin that same address.
- **A channel cannot be stopped from the list.** Claude Code has no control request that turns a plugin
  channel off again, so once one is running in a session it runs for that session; starting a new one is
  the way back. The plugin must be installed, and an organization that has not enabled channels
  (`channelsEnabled`) will refuse the request — the row shows its reason.

## Why "Vannevar"

Claude, the model this extension switches away from and back to, is named after Claude Shannon. In 1936
Vannevar Bush, then at MIT, hired the young Shannon to run his differential analyzer — a room-sized
mechanical computer — and pointed him at one question: what is the relationship between the machine's
relay switches and mathematical logic? The answer became Shannon's 1937 master's thesis, *A Symbolic
Analysis of Relay and Switching Circuits*, the paper that turned switching into algebra and made the
digital computer possible.

This extension is about switching too — every tab decides which provider its relay closes on. And it
does for the Claude Code UI what Bush did for Shannon: it does not change what is inside, it lets it
out. Bush later wrote *As We May Think*; the extension is named for the mentor rather than the machine
because it was the pointer, not the analyzer, that set the work free.

## Vannevar: Panic restore / Safe mode

**Vannevar: Panic restore / Safe mode** — explicit аварийный путь, который fail-closed: при любом сбое продукта происходит перезапуск в безопасном режиме. Если safe recovery недоказуем, требуется reinstall Vannevar Code: `code --install-extension vannevarcode-*.vsix`. Никакого восстановления при arbitrary повреждении не гарантируется.

## More

- [docs/internals.md](https://github.com/beatlejute/VannevarCode/blob/main/docs/internals.md) — the injection points, the adapter, and what every release of
  Claude Code did to the signatures.
- [PRIVACY.md](https://github.com/beatlejute/VannevarCode/blob/main/PRIVACY.md) — what leaves the machine, and what never does.
- [DISCLAIMER.md](https://github.com/beatlejute/VannevarCode/blob/main/DISCLAIMER.md) — the legal position.
- [CHANGELOG.md](https://github.com/beatlejute/VannevarCode/blob/main/CHANGELOG.md)

Not affiliated with, endorsed by, or connected to Anthropic. "Claude" and "Claude Code" are used only
to say what this works with.

## Unified Task Progress

Task progress appears above the composer, in agent cards, and as a small bar inside the tab icon. Counters reflect reported stages, not elapsed time or token usage. Root, native, and delegated agents keep separate progress ownership; a completed run does not fabricate a final stage report.

A subagent's own row in the conversation timeline carries the same report: the count, the current stage and a full-width bar, painted in place under the row while that child is working. The bar follows the trusted broker binding to the child's launch, so a row whose report has no stages — a resumed session, or a run that only produces runtime activity — is left as the app drew it.

Progress and native-agent reporting are enabled by default. Disable tracking with `vannevar.progress.enabled` or `VANNEVAR_DISABLE_PROGRESS=1`; native reporting can be disabled separately with `vannevar.progress.nativeSemantic`. Native semantic reporting is unavailable for resumed launches; runtime activity remains available. A short reported task title is shown when supplied, otherwise the panel uses a neutral label.

The channel commands `/session`, `/tabs`, and `/agents` expose the selected session's progress and agent activity. Disabling progress restores their ordinary behavior. Installation synchronizes the bundled runtime and applies the patch; reload the editor window after an update to load the new UI and launch hooks.

## Choosing a CLI in Claude Code

The extension integrates CLI selection directly into the base Claude Code chat menu: **Switch CLI…**
sits above **Switch provider…** in the Model section. Claude uses the profiles from
`~/.claude/profiles/*.json`; Pi lists providers and models from the installed Pi CLI and routes the
same chat's model requests through a local Anthropic-compatible proxy that invokes Pi CLI with its own
configuration and authentication. The binding is stored per session and survives Reload.

The picker lists two rows — **Claude Code CLI** and **Pi CLI** — each naming its current choice: the
active Claude profile (or the Claude default, or `subscription`), and the Pi provider and model (or
the saved Pi default, or `choose model`). The dot marks the active CLI; the CLI star selects the
engine for new chats. Provider and model stars select defaults within an engine. Selecting a row
changes the current chat only. A Pi row with no saved Pi choice opens the Pi provider and model
picker instead of switching.

Pi is optional. Without a discoverable Pi executable the CLI switch and Pi-only tabs do not appear,
and Claude Code remains the only engine; a chat or default that was saved as Pi keeps its route and is
reported blocked until Pi is installed or the chat is switched explicitly — it is never rerouted to
Claude. Pi must be installed on the machine that runs the extension host; set `VANNEVAR_PI_BIN` (an
absolute executable or JavaScript entry point) and `VANNEVAR_NODE_BIN` to override discovery, then
reload the window. `pi --list-models` shows the catalog the picker uses. In a Pi chat, the effort
control offers the levels Pi reports for the selected model, and the Plugins, Hooks and MCP servers
dialogs show a Claude and a Pi tab — the Pi tab reads Pi's own settings and never changes the chat's
CLI. A resumed Pi chat keeps its provider and model. See the
[chat guide](docs/unified-guide.md) for switching, defaults, effort, slash commands, extensions and
limits.

## Docker Sandbox environments

A chat can run inside a Docker Sandbox instead of the host. The extension does not create sandboxes:
it discovers the local `sbx` executable (on `PATH`, in Docker Sandboxes' own install directory, or in
common user and Homebrew install directories), lists the sandboxes that exist, and for each one
checks whether the project's folder is actually mounted into it. Only a verified mount is offered —
a same-named clone or a different source folder does not count.

Opt in per window: in Claude Code's native *Sandbox* dialog tick **Enable sbx environments**. The
preference is one checkbox for the window, stored in `~/.claude/vannevar/sbx.json`, and it only
exposes the environment list. While it is off — or `sbx` is not installed — the menu shows no
Environment entry. Once it is on, **Environment…** heads the Model section above **Switch CLI…** and
**Switch provider…**, and its badge names the choice (`Host` until one is picked).

Each tab picks its own environment, and the pick is remembered per session in
`~/.claude/vannevar/sbx-bindings.json`, so a resumed conversation returns to the sandbox it ran in.
The picker lists *Host* first, then the sandboxes; a row whose project mount could not be verified is
shown disabled with the reason. Sandboxes are listed only in a trusted, single-folder workspace, and
selecting one probes it for Claude Code and Pi. A sandbox with neither is refused with a notice and
the host selection is kept. Host always has Claude Code, and Pi when Pi is installed.

Everything a provider route depends on is keyed by environment: profiles, provider and model
defaults, pins, per-session bindings and model catalogs are separate for the host and for each
sandbox. Inside a sandbox, profiles come from its own `~/.claude/profiles/` (read into a per-sandbox
cache; nothing is copied from the host) and Pi's catalog from its own `pi --list-models`. A profile
created there with **+ Add provider** is written into the guest's profiles folder. A chat bound to a
sandbox may expose Claude Code's bypass-permissions mode even when the host leaves it off — the guest
filesystem and network boundary contains it — and leaving the sandbox restores the host's setting.

Delegated agents can target a sandbox too: the bundled MCP server adds `list_environments`, and
`run_agent` accepts an `environment` name, defaulting to the caller's. A sandbox parent may only
delegate into sandboxes, never to the host. Guest runs use the guest's own credentials and the
verified project mount, cannot reach host profiles, files or session state, have no semantic
progress, nested MCP or resume, and are bounded by a timeout; *Stop* closes the sandbox transport
while the guest command remains deadline-bounded. Unavailable sandboxes are listed but cannot be
selected.
