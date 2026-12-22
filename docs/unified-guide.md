# Using Claude Code and Pi in one chat

Install Claude Code and apply the Vannevar patch. Reload the editor window after patching.
For Pi, install the Pi CLI and configure its providers first. Check the catalog with `pi --list-models`.
Without Pi, the chat shows the model name and the usual provider controls, with no CLI switch or CLI tabs.
A saved Pi route remains identifiable and blocked until you install Pi or explicitly select a Claude provider.
Reload the window after installing Pi to expose the CLI controls. There is no separate panel or feature flag.

## CLI discovery and platforms

The extension searches the extension host's PATH, npm, pnpm, Volta, nvm and common
system directories, including Homebrew on both Mac architectures. For a remote window,
install Pi on the machine running the extension host. Set `VANNEVAR_PI_BIN` to an
absolute executable or JavaScript entry point and `VANNEVAR_NODE_BIN` to a compatible
Node executable to override discovery. Restart the editor after environment changes.
Windows npm shims are resolved to JavaScript without invoking a command shell. Unix
executables and wrappers must have execute permission.

## Vannevar MCP in Pi chats

A trusted, unrestricted Pi chat attaches the bundled Vannevar server through Claude
Code's native MCP transport. An explicitly supplied server with the same name is not
replaced. Tool calls go through Claude Code permissions, not a separate Pi tool runner.
Progress uses the current chat's broker and respects the progress setting. It is not
necessary to register Vannevar a second time in Pi's MCP configuration.

`list_profiles` includes Claude profiles and discovered Pi models in trusted chats.
For independent delegation, use `run_agent` with `cli` (`claude` or `pi`), `provider`,
`model` and `prompt`. Pi requires an exact catalog ID. For example, select a different
Pi provider for a child without switching the parent chat. Explicit Pi routes use a
private adapter for each run. The legacy `profile` form is still supported; passing
the active `pi:<provider>` alone inherits the live parent route. A resumed Pi run
keeps its provider and model. `check_agent` and `stop_agent` manage background tasks.

Claude Code remains the tool and permission controller. Native Agent and Task inherit
the chat route. Use Vannevar's `run_agent` for a different CLI, including a nested
call where permissions allow it. Delegation does not automatically grant permission
to start another agent. The existing delegation depth limit still applies.
This integration does not add Vannevar to an independent Pi terminal session.

## Current conversation

In the Claude Code chat menu open **Switch CLI…**, choose Claude Code or Pi, and select a provider.
Choose the Pi model to complete the switch. Use **Switch model** for subsequent changes.
The dot marks the active CLI; the star marks the default for new chats. Switching sends subsequent
requests and conversation context to the selected provider. Check the composer label before sending.

## Defaults

- Use the CLI star to choose the engine for new chats. The initial choice is Claude Code.
- If Pi has no saved selection, choose a provider and model when prompted. This does not switch the open chat.
- The provider star chooses a provider within its CLI. The model star chooses the preferred model
  for that provider. Choosing Claude Code as default retains the saved Pi selection.
- Reopening a bound conversation uses its saved selection. A new chat uses the current defaults.

## Effort

For third-party Claude Code profiles, the controls use the exact model's CLI capabilities and
narrow the list when the provider catalog or local adapter specifies supported levels. Settings
are read back from the active Claude Code channel. Ultracode is shown only when the CLI reports
it available. A CLI confirmation does not prove that an external service honored the setting.
A fixed Responses adapter reasoning level takes precedence over per-message effort.

In Pi chats, the native effort controls show levels reported by Pi for the selected model. The
indicator changes after Pi confirms the level. Models with only one level have no slider. Changes
apply to the current launch, not to Claude's saved settings. Ultracode is a Claude workflow control,
not a Pi thinking level, and is hidden in Pi chats. Requests that explicitly disable thinking remain
separate from the chat effort setting.

## Slash commands

Type `/` in a chat or open **Slash commands**. Both lists follow the CLI selected in the
current chat. Pi provides `/model [provider/model]`, `/thinking [level]`,
`/session` (current route) and `/reload` (refresh the command list) as editor actions. The list
also includes shared chat controls. Pi lists its prompt templates,
`/skill:name` skills and commands from extensions enabled in **Hooks**. Shared editor actions
keep their names; a Pi collision such as `/compact` is available as `/pi:compact`. Type arguments
after the command. Pi commands that require an interactive terminal are not supported in chat.

## Memory and instructions

Both menus follow the current chat. Claude retains its native memory and instructions.
Pi **Memory** checks the live RPC command list for an enabled extension providing
`/memory` or `/pi-memory`. Select a command to invoke it through the chat. The
extension defines its behavior; terminal-only dialogs are not supported. Without
a matching extension, Memory reports that it is unavailable. It never substitutes
instruction files or enables an extension automatically.

