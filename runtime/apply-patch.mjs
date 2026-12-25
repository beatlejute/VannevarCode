#!/usr/bin/env node
import {
    readFileSync,
    writeFileSync,
    existsSync,
    readdirSync,
    copyFileSync,
    unlinkSync,
    openSync,
    closeSync,
    statSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { locate } from './ast-locator.mjs';

const HOST_REQUIRE =
    '/*__ccx*/let __p=require("path").join(require("os").homedir(),".claude","vannevar","host.js");' +
    'delete require.cache[require.resolve(__p)];';

// For the hooks that run on every transcript read rather than once per tab: the module as already loaded.
// Dropping the cache there would re-evaluate host.js on each session opened, and the hooks above already
// refresh it often enough for an edited host.js to reach these on its own.
const HOST_LOAD = '/*__ccx*/let __p=require("path").join(require("os").homedir(),".claude","vannevar","host.js");';

// The session manager's per-channel initialization hook, and the one anchor in this file that is
// declared `optional`. The method name is preserved by the minifier — it is a class member called by
// name from elsewhere in the class, like `toggleRemoteControl` and `closeChannel` — while its
// parameter is not. Shared with EXPECTATIONS so the patch and the "did it vanish" check cannot drift.
const CHANNEL_INITIALIZED = /channelInitialized\(([\w$]+)\)\{/;

const PATCHES = [
    {
        id: 'PATCH-HOST-BOUND-LAUNCH', file: 'extension.js', optional: true,
        // The speculative process has no owning webview yet. Use the native no-preload branch
        // so the normal channel launch installs the route, capability and tool hooks together.
        find: /async launchAhead\([\w$]+,[\w$]+\)\{let ([\w$]+)=this\.launchInputs\(\);if\(\1===void 0\)return;/,
        replace: (found, inputs) => found.replace(`${inputs}=this.launchInputs()`, `${inputs}=void 0/*__ccxBoundLaunch*/`),
        where: 'replace',
    },
    {
        id: 'PATCH-HOST-READ-MESSAGES',
        file: 'extension.js',
        optional: true,
        find: /(async readMessages\(\)\{try\{for await\(let ([\w$]+) of this\.transport\.readMessages\(\)\)\{)/,
        replace: (found, _prefix, frame) => found + 'try{' + HOST_LOAD +
            `require(__p).observeNativeFrame(this,${frame})}catch(__e){}`,
        where: 'replace',
    },
    {
        id: 'PATCH-HOST-BIND-NATIVE',
        file: 'extension.js',
        optional: true,
        // 2.1.312 wraps the launch in `.finally(...)` before the query is taken, so a single call chain
        // no longer reaches `.query(` from `{options:…}` — the segment between them is skipped, and it
        // carries no semicolon, so the laziness cannot run past the statement. Later releases drop the
        // parenthesized await entirely (`let Q=launch({options:O}).finally(...)`), so the whole
        // chain half is an alternation and the statement is anchored on the query binding itself:
        // `let Q=<chain>.query(P);return this.trackClaudeProcess(Q),Q`.
        // 2.1.330 inserts `if(...)` statements between `let Q=...query(P);` and the track call, and
        // 2.1.332 makes that call conditional (`if(!R)this.trackClaudeProcess(Q);return Q`), so the
        // ending is an alternation over the comma and semicolon-return shapes and the gap is bridged
        // lazily and bounded. `;return` is still the first one in the match on every shape seen.
        find: /let ([\w$]+)=(?:\(await ([\w$]+)\(\{options:([\w$]+)\}\)[^;]{0,240}?\)|([\w$]+))\.query\(([\w$]+)\);[\s\S]{0,800}?this\.trackClaudeProcess\(\1\)(?:,\1|;return \1)/,
        replace: (found, query) => found.replace(';return', ';try{' + HOST_LOAD +
            `require(__p).bindNativeProducer(${query},typeof __ccxSpawnContext!=="undefined"?__ccxSpawnContext:null)}catch(__e){}return`),
        where: 'replace',
    },
    {
        id: 'PATCH-HOST-SPAWN-CLAUDE',
        file: 'extension.js',
        find: /async spawnClaude\(([\w$]+),([^)]*)\)\{/,
        replace: (_found, input, rest) =>
            `async spawnClaude(${input},${rest}){const __ccxSpawnContext={manager:this,input:${input}};`,
        where: 'replace',
    },
    {
        // Was a plain literal until 2.1.245, which renamed every local in it: the nonce (`u` → `U`), the
        // bundle's own script URI (`a` → `G`) and — the one that actually matters — the webview parameter
        // the injected call is handed (`e` → `$`). That release is also where `$`-prefixed names reached
        // extension.js at all, which is why `\w+` alone is no longer enough anywhere in this file.
        //
        // `getHtmlForWebview` is the one real name within reach, so the anchor starts there and runs to
        // the module <script> tag. The parameter and the nonce come out of the match; the whole span is
        // then re-emitted with the host's own <script> in front of that tag. The gap is lazy and the tag
        // is unique, so the four `getHtmlForWebview(` occurrences still yield exactly one match — the
        // definition, not a call site, since only the definition is followed by `{`.
        id: 'PATCH-WEBVIEW-HTML-INJECT',
        file: 'extension.js',
        // Since 2.1.312 the module tag also carries an id (`<script id="${d04}" nonce="${B}" …>`),
        // so the opening is captured whole instead of being rebuilt from the nonce.
        // 2.1.345 destructures the first parameter (`{webview:e,onDidDispose:t}`), so the webview
        // local is captured from either the simple or the destructured form.
        find: /getHtmlForWebview\((?:([\w$]+)|\{webview:([\w$]+)[^}]*\})[^)]*\)\{[\s\S]*?(<script (?:id="\$\{[\w$]+\}" )?nonce="\$\{([\w$]+)\}") src="\$\{[\w$]+\}" type="module"><\/script>/,
        replace: (found, simple, destructured, opening, nonce) => {
            const webview = simple || destructured;
            return found.replace(
                opening,
                () =>
                    '${(()=>{try{' +
                    HOST_REQUIRE +
                    `return require(__p).renderScript(${webview},${nonce})}catch(__e){return ""}})()}\n        ` +
                    opening,
            );
        },
        where: 'replace',
    },
    {
        // Same story as #3: the icon local is renamed too (2.1.220–2.1.224 `light:a,dark:a`, 2.1.226 `light:s,dark:s`).
        // Anchoring on the shape — and on the `.webview.options=` that always follows — keeps the panel variable
        // available for the call, which is the one name the injected code actually needs.
        id: 'PATCH-WEBVIEW-ATTACH-PANEL',
        file: 'extension.js',
        find: /([\w$]+)\.iconPath=\{light:([\w$]+),dark:\2\},(\1\.webview\.options=)/,
        replace: (_found, panel, icon, tail) =>
            `${panel}.iconPath={light:${icon},dark:${icon}},(()=>{try{` +
            HOST_REQUIRE +
            `require(__p).attachPanel(${panel})}catch(__e){}})(),${tail}`,
        where: 'replace',
    },
    {
        // The minifier renames these locals on nearly every release (2.1.220: `f.env=w,g)`, 2.1.221–2.1.223:
        // `f.env=x,_)`, 2.1.224: `f.env=b,g)`, 2.1.226: `f.env=x,g)`, 2.1.227: `f.env=b;`), so the signature is
        // structural — the options object and the resolved env come out of the match.
        //
        // 2.1.227 changed the shape, not just the names: dropping the bundled-node fallback removed `nodePath`
        // from getClaudeBinary(), which took the whole `if(<comma-expr>,nodePath)f.executable=nodePath;` wrapper
        // with it. So the terminator is captured whole and re-emitted verbatim — `,<nodePath>)` on 2.1.220–2.1.226
        // keeps the enclosing `if(` arity intact, `;` on 2.1.227+ closes the bare statement.
        //
        // 2.1.245 put `$`-prefixed names into extension.js for the first time, so every class here is
        // `[w$]+` rather than `w+` — the same widening points #4 and #6–#11 already needed in the webview
        // bundle. It has not bitten this signature yet (2.1.245 is `q.env=Z;`), but it broke #1 and #2.
        //
        // 2.1.274 made the assigned env an *expression* rather than a local: `M.env=Ba$(E,H===!0)`, where that
        // helper adds CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1 (max age 3600000) when spawnClaude's new 13th
        // parameter says the turn is being resumed after an interrupt. That is why the env capture allows a
        // trailing call — `[w$]+(?:([^()]*))?` — with no nesting.
        //
        // 2.1.286 spread that call into an object literal along with spawnClaude's 15th parameter (an env bag
        // the caller may pass, `{CLAUDE_CODE_CONFIG_PROBE:"1"}` at the config probe): `O.env={...Wl1(P,q===!0),...N}`.
        // A bare call capture stopped matching `{`, so the env half is now an alternation — a one-level object
        // literal, or the older identifier/call. envFor is handed whichever it is, so the merge survives and
        // the profile still outranks both halves: it deletes the managed keys from the whole object, N's copy
        // included, before assigning its own over the top.
        //
        // The resume id is read off the options object (`resume:t`) instead of the parameter, which is renamed too.
        // The object itself goes along as the third argument: envFor clears its `resume` when no transcript exists
        // for that id, and the SDK builds `--resume=<id>` from that field after this expression has run.
        //
        // A deferred launch finishes building its environment inside a callback. Hook its real
        // options immediately before the SDK call, after those edits and within the launch scope.
        // SDK constructor literals are outside that scope and must never receive this hook.
        //
        // The launch itself carries two shapes: the SDK call may sit in parenthesized `let X=(await
        // FN({options:O}))` or bare `let X=await FN({options:O})`, and the abort-controller
        // assignment may be followed by more comma-separated assignments before the `;let` lands.
        // 2.1.332 adds properties after `options` in the launch literal (`{options:O,initializeTimeoutMs:T}`),
        // so the object is only matched up to the first `,` or `}` after the options back-reference.
        id: 'PATCH-HOST-ENV-FOR',
        file: 'extension.js',
        find: /([\w$]+)\.pathToClaudeCodeExecutable=([\w$]+),\1\.executableArgs=([\w$]+),\1\.env=(\{[^{}]*\}|[\w$]+(?:\([^()]*\))?)(,[\w$]+\)|;)|([\w$]+)\.abortController=([\w$]+)(?:,[\w$]+(?:\.[\w$]+)*=[^,;]+)*;let ([\w$]+)=\(?(?:await ([\w$]+)\(\{options:\6[,}])/,
        replace: (found, opts, bin, args, env, tail, launchOpts) => {
            const target = launchOpts || opts;
            const base = launchOpts ? `${target}.env` : env;
            const merged = `(()=>{try{` + HOST_REQUIRE +
                `return require(__p).envFor(${base},${target}.resume,${target},typeof __ccxSpawnContext!=="undefined"?__ccxSpawnContext:null)}catch(__e){return ${base}}})()`;
            if (launchOpts) return found.replace(';let ', `;${target}.env=${merged};let `);
            return `${opts}.pathToClaudeCodeExecutable=${bin},${opts}.executableArgs=${args},${opts}.env=${merged}${tail}`;
        },
        hits: [1, 2],
        where: 'replace',
    },
    {
        // Docker Sandbox turns are already contained by the guest filesystem and network boundary,
        // so bypass-permissions is meaningful there even when the host-wide setting is off. The
        // active-view probe is installed by host.js while a tab points at a sandbox.
        id: 'PATCH-SANDBOX-BYPASS-ALLOW', file: 'extension.js',
        find: /getAllowDangerouslySkipPermissions\(\)\{return\(([\w$]+)\("allowDangerouslySkipPermissions"\)\|\|!1\)&&!this\.isBypassRefusedForRoot\(\)\}/,
        replace: (found, flag) =>
            `getAllowDangerouslySkipPermissions(){return((${flag}("allowDangerouslySkipPermissions")||!1)||(()=>{try{return globalThis.__ccxSandboxBypassAllowed===!0||(typeof globalThis.__ccxSandboxBypassAllowed==="function"&&globalThis.__ccxSandboxBypassAllowed()===!0)}catch(__e){return!1}})())&&!this.isBypassRefusedForRoot()}`,
        where: 'replace',
    },
    {
        // The mode menu asks this predicate for the bypass option. The runtime webview mirrors the
        // live sandbox selection on its own config signal and exposes the same capability probe.
        id: 'PATCH-SANDBOX-BYPASS-VERDICT', file: 'webview/index.js',
        find: /function ([\w$]+)\(([\w$]+)\)\{return \2!==void 0&&\2\.allowDangerouslySkipPermissions===!0&&\2\.claudeSettings\?\.effective\.permissions\?\.disableBypassPermissionsMode!=="disable"\}/,
        replace: (_found, fn, config) =>
            `function ${fn}(${config}){return(${config}!==void 0&&${config}.allowDangerouslySkipPermissions===!0&&${config}.claudeSettings?.effective.permissions?.disableBypassPermissionsMode!=="disable")||!!(globalThis.__ccx&&globalThis.__ccx.sandboxBypassAllowed&&globalThis.__ccx.sandboxBypassAllowed())}`,
        where: 'replace',
    },
    {
        // The registry alone is not enough: the session — messages, busy, lastServedModel, send() — is a
        // different object entirely (class `MX`, while the registry hangs off `t_e`), and nothing reachable
        // from the context object leads to it. Both are in scope right here though, so the signature is
        // structural and hands the session over as well. Anchoring on the three reads that precede the
        // registration (`modelSelection`, `claudeConfig`, `lastServedModel`) is what pins the capture to the
        // session rather than to whatever else the minifier happens to call `t`, and the back-references keep
        // all three on the same object. One match in 2.1.227–2.1.241, always `session=t, ctx=n`.
        //
        // Two things here were name-shaped rather than structural until 2.1.239. The helper calls were
        // `\w+`, and 2.1.239 renamed the claudeConfig one to `$b` — `\w` does not match `$`, so the whole
        // signature dropped to zero hits, the same trap points #6–#11 already document. And the jsx factory
        // was written into the replacement as a literal `b`; it has been `b` in every release seen so far,
        // but a rename would have produced a ReferenceError at render time rather than a patch-time error.
        // It is now captured off the `trailingComponent:` expression that follows, three literal strings
        // deep into the same registration, which is as stable an anchor as this file has.
        //
        // 2.1.266 changed the label helper's first argument, not a name: what used to be the raw selection
        // is now `N_(cfg,sel)?.value??sel` — the selection resolved through the config first. The argument
        // is therefore matched as `[^;]*?` instead of a back-reference to the selection local. The three
        // reads off the session (`modelSelection`, `claudeConfig`, `lastServedModel`) still pin the match,
        // and a minified expression cannot contain a `;`, so the anchor after it cannot be overshot.
        id: 'PATCH-WEBVIEW-MODEL-ACTION',
        file: 'webview/index.js',
        // 2.1.312 renames the config read to `drawnClaudeConfig` and hands the resolved model a
        // different third argument, so both halves are matched loosely instead of literally.
        // 2.1.345 renames the selection read to `namedModel` and drops the ellipsis from the label.
        find: /let ([\w$]+)=([\w$]+)\.(?:modelSelection|namedModel)\.value,([\w$]+)=[\w$]+\(\2\.(?:drawn)?[Cc]laudeConfig\.value\),([\w$]+)=[^;]*?,\2\.lastServedModel\.value,[^;]*?;([\w$]+)\.commandRegistry\.registerAction\(\{id:"model",label:"Switch model(?:…|\\u2026)?",description:"Change the AI model",trailingComponent:[^;]*?\?([\w$]+)\("span"/,
        replace: (found, _sel, session, _cfg, label, ctx, jsx) =>
            found.replace(
                `${ctx}.commandRegistry.registerAction({id:"model"`,
                `(globalThis.__ccx&&globalThis.__ccx.onRegistry&&globalThis.__ccx.onRegistry(${ctx},${jsx},${session})),` +
                    `${label}=globalThis.__ccx&&globalThis.__ccx.modelLabel?globalThis.__ccx.modelLabel(${label},${session}):${label},` +
                    `${ctx}.commandRegistry.registerAction({id:"model"`,
            ),
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-MEMORY-SESSION', file: 'webview/index.js', optional: true,
        find: /function ([\w$]+)\(\{kind:[\w$]+,load:[\w$]+,onOpenFile:[\w$]+,onOpenMemory:[\w$]+,onReadMemory:[\w$]+,onSaveMemory:[\w$]+,onDeleteMemory:[\w$]+,onOpenFolder:[\w$]+,onOpenUrl:[\w$]+,onSetSetting:[\w$]+,onClose:[\w$]+\}\)\{[\s\S]{1,5800}?([\w$]+)=([\w$]+)==="memory"\?"Memory":"Instructions";if\([\w$]+!==null\)return ([\w$]+)\(/,
        replace: (found, component, title, kind, jsx) => {
            const wrapper = `function ${component}(props){let pi=globalThis.__ccx?.piFiles?.(props.kind,props.onClose);` +
                `return ${jsx}(__ccxMemoryBody,pi?{...props,...pi}:props,pi?.key??props.kind)}`;
            return wrapper + found.replace(`function ${component}({`, 'function __ccxMemoryBody({title:__piTitle,')
                .replace(/(let\[\w+,\w+\]=[\s\S]*?\[\w+,([\w$]+)\]=[\w$]+\(null\),\[\w+,\w+\]=[\w$]+\(\),[\s\S]*?)(if\([\w$]+\(([\w$]+)\),!)/,'$1if(__piTitle)$2($4.notice??null);$3')
                .replace(`${title}=${kind}==="memory"?"Memory":"Instructions"`,`${title}=__piTitle??(${kind}==="memory"?"Memory":"Instructions")`);
        },
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-MEMORY-LABELS', file: 'webview/index.js', optional: true,
        find: /id:"memory",label:"Memory",description:"View and manage what Claude remembers about this project"[\s\S]{1,180}?id:"instructions",label:"Instructions",description:"Edit CLAUDE.md files"/,
        replace: found => found.replace('description:"View and manage', 'description:globalThis.__ccx?.usesPi?.()?"Check enabled Pi memory commands":"View and manage')
            .replace('description:"Edit CLAUDE.md files"','description:globalThis.__ccx?.usesPi?.()?"Edit Pi context and system prompt files":"Edit CLAUDE.md files"'),
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-SLASH-SESSION', file: 'webview/index.js', optional: true,
        find: /function ([\w$]+)\(\{commandRegistry:[\w$]+,onSelect:[\w$]+,onClose:[\w$]+,skills:[\w$]+,skillsFirst:[\w$]+=!1\}\)\{let\[[\w$]+,[\w$]+\]=([\w$]+)\(""\)[\s\S]{1,250}?\.current=[\w$]+,([\w$]+)\(\(\)=>\{[\s\S]{1,2400}?return ([\w$]+)\(([\w$]+),\{title:"Slash commands",[\s\S]{1,310}?children:\[[\w$]+\(([\w$]+),\{value:[\s\S]{1,310}?:[\w$]+\(([\w$]+),\{commands:[\s\S]{1,160}?filter\(\([\w$]+\)=>([\w$]+)\(\[/,
        replace: (found, component, useState, useEffect, jsx, dialog, filter, list, search) => {
            const wrapper = `function ${component}(props){let api=globalThis.__ccx,` +
                `[PiView]=${useState}(()=>api?.slashView?.(${jsx},${dialog},${filter},${list},${useState},${useEffect},${search}));` +
                `return api?.usesPi?.()&&PiView?${jsx}(PiView,{onClose:props.onClose}):${jsx}(__ccxClaudeSlash,props)}`;
            return wrapper + found.replace(`function ${component}({`, 'function __ccxClaudeSlash({');
        },
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-SLASH-LIST', file: 'webview/index.js', optional: true,
        find: /let ([\w$]+)=([\w$]+)\.drawnClaudeConfig\.value\?\.commands\?\?\[\];(?=[\w$]+\([\w$]+\.commandRegistry,\1,)/,
        replace: (found, rows, session) => found + `${rows}=globalThis.__ccx?.slashCommands?.(${rows},${session})??${rows};`,
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-SLASH-SECTIONS', file: 'webview/index.js', optional: true,
        find: /\.withoutHelpRow\(([\w$]+\([\w$]+,[\w$]+,[\w$]+\))\):\1(?=,\[[\w$,]+\]\))/,
        replace: (found, call) => found.replaceAll(call,`(globalThis.__ccx?.slashSections?.(${call})??${call})`),
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-SLASH-SUBMIT', file: 'webview/index.js', optional: true,
        find: /([\w$]+)=([\w$]+)\.trim\(\),([\w$]+)=\1\.startsWith\("\/"\)&&![\w$]+\(\1\);if\(\3\)\{let [\w$]+=[\w$]+\(\1,\{advertised:/,
        replace: (found, trimmed, text, flag) => `${trimmed}=(${text}=globalThis.__ccx?.slashInput?.(${text})??${text}).trim()` + found.slice(found.indexOf(',')).replace(`if(${flag})`, `if(globalThis.__ccx?.runPiAction?.(${trimmed}))return;if(${flag})`),
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-PLUGINS-SESSION', file: 'webview/index.js', optional: true,
        find: /function ([\w$]+)\(\{context:[\w$]+,operations:[\w$]+,onClose:[\w$]+,onRestartNeeded:[\w$]+\}\)\{[\w$]+\(\);let\[[\w$]+,[\w$]+\]=([\w$]+)\("plugins"\),[\s\S]{1,180}?;([\w$]+)\(\(\)=>\{[\s\S]{1,48000}?children:([\w$]+)\("div",\{className:([\w$]+)\.dialog,[\s\S]{1,600}?"Manage Plugins"[\s\S]{1,400}?null\]\}\),[\s\S]{1,2100}?\.content,[\s\S]{1,260}?\):[\w$]+\(\)\}\),/,
        replace: (found,component,useState,useEffect,jsx,styles) => {
            const wrapper=`function ${component}(props){let api=globalThis.__ccx,key=api?.piPluginKey?.(),` +
                `[tab,select]=${useState}(()=>api?.mcpTab?.()??"claude"),` +
                `[PiView]=${useState}(()=>api?.piHooksView?.(${jsx},${styles},${useState},${useEffect},true));` +
                `return ${jsx}(__ccxPluginDialog,{...props,__select:select,__pi:tab==="pi"?PiView:null},tab==="pi"?"pi:"+key:tab)}`;
            const native=found.replace(`function ${component}({`,'function __ccxPluginDialog({__select,__pi,')
                .replace(/(=>\{)([\w$]+\(\)\.then\(\(\)=>\{[\w$]+\(\)\}\)\},\[\]\))/, '$1if(__pi)return;$2')
                .replace(/=>\{(let [\w$]+=[\w$]+\.pendingPluginInstall\.value)/, '=>{if(__pi)return;$1')
                .replace(/(=\(\)=>\{)switch\(([\w$]+)\)\{case"plugins":case"builtin":/,`$1if(__pi)return ${jsx}(__pi,{section:$2},$2);switch($2){case"plugins":case"builtin":`)
                .replace(/(\?"Plugins":"Manage Plugins"[\s\S]{1,400}?null\]\}\),)/,`$1globalThis.__ccx?.mcpTabs?.(${jsx},__pi?"pi":"claude",__select,"Plugins CLI"),`)
                .replace(/(=\([\w$]+\)=>)([\w$]+\(\)\?[\w$]+===[\w$]+\|\|[\w$]+\.current>0)/,'$1__pi?void 0:$2')
                .replace(/,([\w$]+\("button",\{ref:[\w$]+,className:`[^`]*==="builtin")/,',!__pi&&$1')
                .replace(/([\w$]+)\.pluginReloadFailed\.value\|\|([\w$]+)\.pluginOptionsNeedRestart\.value/,'!__pi&&($1.pluginReloadFailed.value||$2.pluginOptionsNeedRestart.value)');
            if (native.split('if(__pi)return;').length!==3 || !native.includes('(__pi,{section:') || !native.includes('Plugins CLI') || !native.includes(',!__pi&&')) throw Error('Plugin dialog anchors changed');
            return wrapper+native;
        },
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-HOOKS-TABS', file: 'webview/index.js', optional: true,
        find: /function ([\w$]+)\(\{context:[\w$]+,claudeSettings:[\w$]+,refreshClaudeSettings:[\w$]+,getHooksListing:[\w$]+,editHook:[\w$]+,openFile:[\w$]+,onClose:([\w$]+)\}\)\{let\[[\w$]+,[\w$]+\]=([\w$]+)\(\{kind:"list"\}\)[\s\S]{1,650}?([\w$]+)\(\(\)=>\{let [\w$]+=!1;[\s\S]{1,4300}?return ([\w$]+)\(([\w$]+),\{title:"Hooks",onClose:([\w$]+)\?[\s\S]{1,430}?children:\[[\s\S]{1,550}?className:([\w$]+)\.warningBanner/,
        replace: (found, component, close, useState, useEffect, jsx, dialog, busy, styles) => {
            const wrapper = `function ${component}(props){let api=globalThis.__ccx,[tab,select]=${useState}(()=>api?.mcpTab?.()??"claude"),` +
                `[PiView]=${useState}(()=>api?.piHooksView?.(${jsx},${styles},${useState},${useEffect}));` +
                `if(tab==="pi"&&PiView)return ${jsx}(${dialog},{title:"Hooks",maxWidth:640,onClose:props.onClose,children:[api.mcpTabs(${jsx},tab,select,"Hooks CLI"),${jsx}(PiView,{})]});` +
                `return ${jsx}(__ccxClaudeHooks,{...props,__select:select})}`;
            return wrapper + found.replace(`function ${component}({`, 'function __ccxClaudeHooks({__select,')
                .replace('children:[',`children:[!${busy}&&globalThis.__ccx?.mcpTabs?.(${jsx},"claude",__select,"Hooks CLI"),`);
        },
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-MCP-TABS', file: 'webview/index.js', optional: true,
        find: /function ([\w$]+)\(\{context:([\w$]+),operations:([\w$]+),onClose:[\w$]+,initialServer:([\w$]+)\}\)\{let\[[\w$]+,[\w$]+\]=([\w$]+)\(\[\]\)[\s\S]{1,23000}?title:"MCP servers",onClose:[\w$]+,[^{}]{0,100}children:\[[\s\S]{1,13500}?children:"Learn more about MCP"[\s\S]{1,950}?\}var ([\w$]+)=[\w$]+\(\1\);/,
        replace: (found, component, context, operations, initial, useState) => {
            const jsx = found.match(/([\w$]+)\("button",\{className:[\w$]+\.actionButton,onClick:[\w$]+,children:"Add server"/i)?.[1];
            if (!jsx) throw Error('MCP dialog JSX factory missing');
            const wrapper = `function ${component}(props){let api=globalThis.__ccx,[tab,select]=${useState}(()=>api?.mcpTab?.(props.initialServer)??"claude");` +
                `return ${jsx}(__ccxMcpBody,{...props,__tab:tab,__select:select,initialServer:api?.mcpInitial?.(props.initialServer,tab),operations:api?.mcpOperations?.(tab,props.operations)??props.operations},tab)}`;
            return wrapper + found.replace(`function ${component}({`, 'function __ccxMcpBody({__tab,__select,')
                .replace(/(title:"MCP servers",onClose:[\w$]+,[^{}]{0,100}children:\[)/, `$1globalThis.__ccx?.mcpTabs?.(${jsx},__tab,__select),`)
                .replace(/\{onSubmit:([\w$]+),onBack:/,'{__pi:__tab==="pi",onSubmit:$1,onBack:')
                .replace('children:"Learn more about MCP"','children:__tab==="pi"?"Pi MCP documentation":"Learn more about MCP"')
                .replace('href:"https://code.claude.com/docs/en/mcp"','href:__tab==="pi"?"https://pi.dev/docs/mcp":"https://code.claude.com/docs/en/mcp"');
        },
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-MCP-FORM', file: 'webview/index.js', optional: true,
        find: /function [\w$]+\(\{onSubmit:[\w$]+,onBack:[\w$]+,onBusyChange:[\w$]+,isWindows:[\w$]+\}\)\{[\s\S]{1,6500}?label:"Scope",options:[\w$]+,[\s\S]{1,600}?children:"Saved to \.mcp\.json[^"\n]+"/,
        replace: found => found.replace('{onSubmit:', '{__pi,onSubmit:')
            .replace('("local")', '(__pi?"user":"local")')
            .replace(/label:"Transport",options:([^,]+\(\([\w$]+\)=>\(\{[^}]+\}\)\):[\w$]+),value:/, 'label:"Transport",options:($1).filter(x=>!__pi||x.value!=="sse"),value:')
            .replace(/label:"Scope",options:([\w$]+),/, 'label:"Scope",options:__pi?$1.filter(x=>x.value!=="local").map(x=>x.value==="project"?{...x,description:"Shared via .pi/mcp.json"}:x):$1,')
            .replace('children:"Saved to .mcp.json', 'children:__pi?"Saved to .pi/mcp.json in the trusted project.":"Saved to .mcp.json'),
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-EFFORT-FOOTER', file: 'webview/index.js', optional: true,
        find: /([\w$]+)=([\w$]+)\.modelSelection\.value\?[\w$]+\([\w$]+,\2\.modelSelection\.value\):void 0;if\(\1\?\.supportsEffort\)[^;]{1,500}\.setUltracode\([\w$]+\)\}/,
        replace: (found, info, session) => {
            const [init, body] = found.split(';if(');
            const control = `globalThis.__ccx?.effortControls?.(${session})??${session}`;
            return `${init},__ccxEff=${control};if(__ccxEff.info)${info}=__ccxEff.info;if(` + body.replaceAll(`${session}.`, '__ccxEff.');
        },
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-EFFORT-MENU', file: 'webview/index.js', optional: true,
        find: /([\w$]+)=[\w$]+\([\w$]+,([\w$]+)\.modelSelection\.value\);if\(!\2\.modelSelection\.value\|\|!\1\?\.supportsEffort\)\{[\s\S]{1,1050}?\.setEffortLevel\([\w$]+\[[\w$]+\]\)/,
        replace: (found, info, session) => {
            const [init, body] = found.split(';if(');
            return `${init},__ccxEff=globalThis.__ccx?.effortControls?.(${session})??${session};if(__ccxEff.info)${info}=__ccxEff.info;if(` +
                body.replace(`!${session}.modelSelection.value`, `(!__ccxEff.info&&!${session}.modelSelection.value)`)
                    .replace(/\b[\w$]+\.(effortLevel|effortAutoControl|setEffortLevel|endEffortPick)\b/g,'__ccxEff.$1');
        },
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-ULTRACODE', file: 'webview/index.js', optional: true,
        find: /if\(![\w$]+\([\w$]+,([\w$]+)\.modelSelection\.value\)\?\.supportsEffort\|\|!\1\.ultracodeAvailable\.value\)\{[^}]{1,160}unregisterAction\("ultracode"\)[^}]*\}[\s\S]{1,420}?\.setUltracode\(![\w$]+\)/,
        replace: (found, session) => {
            const control = `let __ccxUltra=globalThis.__ccx?.effortControls?.(${session})??${session};`;
            return control + found.replace('if(!','if(__ccxUltra.info?!__ccxUltra.ultracodeAvailable.value:!')
                .replace(`${session}.ultracodeActive.value`, '__ccxUltra.ultracodeActive.value')
                .replace(`${session}.setUltracode(`, '__ccxUltra.setUltracode(');
        },
        where: 'replace',
    },
    {
        id: 'PATCH-WEBVIEW-EFFORT-LABELS', file: 'webview/index.js', optional: true,
        find: /\{low:"Low",medium:"Medium",high:"High",xhigh:"Extra high",max:"Max"\}(?=,[\w$]+="Ultracode")/,
        replace: found => '{off:"Off",minimal:"Minimal",' + found.slice(1),
        where: 'replace',
    },
    {
        // Both footer placements share these props. Resolve the provider label and open its catalog;
        // without the injected runtime, the native picker remains the fallback.
        id: 'PATCH-WEBVIEW-MODEL-PILL',
        file: 'webview/index.js',
        // 2.1.312 inserts `ultracode:<local>` between effort and isOpen; 2.1.332 adds a `...{}`
        // spread there too, and a `[^{}]` skip can pass neither, so the properties in between are
        // bridged by a bounded lazy gap rather than enumerated.
        // 2.1.333 assigns the pill props without `let` (reassignment in a larger expression)
        // and nests a spread object with braces, so the gap is bridged and `let` is optional.
        // 2.1.345 inserts an `address:` prop between label and effort, so that gap is bridged too.
        find: /(?:let )?([\w$]+)=\{label:([\w$]+),[\s\S]{0,200}?effort:([\w$]+),[\s\S]{0,400}?isOpen:([\w$]+)\.isOpen,onToggle:\(\)=>\{([\w$]+)\.logEvent\("model_pill_clicked"/,
        replace: (found, _props, label, _effort, _menu, session) =>
            found.replaceAll(`label:${label},`, `label:globalThis.__ccx&&globalThis.__ccx.modelPillLabel?globalThis.__ccx.modelPillLabel(${label},${session}):${label},`)
                .replace('onToggle:()=>{', 'onToggle:()=>{if(globalThis.__ccx&&globalThis.__ccx.openModelPicker&&globalThis.__ccx.openModelPicker()!==false)return;'),
        where: 'replace',
    },
    {
        // Not a hook — a sort order. registerAction() ranks the "Model" section by this list and puts
        // anything it does not name at the end, so an entry added from the page would otherwise land
        // below Account & Usage in whatever order it happened to register. "Switch provider…" opens
        // the section; "Provider status…" sits beside the stock account panel, which is the entry it
        // reads as a companion to.
        //
        // A literal until 2.1.284, which put a stock entry of its own into the list ("ultracode", after
        // "effort-level"). So the list is matched by the three ids the page's entries are placed against,
        // and whatever stock ids sit between them are carried over in the order the release gave them.
        // The list also carries spread elements (feature-flag insertions, currently empty array
        // literals); they are matched like the ids and re-emitted verbatim, so a flagged entry appears
        // in the rank order exactly where the stock list placed it.
        id: 'PATCH-WEBVIEW-ACTION-ORDER',
        file: 'webview/index.js',
        find: /\["model",((?:(?:"[\w-]+",|\.\.\.(?:\[[^\]]*\]|[\w$]+),)*)*)"toggle-thinking",((?:(?:"[\w-]+",|\.\.\.(?:\[[^\]]*\]|[\w$]+),)*)*)"account-usage"\]/,
        replace: (_found, beforeThinking, beforeAccount) =>
            `["ccx-environment","ccx-cli","ccx-provider","model",${beforeThinking}"toggle-thinking","ccx-autocompact","ccx-full-history",` +
            `${beforeAccount}"ccx-health","account-usage"]/*__ccx*/`,
        where: 'replace',
    },
    // --- Pinned sessions (three hooks in the session-list component) -----------------------------
    //
    // The stock list is re-derived from scratch on every render, so a pin cannot be a DOM move: it is
    // a sort applied where the app computes the list. These anchors sit in the component rendering
    // "Search sessions…", captured structurally because a `$`-prefixed parameter name (`$e`) needs
    // `[\w$]+`, not `\w+`, to survive the round trip; a plain `\w+` silently fails to match there.
    {
        // Right where the search query's own state is declared: adds the pinned session ids state
        // pair and hands its setter to the page in the same expression, the same way injection point
        // #4 hands over the registry and session. Both hook aliases are captured rather than
        // hardcoded — useState and useRef are locals like any other, and the minifier renames them at
        // will.
        //
        // Pinning has to be state rather than a value the page reads at render time: nothing in the
        // component re-runs when a pin is toggled, so without a state write the list would keep its
        // old order until something else happened to re-render it.
        //
        // 2.1.259 slid two more declarations between the query state and the rename state; 2.1.345
        // put another pair between the rename state and the refs map. Both gaps are captured and
        // re-emitted verbatim. Anchoring on the pair that still brackets the insertion keeps the
        // match unique — a bare `useState("")` is not.
        id: 'PATCH-WEBVIEW-SEARCH-STATE',
        file: 'webview/index.js',
        find: /,\[([\w$]+),([\w$]+)\]=([\w$]+)\(""\),([\s\S]{0,160}?)\[([\w$]+),([\w$]+)\]=\3\(null\),([\s\S]{0,100}?)([\w$]+)=([\w$]+)\(new Map\)/,
        replace: (_found, query, setQuery, useState, between, renaming, setRenaming, gap2, refs, useRef) =>
            `,[${query},${setQuery}]=${useState}(""),[ccxPinnedIds,ccxSetPinnedIds]=${useState}(null),` +
            `ccxPinHandoff=(globalThis.__ccx&&globalThis.__ccx.onPinState&&globalThis.__ccx.onPinState(ccxSetPinnedIds)),` +
            `${between}[${renaming},${setRenaming}]=${useState}(null),${gap2}${refs}=${useRef}(new Map)`,
        where: 'replace',
    },
    {
        // The open-state accessor, handed over on globalThis rather than captured into the sort's own
        // signature. pinSort needs it to rank a row — "running"/"waiting"/"idle"/"unread" — and through
        // 2.1.258 the accessor sat directly after the memo, so one anchor covered both.
        //
        // 2.1.259 moved it ABOVE the memo, so a single anchor spanning the pair would overlap that
        // point's own match. Two short anchors do not.
        //
        // `openState:` is a property name rather than a minified local, which makes this the steadiest
        // anchor in the component. The assignment rides the same `let` chain, so it re-runs on every
        // render and a useCallback identity change never leaves a stale accessor behind.
        id: 'PATCH-WEBVIEW-OPEN-STATE',
        file: 'webview/index.js',
        find: /([\w$]+)=[\w$]+\(\(([\w$]+)\)=>\(\{openState:([\w$]+)\(\2\),remoteStatus:/,
        replace: (found, _pair, _row, accessor) =>
            `ccxOpenStateHandoff=(globalThis.__ccxOpenState=${accessor}),` + found,
        where: 'replace',
    },
    {
        // pinSort orders the list by pin first and then by how alive the session is. This is the list
        // the app renders AND the one it builds its keyboard-navigation index from, so sorting it here
        // — rather than moving rows in the DOM — keeps arrow keys agreeing with what is on screen, and
        // survives every re-render because it is part of the render.
        //
        // Through 2.1.252 the sort rode along in #7's signature, spliced onto the filter's own result
        // across a 700-byte gap, because the accessor it needs was that far down the same `let` chain.
        // 2.1.257 ended that arrangement: the app no longer renders the filter's result. A memo now
        // sits between them and partitions open sessions to the front (`[...open,...rest]`, stable
        // within each half), and the grouping call takes THAT memo — so the sort has to reassign the
        // memo, not the filter. Sorting the filter's result would be discarded a line later.
        //
        // The stock partition is a coarser version of the same idea — open first, everything else
        // after, no pins and no running/idle distinction — and pinSort re-blocks its output into all
        // its own ranks, so the two compose rather than fight.
        //
        // The memo itself has held from 2.1.257 through 2.1.259; only the accessor moved, which is why
        // that half is the separate point above.
        //
        // The fourth argument is the search ordering: the ids #7 saw match by name, so a row found by
        // its title ranks above one found only in its transcript. It is read off globalThis for the
        // same reason the accessor is — #7's locals are a statement away and not in scope here — and
        // it is null on a query-less render, which leaves the order as pins-and-liveness alone.
        // Through 2.1.333 the list is a partition memo that takes the filter's result. 2.1.345 drops
        // the memo and renders the filter's list directly, so the anchor takes whichever the release
        // has: the memo when present, otherwise the filter (the negative lookahead keeps the filter
        // branch from also matching on builds that still carry the memo).
        id: 'PATCH-WEBVIEW-PIN-SORT',
        file: 'webview/index.js',
        find: /,(?:([\w$]+)=[\w$]+\(\(\)=>\{if\(!([\w$]+)\)return ([\w$]+);return [\w$]+\(\3,\(([\w$]+)\)=>[\w$]+\(\4\)===!0\)\},\[\3,\2,[\w$]+\]\)|([\w$]+)=!([\w$]+)\?([\w$]+):\7\.filter\(\(([\w$]+)\)=>\{[\s\S]{0,200}?\}\)(?!,[\w$]+=[\w$]+\(\(\)=>\{if\())/,
        replace: (found, sortedMemo, _q, _l, _item, sortedFilter) => {
            const sorted = sortedMemo || sortedFilter;
            return found +
                `,ccxPinSorted=(${sorted}=globalThis.__ccx&&globalThis.__ccx.pinSort` +
                `?globalThis.__ccx.pinSort(${sorted},ccxPinnedIds,globalThis.__ccxOpenState)` +
                `:${sorted})`;
        },
        where: 'replace',
    },
    {
        // The call that splits the sorted list into sections — groups, ungrouped, archived — and the last
        // of those is rendered last no matter what #9 did with the order. An archived session found by
        // its NAME therefore sat under the "Archived sessions" fold, below every transcript hit, which is
        // the one place a user who just typed that name is not looking. The fourth argument is the
        // is-archived predicate this one call partitions by, so it is wrapped here — and only here: every
        // other read of it (the Archive/Unarchive control, the drag rules, the group counts) is the app's
        // own and untouched, so a lifted row still behaves like the archived session it is.
        //
        // The wrapper is the page's, for the same reason the sort is: the rule lives in one readable
        // place rather than in a string this file assembles. Without a query the page hands the original
        // predicate straight back, identity included, so a query-less render partitions exactly as stock.
        //
        // The grouping call takes `F1?N:[]` — the app already disables grouping while a query is typed —
        // so a lifted row lands in `ungrouped`, which is the block the sort ordered.
        id: 'PATCH-WEBVIEW-ARCHIVED-FILTER',
        file: 'webview/index.js',
        find: /([\w$]+)=([\w$]+)&&!([\w$]+),([\w$]+)=([\w$]+)\(\1\?([\w$]+):\[\],([\w$]+),([\w$]+),([\w$]+)\)/,
        replace: (_found, grouping, groupsOn, query, result, groupFn, groups, list, idOf, isArchived) =>
            `${grouping}=${groupsOn}&&!${query},${result}=${groupFn}(${grouping}?${groups}:[],${list},${idOf},` +
            `globalThis.__ccx&&globalThis.__ccx.archivedFilter` +
            `?globalThis.__ccx.archivedFilter(${isArchived}):${isArchived})`,
        where: 'replace',
    },
    // --- History before compaction (five hooks, all inert while the switch is off) ---------------
    //
    // The transcript the page opens is rebuilt by extension.js, and the bundle carries that code twice:
    // once for the default projects directory and once for a CLAUDE_CONFIG_DIR one. Which copy runs
    // depends on the machine, so #12 and #13 patch both and expect exactly two hits each.
    {
        // The walk that turns transcript lines into the conversation. It indexes every line by uuid,
        // relinks each compaction's kept tail, then follows parentUuid back from the newest message —
        // and a compact_boundary's parentUuid is null, so that is where the page's history starts.
        // The hook runs between the index and the relink, while every parentUuid is still the one on
        // disk, and gives each boundary back its real parent. The relink loop that follows is the
        // anchor, so the hook cannot drift in front of the index it needs. Only the first parameter is
        // captured: 2.1.284 gave the walk a second, optional one that reports the leaf it chose.
        //
        // 2.1.333 builds children sets for compaction anchors between the index and the relink, so the
        // two loops are no longer adjacent and the span between them is captured. The gap is real code
        // — dropping it deleted the anchor bookkeeping and with it the opening of every compacted
        // session — so it is re-emitted verbatim, with the hook between the gap and the relink.
        id: 'PATCH-HISTORY-STITCH-COMPACTIONS',
        file: 'extension.js',
        hits: [1, 2],
        find: /(async function [\w$]+\(([\w$]+)(?:,[\w$]+)*\)\{let ([\w$]+)=new Map;for\(let ([\w$]+) of \2\)\3\.set\(\4\.uuid,\4\);)([\s\S]{0,600}?)(let [\w$]+=0;for\(let ([\w$]+) of \3\.values\(\)\)\{if\(\7\.type!=="system"\|\|\7\.subtype!=="compact_boundary"\)continue;)/,
        replace: (_found, index, _lines, byUuid, _line, gap, relink) =>
            `${index}${gap}(()=>{try{${HOST_LOAD}require(__p).stitchCompactions(${byUuid})}catch(__e){}})();${relink}`,
        where: 'replace',
    },
    {
        // The reader in front of that walk. Past 5 MB it hands over only the bytes after the last
        // boundary, so there would be nothing to stitch to. The stock opt-out is an environment
        // variable, and setting it in the extension host would leak into every CLI it spawns.
        id: 'PATCH-HISTORY-BEFORE-COMPACTION',
        file: 'extension.js',
        hits: [1, 2],
        find: /if\(([\w$]+)>([\w$]+)&&!([\w$]+)\.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP\)(return\(await [\w$]+\()/,
        replace: (_found, size, limit, env, tail) =>
            `if(${size}>${limit}&&!${env}.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP&&` +
            `!(()=>{try{${HOST_LOAD}return require(__p).historyBeforeCompaction()}catch(__e){return!1}})())${tail}`,
        where: 'replace',
    },
    {
        // The page's own cap: past 600 messages it keeps 500, dropping tool-only turns first and then
        // the oldest. It applies to a live tab as much as to a reopened one, and a history that reaches
        // back past a compaction crosses it on any long session.
        id: 'PATCH-HISTORY-AFTER-COMPACTION',
        file: 'webview/index.js',
        find: /(function [\w$]+\(([\w$]+),[\w$]+\)\{if\()(\2\.length<=[\w$]+)(\)return\{messages:\2,removedIndices:\[\]\};)/,
        replace: (_found, head, _list, cond, tail) =>
            `${head}${cond}||globalThis.__ccx&&globalThis.__ccx.keepEveryMessage&&globalThis.__ccx.keepEveryMessage()${tail}`,
        where: 'replace',
    },
    {
        // A user message's action menu — fork from here, rewind code, fork and rewind. From a message
        // before the compaction every one of them forks the uncompacted transcript up to that point,
        // so the button is not rendered there. Placed after the component's hooks, where the stock
        // code already returns null for a tab with no session id. Through 2.1.294 the selected
        // message's fork point was found by scanning backward; 2.1.296 delegates that lookup to
        // `y51(messages,index)`. The stable `messages.indexOf(message)` relationship spans both.
        id: 'PATCH-FORK-BEFORE-COMPACTION',
        file: 'webview/index.js',
        // 2.1.332 reads the message list with `.messages.peek()` inside the rewind guard, so the
        // list read is an alternation; the injected check still goes through `.messages.value`.
        find: /let ([\w$]+)=([\w$]+)\.sessionId\.value;if\(!\1\)return null;let ([\w$]+)=(?:\2\.messages\.(?:value|peek\(\))|[\w$]+\(\2\.messages\.(?:value|peek\(\)),\1\))[\s\S]{0,160}?\.indexOf\(([\w$]+)\)/,
        replace: (found, id, session, _list, _accessor, message) =>
            found.replace(
                `if(!${id})return null;`,
                () =>
                    `if(!${id})return null;if(globalThis.__ccx&&globalThis.__ccx.beforeCompaction&&` +
                    `globalThis.__ccx.beforeCompaction(${session}.messages.value,${message}))return null;`,
            ),
        where: 'replace',
    },
    {
        // The same fork reached from the other side: Rewind in the Context section lists every prompt
        // of the tab to pick one. Messages before the compaction are left out of that list.
        id: 'PATCH-REWIND-CONTEXT-SECTION',
        file: 'webview/index.js',
        // 2.1.333 reads the list entry via a helper call instead of direct indexing; 2.1.345
        // walks `entries()` instead of an index counter and adds an `isUnsent` skip.
        find: /for\(let\s*(?:[\w$]+=0;[\w$]+<([\w$]+)\.length;[\w$]+\+\+\)\{let [\w$]+=(?:\1\[[\w$]+\]|[\w$]+\(\1,[\w$]+\));|\[[\w$]+,([\w$]+)\]\s*of\s*([\w$]+)\.entries\(\)\)\{)if\(([\w$]+)\.type!=="user"\|\|\4\.isSynthetic\|\|!\4\.uuid\|\|(?:\4\.isUnsent\|\|)?\4\.parentToolUseId\)continue;/,
        replace: (found, listOld, _msgNew, listNew, message) => {
            const list = listOld || listNew;
            return found.replace(
                `||${message}.parentToolUseId)continue;`,
                () =>
                    `||${message}.parentToolUseId||globalThis.__ccx&&globalThis.__ccx.beforeCompaction&&` +
                    `globalThis.__ccx.beforeCompaction(${list},${message}))continue;`,
            );
        },
        where: 'replace',
    },
    // --- Working without a Claude.ai or Console account ------------------------------------------
    //
    // Claude Code's webview refuses to draw the session view until it believes an Anthropic account is
    // signed in, which blocks a Vannevar profile (DeepSeek, OpenAI, Gemini, …) exactly when it is the
    // only provider the user has. The gate is one memo — isAuthenticated — and the two patches below
    // let a page-level flag stand in for the account: the sign-in screen gains a button that opts out,
    // and the memo honours it once the page has opted out.
    {
        // The third login button's own note is the anchor: it is user-facing text rather than a
        // minified name, so it survives the renames that move every enclosing local. The button and
        // its note are appended as siblings after the stock third-party group — the group's wrapper
        // component destructures only its first two children (button + note) and renders those, so a
        // third child put inside that array never reaches the DOM. The click persists the choice in
        // localStorage and flips the login gate in place through the store the component already
        // holds; the restored flag (see runtime/webview.js) still covers later page loads.
        id: 'PATCH-NO-AUTH-LOGIN',
        file: 'webview/index.js',
        // 2.1.345 makes the note's children a ternary ("Setup guide" / the instructions), so the
        // text is matched inside a bounded gap instead of as the whole children value. The store
        // local comes from the cloudProvider limit read just above the note, and the trailing `]})`
        // closes the wrapper call that owns the stock button and note. Add our button and note as a
        // second call of that same wrapper so they receive the stock method-card styling and the
        // accessibility description wiring instead of floating as a raw button under the group.
        find: /([\w$]+)\.signInLimits\?\.cloudProvider!==!1[\s\S]{0,8000}?([\w$]+)&&([\w$]+)\(([\w$]+),\{children:\[[\w$]+\([\s\S]{0,2000}?([\w$]+)\("p",\{className:([\w$]+)\.noteBeneathButton,children:[\s\S]{0,120}?"Instructions on how to use API keys or third-party providers\."\}\)\]\}\)/,
        replace: (found, store, _cond, factory, wrapper, jsx, cls) =>
            found +
            `, ${factory}(${wrapper},{children:[` +
            `${jsx}("button",{className:${cls}.fullWidthButton,onClick:()=>{` +
            `try{localStorage.setItem("ccx:skipAnthropicLogin","1")}catch(__e){}` +
            `globalThis.__ccxNoAuth=!0,${store}&&${store}.forceLogin&&(${store}.forceLogin.value=!0,` +
            `${store}.closeLogin&&${store}.closeLogin())},children:"Use without Anthropic login"}),` +
            `${jsx}("p",{className:${cls}.noteBeneathButton,` +
            `children:"Work with your configured API profiles - no Claude.ai or Console account needed."})]})`,
        where: 'replace',
    },
    {
        // The gate itself. The flag is read in front of the account check, so an opted-out page never
        // has to have a token, an authStatus or a session view; the stock expression is kept as the
        // fallback behind the ||, so a page that never opted out is byte-for-byte the old behaviour.
        id: 'PATCH-NO-AUTH-GATE',
        file: 'webview/index.js',
        find: /([\w$]+)=([\w$]+)\(\(\)=>!this\.forceLogin\.value&&this\.hasSessionView\.value\)/,
        replace: (_found, name, memo) =>
            `${name}=${memo}(()=>!!globalThis.__ccxNoAuth||!this.forceLogin.value&&this.hasSessionView.value)`,
        where: 'replace',
    },
    {
        // Last, the reflex: a failed request reports authentication_failed and the app calls showLogin()
        // to put the sign-in screen back up over a session that is perfectly usable on another provider.
        // An opted-out page leaves that call inert, so the profile keeps working instead of being
        // interrupted by a prompt it has already answered.
        id: 'PATCH-NO-AUTH-SHOW-LOGIN',
        file: 'webview/index.js',
        // 2.1.332 gives the method a parameter and a leading statement (the refusal bookkeeping);
        // later releases add more bookkeeping statements, so the leading text is carried through
        // as an opaque gap and only the forceLogin assignment is guarded.
        find: /showLogin\(([\w$]*)\)\{([\s\S]{0,300}?)this\.forceLogin\.value=!0\}/,
        replace: (_found, param, leading) =>
            `showLogin(${param}){${leading}globalThis.__ccxNoAuth||(this.forceLogin.value=!0)}`,
        where: 'replace',
    },
    // --- The agent map's row: when the subagent was called ---------------------------------------
    {
        // A row's meta line is built by one small function — the run's duration, its token count, joined
        // with " · " and filtered of the halves it has nothing for — so the line reads `5m 1s · 77.9k
        // tokens` and never says when the run was called. Two runs of the same length are told apart by
        // that, so the call's own clock time is spliced in as the first element of the array and the
        // stock filter drops it back out where the entry has no start time.
        //
        // The time itself is the page's (`__ccx.callTime`, runtime/webview.js) rather than a date
        // expression assembled here, for the same reason the sort and the archived filter are: the
        // format lives in one readable place, and the row keeps working in a build that renamed every
        // local in the file.
        //
        // The signature is structural. The function is the only one in the bundle that reads
        // `usage?.totalTokens` as its second `let`, and the duration local in front of it comes out of
        // the match rather than being named — the same helper call the stock code makes — so a renamed
        // formatter or a renamed parameter rides along. One match in 2.1.280 through 2.1.286.
        id: 'PATCH-CCX-CALL-TIME',
        file: 'webview/index.js',
        find: /function ([\w$]+)\(([\w$]+),([\w$]+)\)\{let ([\w$]+)=([\w$]+)\(\2,\3\),([\w$]+)=\2\.usage\?\.totalTokens;return\[/,
        replace: (_found, fn, agent, now, duration, durationOf, tokens) =>
            `function ${fn}(${agent},${now}){let ${duration}=${durationOf}(${agent},${now}),` +
            `${tokens}=${agent}.usage?.totalTokens,` +
            `__ccxAt=globalThis.__ccx&&globalThis.__ccx.callTime?globalThis.__ccx.callTime(${agent}.startTime):void 0;` +
            `return[__ccxAt,`,
        where: 'replace',
    },
    {
        // Anchor the row's status and meta child together, not an arbitrary text-producing helper.
        // 2.1.330 dropped the `data-agent-status` attribute, so the title span's `rowTitle`
        // class carries the marker instead; the row's own `rowMeta` child still bounds the match.
        // 2.1.332 appends a trailing `null` to the row's children after the meta span, so that
        // tail is captured whole and re-emitted (the session row below does the same).
        id: 'PATCH-MAP-PROGRESS',
        file: 'webview/index.js',
        find: /function ([\w$]+)\(\{agent:([\w$]+),waiting:([\w$]+),onClick:([\w$]+)\}\)\{([\s\S]{0,900}?),(([\w$]+)\("span",\{className:([\w$]+)\.rowMeta,[\s\S]{0,200}\}\)),?([\s\S]{0,80}?)\]\}\)\}/,
        replace: (_found, fn, agent, waiting, click, body, rowMetaSpan, h, styles, tail) =>
            `function ${fn}({agent:${agent},waiting:${waiting},onClick:${click}}){${body},` +
            `${rowMetaSpan},globalThis.__ccx?.mapProgress(${agent},void 0,${h})${tail?','+tail:''}]})}`,
        where: 'replace',
    },
    {
        // The root subscribes to the same map signal as the dialog's child list.
        // 2.1.332 appends a trailing `null` to the row's children; the tail is captured and re-emitted.
        // 2.1.345 makes the meta children a nested expression, so the whole span is captured opaque.
        id: 'PATCH-WEBVIEW-CCX-AGENT-MAP',
        file: 'webview/index.js',
        find: /function ([\w$]+)\(\{session:([\w$]+),onClick:([\w$]+)\}\)\{([\s\S]{0,600}?\.rowMain[\s\S]{0,500}?),(([\w$]+)\("span",\{className:([\w$]+)\.rowMeta,[\s\S]{0,400}?\}\)),?([\s\S]{0,80}?)\]\}\)\}/,
        replace: (_found, fn, session, click, body, rowMetaSpan, h, styles, tail) =>
            `function ${fn}({session:${session},onClick:${click}}){${session}.agentMapAgents.value;${body},` +
            `${rowMetaSpan},` +
            `globalThis.__ccx?.mapProgress(null,${session},${h})${tail ? ',' + tail : ''}]})}`,
        where: 'replace',
    },
    // --- Plugin channels: the session's own `enableChannel` control request ----------------------
    {
        // Claude Code's plugin channels (the Telegram bridge) are launched with `--channels
        // plugin:telegram@claude-plugins-official`, and that flag is out of reach here for a reason
        // worth writing down: the SDK's transport is built from an object literal that names every
        // field it forwards — `new <T>({abortController:…,extraArgs:…,pathToClaudeCodeExecutable:…,
        // env:…})` — and `channels` is not one of them, even though the argv builder it feeds does read
        // `this.options.channels`. So the flag can never be reached from the options the extension
        // hands the SDK. What is reachable is the runtime path, the same one Remote Control takes:
        // the session's query object carries `enableChannel(serverName)`, which sends the
        // `channel_enable` control request. The CLI resolves the server's pluginSource from it, insists
        // on a marketplace plugin and applies the organization's policy, which is what the menu row
        // reports back.
        //
        // `channelInitialized(ch)` is where the manager and the channel id meet after the record
        // exists — `this.channels.get(ch)` already holds `{query,…}` at its first line, and it runs
        // once per channel right after `system/init`. Both are handed over; the host cannot reach
        // either from the webview it hooks.
        //
        // Optional on purpose: the three oldest releases on the verified list (2.1.274, 2.1.276,
        // 2.1.278) are not installed on the machine this was written on, so the anchor could not be
        // checked against them, and a miss there must not refuse the whole patch. A miss is not silent
        // — EXPECTATIONS below prints a NOTE for it, and the menu row says so rather than pretending.
        id: 'PATCH-WEBVIEW-CHANNEL-INIT',
        file: 'extension.js',
        optional: true,
        find: CHANNEL_INITIALIZED,
        replace: (_found, channel) =>
            `channelInitialized(${channel}){try{` +
            HOST_REQUIRE +
            `let __f=require(__p).onChannelReady;__f&&__f(this,${channel})}catch(__e){}`,
        where: 'replace',
    },
    {
        // The permission question is the host's to answer — the CLI asks over this callback, which is
        // why the dialog exists at all — so wrapping it is what lets the same question also be answered
        // from a channel. The callback itself is handed back untouched, and the wrapper falls through
        // to it whenever no relay is running or nothing is listening: this adds a second place an answer
        // may come from, never a second decision.
        id: 'PATCH-WEBVIEW-CHANNEL-SPAWN',
        file: 'extension.js',
        optional: true,
        // 2.1.345 wraps the canUseTool value in a helper call/ternary, so it is captured as an
        // opaque expression rather than a bare identifier.
        find: /async spawnClaude\(([\w$]+),([\w$]+),([\s\S]{0,6000}?)canUseTool:([\s\S]{0,300}?),onUserDialog:([\w$]+)/,
        replace: (_found, channel, resume, middle, canUse, dialog) =>
            `async spawnClaude(${channel},${resume},${middle}canUseTool:(()=>{try{` +
            HOST_REQUIRE +
            `let __w=require(__p).wrapCanUseTool;return __w?__w(${canUse},{channelId:${channel}}):${canUse}}catch(__e){return ${canUse}}})(),onUserDialog:${dialog}`,
        where: 'replace',
    },
];

// Things the injected code drives without patching them. Losing one is not an error — Vannevar
// fails closed, the menu item is simply absent — but it is silent, and this is the only place the
// disappearance is visible before a user notices the gesture stopped working.
//
// The retract gesture no longer depends on the stock Rewind action (it talks to the session object
// that injection point #4 already hands over), so nothing is checked for it here.
//
// The channel hook is the other kind of entry: the anchor is optional, so a release without it is not
// refused — and without this line that would be a patch that quietly does not do what it says.
const EXPECTATIONS = [{ file: 'extension.js', find: CHANNEL_INITIALIZED, what: 'channelInitialized()' }];

const MARKER = '__ccx';

// The one line the automatic callers parse. `--if-needed` is what extension.js and the in-session
// watcher run, and both have to tell "nothing to do" from "the patch was just re-applied, this window
// is running the old bundle" — the second one is what earns a reload prompt.
const RESULT = {
    upToDate: 'ccx-result: up-to-date',
    patched: 'ccx-result: patched',
    // Followed by "<installed> <verified-against>" — a patch that went onto a version nobody checked
    unverified: 'ccx-unverified:',
};

function versionOf(dirName) {
    const m = dirName.match(/anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/);
    return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
}

// What the extension stamped beside this copy of the patcher: its own version, the Claude Code releases
// the signatures were checked against, and the bundle the extension host resolved through the VS Code
// API. The extension's own package.json is not above this file — the runtime lives in ~/.claude/vannevar
// — so the stamp is the only place these can come from.
//
// It is also where the extensions root comes from. A hand-run `apply-patch.mjs` with no --dir has to
// guess, and guessing ~/.vscode/extensions is wrong in Cursor, Windsurf, Insiders and on a Remote-SSH
// host; the parent of the path the extension resolved is right in all of them.
function stampMeta() {
    try {
        const json = JSON.parse(readFileSync(new URL('./patch-version.json', import.meta.url), 'utf8'));
        return {
            version: json.version || null,
            verifiedAgainst: Array.isArray(json.verifiedAgainst) ? json.verifiedAgainst : [],
            extensionPath: typeof json.extensionPath === 'string' ? json.extensionPath : null,
        };
    } catch {
        return { version: null, verifiedAgainst: [], extensionPath: null };
    }
}

const STAMP = stampMeta();

function extensionsRoot() {
    if (STAMP.extensionPath) return path.dirname(STAMP.extensionPath);
    return path.join(homedir(), '.vscode', 'extensions');
}

// Old versions linger on disk after an update, so pick by version number rather than by name —
// "2.1.99" sorts above "2.1.222" lexically. Folders VS Code has already retired are skipped.
function findExtensionDir() {
    const argDir = process.argv.find((a) => a.startsWith('--dir='));
    if (argDir) return argDir.slice('--dir='.length);
    const root = extensionsRoot();
    let obsolete = {};
    try {
        obsolete = JSON.parse(readFileSync(path.join(root, '.obsolete'), 'utf8')) || {};
    } catch {}
    const all = readdirSync(root).filter((d) => d.startsWith('anthropic.claude-code-'));
    const dirs = all.filter((d) => !obsolete[d]);
    if (!dirs.length) throw Error(`Claude Code extension not found in ${root}`);
    const newest = dirs.sort((a, b) => {
        const [x, y] = [versionOf(a), versionOf(b)];
        return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    }).at(-1);
    if (all.length > 1) console.log(`(${all.length} versions on disk, using the newest active one)`);
    return path.join(root, newest);
}

// The extension carries its own version now, so "supported" is no longer one number that has to equal
// the installed release — it is the list of releases somebody actually looked at. A release not on that
// list is unverified, which is a warning and never a stop: most signatures match the shape of the code
// rather than the names in it, so a new release usually takes the patch fine.
function checkVersion(dir) {
    const verified = STAMP.verifiedAgainst;
    const installed = (path.basename(dir).match(/anthropic\.claude-code-(\d+\.\d+\.\d+)/) || [])[1];
    const differs = Boolean(verified.length && installed && !verified.includes(installed));
    const supported = verified.join(', ') || 'unknown';
    console.log(`patcher:   ${STAMP.version || 'unknown'} (verified against ${supported})`);
    if (differs) {
        console.log(`  installed: ${installed}`);
        console.log('  WARNING: this release was not verified. If the signatures changed, the patch stops with an error.');
    }
    return { supported: verified[0] || null, installed, differs };
}


function backupPath(file) {
    return file + '.ccx-orig';
}

function patchedFiles() {
    return [...new Set(PATCHES.map((p) => p.file))];
}

// The marker alone answers "somebody patched this", which is not the question `--if-needed` is asking.
// Claudapter's hooks carry the same marker and load their host.js out of a different directory, and a
// runtime this install does not maintain is exactly as useful as no runtime at all — the menu entry is
// simply absent. So a file whose hooks name a path is patched only when that path is this one; a full
// apply over the backup then puts the right hooks on.
//
// The hooks in webview/index.js carry no path — they talk to `globalThis.__ccx`, which whichever host
// loaded last installs — so for that file the marker is still the whole answer.
const HOST_PATH = HOST_LOAD.slice(0, HOST_LOAD.indexOf(';'));
const HOST_HOOK = '/*__ccx*/let __p=';

function filePatched(dir, rel) {
    const file = path.join(dir, rel);
    if (!existsSync(file)) return false;
    const src = readFileSync(file, 'utf8');
    if (!src.includes(MARKER)) return false;
    return !src.includes(HOST_HOOK) || src.includes(HOST_PATH);
}

function restore(dir) {
    let n = 0;
    for (const rel of patchedFiles()) {
        const file = path.join(dir, rel);
        if (!existsSync(backupPath(file))) continue;
        copyFileSync(backupPath(file), file);
        n++;
    }
    console.log(n ? `Restored ${n} file(s) from backup.` : 'Nothing to restore.');
}

function reinstallGuidance() {
    return 'reinstall guidance: reinstall the Claude Code extension from the marketplace/VSIX or restore the exact pristine bundle — safe recovery is unprovable and nothing was written.';
}

function flagValue(prefix) {
    const eq = process.argv.find((a) => a.startsWith(prefix + '='));
    if (eq !== undefined) return eq.slice(prefix.length + 1);
    const i = process.argv.indexOf(prefix);
    return i !== -1 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

function registryEntryFor(rel) {
    try {
        const registry = loadRegistry(registryPath());
        return (Array.isArray(registry.patchPoints) ? registry.patchPoints : []).find((p) => p.targetFile === rel);
    } catch {}
    return null;
}

function getVersionFromDir(dir) {
    const pkgPath = path.join(dir, 'package.json');
    if (existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
            if (pkg.version && typeof pkg.version === 'string') return pkg.version;
        } catch {}
    }
    const match = path.basename(dir).match(/anthropic\.claude-code-(\d+\.\d+\.\d+)/);
    return match ? match[1] : null;
}

// Panic restore — explicit emergency path, never automatic. Recovery priority:
 // exact backup (*.ccx-orig) -> explicit --pristine-dir of the same build ->
 // registry-governed self-contained raw cleanup -> refusal.
 // Multi-file restore is transactional: every source is read before anything is written;
 // if any file cannot be recovered safely, nothing is written and the run refuses.
 // Postcondition: Vannevar markers removed + syntax valid.
 function panicRestore(dir, pristineDir) {
     const files = patchedFiles();
     const plan = [];

     // Version check for pristineDir: must match target build/version.
     let targetVersion = null;
     let pristineVersion = null;
     if (pristineDir) {
         targetVersion = getVersionFromDir(dir);
         pristineVersion = getVersionFromDir(pristineDir);
         if (targetVersion && pristineVersion && targetVersion !== pristineVersion) {
             console.error(`panic-restore: pristine version mismatch — target ${targetVersion} vs pristine ${pristineVersion}`);
             console.error(reinstallGuidance());
             return 1;
         }
     }

     for (const rel of files) {
         const file = path.join(dir, rel);
         const backup = backupPath(file);
         if (existsSync(backup)) {
             plan.push({ rel, file, kind: 'backup', source: backup });
             continue;
         }
         if (pristineDir) {
             const pristine = path.join(pristineDir, rel);
             if (existsSync(pristine)) {
                 plan.push({ rel, file, kind: 'pristine', source: pristine });
                 continue;
             }
         }
         const entry = registryEntryFor(rel);
         if (entry && entry.restorePolicy === 'self-contained') {
             plan.push({ rel, file, kind: 'cleanup', source: file });
             continue;
         }
         console.error(`panic-restore: ${rel} — no exact backup (*.ccx-orig), no pristine of the same build via --pristine-dir, and no self-contained registry restore policy`);
         console.error(reinstallGuidance());
         return 1;
     }
    // Read all sources before writing anything: fail-closed before the first write.
    // Capture original state of all target files for transactional rollback on any write failure.
    const originalState = new Map();
    for (const rel of files) {
        const file = path.join(dir, rel);
        if (existsSync(file)) {
            originalState.set(file, readFileSync(file, 'utf8'));
        }
    }

    const writes = [];
    try {
        for (const item of plan) writes.push({ file: item.file, src: readFileSync(item.source, 'utf8') });
        for (const w of writes) writeFileSync(w.file, w.src, 'utf8');
    } catch (e) {
        // Transactional rollback: restore all target files to their original state.
        for (const [file, content] of originalState) {
            try { writeFileSync(file, content, 'utf8'); } catch {}
        }
        console.error(`panic-restore: отказ перед записью — ${e.message}`);
        console.error(reinstallGuidance());
        return 1;
    }
    // Postcondition: Vannevar markers removed + syntax valid.
    for (const rel of files) {
        const file = path.join(dir, rel);
        if (readFileSync(file, 'utf8').includes(MARKER)) {
            console.error(`panic-restore: ${rel} — маркер __ccx остался после восстановления — отказ`);
            console.error(reinstallGuidance());
            return 1;
        }
        checkSyntax(file);
    }
    console.log(`panic-restore: восстановлено ${files.length} файл(ов); маркеры Vannevar удалены, синтаксис валиден`);
    return 0;
}

// A signature is either a literal string or a RegExp, for the spots where the minifier renames locals
function countHits(src, find) {
    if (typeof find === 'string') return src.split(find).length - 1;
    const flags = find.flags.includes('g') ? find.flags : find.flags + 'g';
    return (src.match(new RegExp(find.source, flags)) || []).length;
}

function everyMatch(find) {
    if (typeof find === 'string') return new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    return find.flags.includes('g') ? find : new RegExp(find.source, find.flags + 'g');
}

// Replacing through a function keeps `$` sequences in the injected code literal
function expand(patch, match) {
    const [found] = match;
    if (patch.where === 'before') return patch.insert + found;
    if (patch.where === 'after') return found + patch.insert;
    return typeof patch.replace === 'function' ? patch.replace(...match) : patch.replace;
}

// --- The patch registry ---------------------------------------------------------------------------
//
// The patch points above are the runtime's own record of what it writes into somebody else's bundle.
// `runtime/patch-points-registry.json` is that record in a form that can be read without running the
// patcher, and every entry in it carries the same stable id as the patch it describes. A patch point
// that is in one file and not in the other is a definition that drifted apart, and a bundle patched
// from a drifted definition is a bundle nobody can describe afterwards.
//
// The registry is looked up next to this file rather than in the working directory: the patcher runs
// from ~/.claude/vannevar on a user's machine and from a copied path in a test, and neither of them
// is the repository. Nothing in this block reads the user's home or looks for an installed Claude
// Code extension — that is what lets `--validate-registry` answer on a machine that has neither.
const REGISTRY_FILE = 'patch-points-registry.json';
const REGISTRY_SCHEMA = '1';

function registryPath() {
    return fileURLToPath(new URL(`./${REGISTRY_FILE}`, import.meta.url));
}

function loadRegistry(file) {
    let text;
    try {
        text = readFileSync(file, 'utf8');
    } catch (e) {
        throw Error(`patch registry not readable: ${file} (${e.code || e.message})`);
    }
    try {
        return JSON.parse(text);
    } catch (e) {
        throw Error(`patch registry is not valid JSON: ${file} (${e.message})`);
    }
}

// Every difference between the two records, as a list. An empty list means the two agree.
//
// The mapping is one-to-one in both directions: a runtime patch without a registry entry is a hook
// the registry does not describe, and a registry entry without a runtime patch is a point the
// registry claims the patcher writes and does not. The registry's `required` flag and the runtime's
// `optional` flag are not the same thing and are not compared here — `required` says the feature
// matters, `optional` says the anchor may be absent on a release that never had it.
function registryProblems(patches, registry) {
    const problems = [];
    const schema = String(registry.schemaVersion || '');
    if (schema.split('.')[0] !== REGISTRY_SCHEMA) {
        problems.push(`registry schemaVersion ${schema || '(none)'} is not ${REGISTRY_SCHEMA}.x`);
    }
    const points = Array.isArray(registry.patchPoints) ? registry.patchPoints : null;
    if (!points) {
        problems.push('registry has no patchPoints array');
        return problems;
    }
    const byId = new Map();
    for (const point of points) {
        if (byId.has(point.id)) problems.push(`duplicate registry id: ${point.id}`);
        byId.set(point.id, point);
    }
    const runtimeIds = new Set();
    for (const patch of patches) {
        if (!patch.id) {
            problems.push(`runtime patch for ${patch.file} has no id`);
            continue;
        }
        if (runtimeIds.has(patch.id)) {
            problems.push(`duplicate runtime id: ${patch.id}`);
            continue;
        }
        runtimeIds.add(patch.id);
        const point = byId.get(patch.id);
        if (!point) {
            problems.push(`runtime patch ${patch.id} has no registry entry`);
            continue;
        }
        if (point.targetFile !== patch.file) {
            problems.push(`registry entry ${patch.id} targets ${point.targetFile}, runtime patches ${patch.file}`);
        }
    }
    for (const point of points) {
        if (!runtimeIds.has(point.id)) problems.push(`registry entry ${point.id} has no runtime patch`);
    }
    return problems;
}

// `--validate-registry` answers one question — do the two records still describe the same patch
// points — and answers it without touching the machine: it runs before the extension is looked for,
// so it works in CI, in a fresh checkout and on a machine with no Claude Code installed.
function validateRegistry() {
    const file = registryPath();
    let registry = null;
    let problems = [];
    try {
        registry = loadRegistry(file);
        problems = registryProblems(PATCHES, registry);
    } catch (e) {
        problems = [e.message];
    }
    if (problems.length) {
        console.error(`patch registry mismatch (${file}):`);
        for (const problem of problems) console.error(`  ${problem}`);
        return 1;
    }
    console.log(`registry: ${file}`);
    console.log(
        `patch points: ${PATCHES.length} runtime patch(es) ↔ ${registry.patchPoints.length} registry entry(ies) — one-to-one`,
    );
    console.log('no Claude Code installation was looked for, and no user home was read');
    return 0;
}

// The check the apply path runs before it writes anything: a patch that no longer matches the
// registry is refused rather than written, because the bundle would then carry hooks the registry
// does not describe, and the next run would describe hooks that are not on it.
//
// A patcher with no registry beside it is not a mismatch — there is nothing to compare it with — so
// the patch goes on as before. The registry ships in runtime/ next to the patcher, so this only
// happens where the patcher was copied on its own.
function assertRegistryMatches() {
    const file = registryPath();
    if (!existsSync(file)) {
        console.log(`  NOTE: no patch registry beside the patcher (${file}) — the patch points are not checked`);
        return;
    }
    const problems = registryProblems(PATCHES, loadRegistry(file));
    if (problems.length) {
        throw Error(
            `patch registry mismatch (${file}) — nothing was written:\n` +
                problems.map((problem) => `  ${problem}`).join('\n'),
        );
    }
}

function apply(dir) {
    // Before a single file is read:
    // not after half the bundle has been written.
    assertRegistryMatches();
    const points = existsSync(registryPath()) ? loadRegistry(registryPath()).patchPoints : [];
    const byFile = new Map();
    for (const p of PATCHES) {
        if (!byFile.has(p.file)) byFile.set(p.file, []);
        byFile.get(p.file).push(p);
    }

    // Every file is patched in memory before any of them is written. A signature that moved in the second
    // file must not leave the first one carrying its hooks: that is a Claude Code with half a patch, and
    // not the untouched one a refused run promises.
    const written = [];
    for (const [rel, patches] of byFile) {
        const file = path.join(dir, rel);
        if (!existsSync(file)) throw Error(`missing ${file}`);
        // The backup is taken once, from a file nobody has written to. A file that already carries the
        // marker and has no backup beside it was patched by an install that is gone — baking those
        // hooks into the backup would make them permanent, and every later revert would restore them.
        if (!existsSync(backupPath(file))) {
            if (readFileSync(file, 'utf8').includes(MARKER))
                throw Error(
                    `${rel} is already patched and has no ${path.basename(backupPath(file))} beside it — ` +
                        'revert that install first, or reinstall the Claude Code extension.',
                );
            copyFileSync(file, backupPath(file));
        }

        let src = readFileSync(backupPath(file), 'utf8');
        for (const p of patches) {
            const variants = (points.find((point) => point.id === p.id)?.variants || [])
                .filter((variant) => variant.state !== 'deprecated');
            if (variants.some((variant) => variant.matcherKind === 'ast')) {
                const applicable = [];
                for (const variant of variants) {
                    if (variant.matcherKind === 'ast') {
                        const ranges = locate(src, variant);
                        if (ranges.length === 1) applicable.push({ variant, range: ranges[0] });
                    } else if (countHits(src, p.find) === (p.hits || 1)) {
                        applicable.push({ variant });
                    }
                }
                if (applicable.length !== 1) throw Error(`${rel}: ${p.id} has ${applicable.length} applicable variants — nothing was written`);
                const { range } = applicable[0];
                if (range) {
                    const raw = src.slice(range.start, range.end);
                    // Replacement captures still come from the runtime signature, bounded by the AST node.
                    if (countHits(raw, p.find) !== 1) throw Error(`${rel}: ${p.id} AST range failed replacement precondition — nothing was written`);
                    const replacement = raw.replace(p.find, (...match) => expand(p, match));
                    src = src.slice(0, range.start) + replacement + src.slice(range.end);
                    continue;
                }
            }
            // A few anchors sit in code the bundle carries twice, and `hits` says so. Anything else
            // still has to match exactly once: a second hit there means the anchor stopped being unique.
            // A release may also carry two shapes of the same hook — one anchor matching both — so
            // `hits` may list the counts that are all legitimate for it.
            //
            // `optional` relaxes that in one direction only: nothing found is allowed — the feature goes
            // off, and EXPECTATIONS says so out loud — while two hits is still a break. It is for the
            // anchors a release can simply not have yet, never for one this file is unsure about.
            const expected = p.hits || 1;
            const hits = countHits(src, p.find);
            const accepted = Array.isArray(expected) ? expected.includes(hits) : hits === expected;
            if (!accepted && !(p.optional && hits === 0))
                throw Error(`${rel}: signature matched ${hits} times (expected ${Array.isArray(expected) ? expected.join(' or ') : expected}) — bundle changed:\n  ${p.find}`);
            if (hits > 0) {
                const find = hits > 1 ? everyMatch(p.find) : p.find;
                src = src.replace(find, (...match) => expand(p, match));
            }
        }
        // The stock webview crashes its content boundary when a render component calls
        // `.findLast` on a value that turned out missing (undefined.findLast). Guarding every
        // such call with optional chaining keeps the render path alive without changing results
        // whenever the receiver is present.
        if (rel === 'webview/index.js') {
            const before = src;
            src = src.replace(/(?<!\?)\.findLast\(/g, '?.findLast(');
            if (src !== before) console.log(`hardened ${rel}: optional findLast`);
        }
        written.push({ rel, file, src, hooks: patches.length });
    }

    for (const { rel, file, src, hooks } of written) {
        writeFileSync(file, src, 'utf8');
        checkSyntax(file);
        console.log(`patched ${rel} (${hooks} hook(s))`);
    }
    checkExpectations(dir);
}

// Read from the backup: by now the file itself is patched, and an expectation is about their code
function checkExpectations(dir) {
    for (const e of EXPECTATIONS) {
        const file = backupPath(path.join(dir, e.file));
        if (!existsSync(file)) continue;
        if (countHits(readFileSync(file, 'utf8'), e.find) === 0)
            console.log(`  NOTE: ${e.file} no longer has ${e.what}. That feature is off; nothing else is affected.`);
    }
}

// process.execPath is Code.exe when this runs from inside the extension host (extension.js and
// the in-session watcher both spawn it that way), so the syntax check has to carry the flag that turns
// it back into node — otherwise the child opens an editor window instead of parsing a file.
const NODE_ENV_OPTS = { stdio: 'pipe', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };

function checkSyntax(file) {
    try {
        execFileSync(process.execPath, ['--check', file], NODE_ENV_OPTS);
        return;
    } catch (cjsError) {
        const asModule = file + '.ccx-check.mjs';
        try {
            copyFileSync(file, asModule);
            execFileSync(process.execPath, ['--check', asModule], NODE_ENV_OPTS);
        } catch {
            throw Error(`syntax check failed for ${file}:\n${cjsError.stderr}`);
        } finally {
            try {
                unlinkSync(asModule);
            } catch {}
        }
    }
}

function status(dir) {
    for (const rel of patchedFiles()) console.log(`${filePatched(dir, rel) ? 'patched  ' : 'clean    '} ${rel}`);
}

// Restoring a 2.7 MB bundle from its backup and writing it back is not atomic, and the automatic
// callers can genuinely collide: VS Code restores every window at once, each one activates this extension,
// and each activation finds the same unpatched bundle. So the decision and the write happen together under
// one lock — the loser then re-reads a bundle that is already patched and reports it, which is why the
// "is it patched" test lives inside here rather than in front of it.
//
// Atomics.wait is the only way to sleep without going async, and going async would mean threading a
// promise through a script whose every other operation is a *Sync call.
const LOCK_STALE_MS = 120_000;
const LOCK_WAIT_MS = 30_000;

function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(dir, run) {
    const lock = path.join(dir, '.ccx.lock');
    let held = null;

    for (let waited = 0; held === null; waited += 250) {
        try {
            held = openSync(lock, 'wx');
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
            // A crashed run leaves its lock behind, and nothing else would ever clear it
            let age;
            try {
                age = Date.now() - (statSync(lock).mtimeMs || 0);
            } catch (e) {
                if (e.code === 'ENOENT') continue;
                throw e;
            }
            if (age > LOCK_STALE_MS || waited >= LOCK_WAIT_MS) {
                try {
                    unlinkSync(lock);
                } catch {}
                continue;
            }
            sleep(250);
        }
    }

    try {
        return run();
    } finally {
        try {
            closeSync(held);
            unlinkSync(lock);
        } catch {}
    }
}

// The patch list and the match expander are exported for tests; everything below is the command
// itself and runs only when this file is the entrypoint, not when a test imports it.
export { PATCHES, expand };

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
// The registry check answers without touching the machine, so it runs before the extension is
// looked for: on a machine with no Claude Code installed it still has an answer to give.
if (process.argv.includes('--validate-registry')) {
    process.exit(validateRegistry());
}

const KNOWN_FLAGS = [
    '--validate-registry', '--revert', '--status', '--if-needed',
    '--panic-restore', '--pristine-dir', '--dir',
];
const unknownFlags = process.argv.slice(2).filter((a) => {
    if (KNOWN_FLAGS.some((k) => a === k || a.startsWith(k + '='))) return false;
    return a.startsWith('--');
});
if (unknownFlags.length) {
    console.error(`unknown flag(s): ${unknownFlags.join(', ')}`);
    console.error(reinstallGuidance());
    process.exit(1);
}

const dir = findExtensionDir();
console.log(`extension: ${dir}`);
const versions = checkVersion(dir);
const pristineDir = flagValue('--pristine-dir');

if (process.argv.includes('--panic-restore')) {
    process.exit(panicRestore(dir, pristineDir));
}
if (process.argv.includes('--revert')) restore(dir);
else if (process.argv.includes('--status')) status(dir);
else {
    let failure = null;
    let applied = false;
    try {
        withLock(dir, () => {
            if (process.argv.includes('--if-needed') && patchedFiles().every((rel) => filePatched(dir, rel)))
                return void console.log(RESULT.upToDate);
            apply(dir);
            applied = true;
            console.log(RESULT.patched);
            // Matching signatures are not a promise that the code around them still means the same
            // thing. Someone running the patcher by hand has the version line and the warning above in
            // front of them; an automatic run has nobody reading its output, so the mismatch has to
            // travel out to the notification the user does see.
            if (versions.differs) console.log(`${RESULT.unverified} ${versions.installed} ${versions.supported}`);
        });
    } catch (e) {
        failure = e;
    }

    // Nothing is fetched and nothing heals itself: a patch that no longer fits is reported, and the
    // fix arrives the way every other extension update does — through the VS Code updater, which
    // installs a Vannevar Code that carries signatures checked against this release.
    if (failure) throw failure;
    if (applied) console.log('\nDone. Reload VS Code window (Ctrl+Shift+P → Developer: Reload Window).');
}
}