Pi **Instructions** works independently of memory. Selecting Create opens an unsaved
AGENTS.md document. Save it to apply changes to the next request. The list also
includes existing SYSTEM.md and APPEND_SYSTEM.md files. SYSTEM.md replaces Pi's
default system prompt.

Pi is optional. When the CLI cannot be found, Claude remains available. Pi-bound
chats and saved defaults are retained, not silently rerouted. Install Pi and reload
the editor or explicitly switch the chat to Claude Code.

In a trusted workspace, Pi uses the agent directory and, when trusted in Pi, the
workspace root. In each directory the first matching file wins: AGENTS.override.md,
AGENTS.md, AGENTS.MD, CLAUDE.md, CLAUDE.MD. Project .pi system files override
matching user files. The integration does not scan parent directories. The shared
Claude chat may also supply instructions and memory in its conversation context.

## Manage Plugins

The Claude and Pi tabs open on the current CLI. Switching tabs never reroutes the chat.
Both CLIs share the dialog, Plugins search and Marketplaces navigation. Built-in is only shown for Claude. In the Pi tab, select Marketplaces to
browse pi.dev. Submit a search to send the query to pi.dev. Select a package name to
open its details or install it in a supported scope after reviewing the confirmation.
Catalog access is optional and does not enable extension code in the chat.
Pi shows configured packages and local extensions. Install an npm package using
`npm:name` or `npm:@scope/name@version`. Project installation and removal require
both workspace trust and Pi project trust. Package changes affect standalone Pi
and require confirmation. Only user packages have an Update button because Pi
does not support project-only updates. Manage git and local package sources in Pi.

Installation is not permission to run an extension in chat. Review the file and
use Enable in Manage Plugins or Hooks; both use the same approval. The chat lists
managed npm extensions with conventional directories or literal manifest paths.
Filtered package entries, globs and linked paths are not imported. Package themes
and other terminal UI features are not applied to the editor. Package scripts
and approved extensions run with your account privileges.

## Hooks

Open **Hooks** and select **Claude** or **Pi** without changing the active chat. The Claude tab
uses the native editor. The Pi tab inspects local extension entry files in the user and trusted
project `extensions` directories without importing them. Select a file to edit its source and
refresh the list after saving. Event names are detected statically, not a runtime trace.

Enabling an entry runs the entire extension, including imports, with your account permissions on
subsequent Pi requests. This is not a sandbox. Review the code and dependencies first. Changed
entry files require renewed approval. Disabling an entry here does not change standalone Pi.
Pi runs per request: session events follow that lifecycle. A Pi tool_call handler may reject or
modify a proposed call before Claude checks permissions. Pi does not receive native Claude tool_result
callbacks. The built-in bridge remains mandatory. Package discovery and interactive Pi prompts are
not supported here.

## MCP servers

Open **MCP servers** in the chat menu. The dialog opens on the current CLI. Switching its Claude
and Pi tabs changes only the server list, not the chat route. The Claude tab uses the editor's
existing server controls. The Pi tab reads `mcp.json` from the Pi agent directory and, when both
Pi and the editor trust the workspace, `.pi/mcp.json` from the project. User and project settings
are kept separate. Open a Pi chat to see live status, inspect tools or reconnect a server.

The **Add server** form supports stdio and streamable HTTP. Use the server details to enable,
disable or remove a server. Changes apply to the current Pi channel when live updates are available;
other sessions load the configuration on restart. The chat attaches Pi servers under `pi_` names
through Claude Code so tool calls still use the native permission flow. Hidden tools, OAuth-only
connections and command-based credential expansion are not imported. The tool list uses Claude
Code discovery instead of Pi codemode. Pi does not open duplicate connections for model requests.

## Images and tool permissions

Attach images in the chat composer. Choose a Pi model marked **Images** in the catalog. The adapter
passes inline PNG, JPEG, WebP and GIF attachments to Pi in message order; it does not fetch remote
URLs or silently select another model. A text-only model cannot accept a request containing images.

Pi receives tool definitions from the current Claude Code request. It cannot execute built-in tools
locally. Claude Code handles each proposed call using the session's current permission mode, rules,
hooks and native approval UI. A denial is returned to Pi as a tool result. No separate Pi permission
switch or editor dialog is required. Auto mode availability still depends on Claude Code and its
classifier. Stop cannot undo completed operations.

## Limits

The adapter forwards the text and inline images from the supplied message history over Pi RPC without
character clipping. Claude may already have compacted older turns. The transport size limit and the
selected model's context window still apply. Pi does not start a second MCP session. The Claude context usage display does not measure Pi context.
