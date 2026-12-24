'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const vscode = require('vscode');

const HOME = os.homedir();
const DIR = path.join(HOME, '.claude', 'vannevar');
const PROFILES_DIR = path.join(HOME, '.claude', 'profiles');
const SETTINGS_FILE = path.join(HOME, '.claude', 'settings.json');
const ICONS_DIR = path.join(DIR, 'icons');
const BINDINGS_FILE = path.join(DIR, 'bindings.json');
const DEFAULT_PROFILE_FILE = path.join(DIR, 'default-profile.json');
const PI_BINDINGS_FILE = path.join(DIR, 'pi-bindings.json');
const DEFAULT_CLI_FILE = path.join(DIR, 'default-cli.json');
const SBX_SETTINGS_FILE = path.join(DIR, 'sbx.json');
const SBX_BINDINGS_FILE = path.join(DIR, 'sbx-bindings.json');
const PI_PROXY_SCRIPT = path.join(DIR, 'proxy', 'pi-server.mjs');

const PI_HEALTH_FILE = path.join(DIR, 'pi-health.json');
const HIDDEN_FILE = path.join(DIR, 'hidden-messages.json');
const PINNED_FILE = path.join(DIR, 'pinned.json');
const HEALTH_FILE = path.join(DIR, 'agent-health.json');
const HISTORY_FILE = path.join(DIR, 'full-history.json');
const ICON_EXTENSIONS = ['png', 'svg'];
// An icon is inlined into the webview as base64 — past this size it is a mistake, not an icon
const MAX_ICON_BYTES = 512 * 1024;

const { createProgressBroker } = require(path.join(DIR, 'progress-broker.js'));
const MODEL_PREFERENCES_FILE = path.join(DIR, 'model-preferences.json');
function validModelId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\x00-\x20\x7f]/.test(id);
}
let modelPreferenceStore;
function preferenceStore() {
    return modelPreferenceStore ||= require('./model-preferences.js').createModelPreferences(MODEL_PREFERENCES_FILE);
}
// Every preference belongs to the environment it was made in: host defaults and pins stay separate
// from each sandbox's. Host keys keep their legacy names so existing files keep working; other
// environments are namespaced with an `@env:<name>:` prefix.
const HOST_ENV = 'host';
function envPrefKey(env, key) {
    return !env || env === HOST_ENV ? key : '@env:' + env + ':' + key;
}
const modelPreferences = {
    get(profile, env = HOST_ENV) {
        return fs.existsSync(MODEL_PREFERENCES_FILE)
            ? preferenceStore().get(envPrefKey(env, profile)) : { pinned: [], defaultModel: null };
    },
    update(profile, action, id, env = HOST_ENV) { return preferenceStore().update(envPrefKey(env, profile), action, id); },
    getSession(sessionId, profile, env = HOST_ENV) {
        return fs.existsSync(MODEL_PREFERENCES_FILE)
            ? preferenceStore().getSession(envPrefKey(env, sessionId), envPrefKey(env, profile)) : null;
    },
    setSession(sessionId, profile, model, env = HOST_ENV) {
        return preferenceStore().setSession(envPrefKey(env, sessionId), envPrefKey(env, profile), model);
    },
};
const modelCatalogCache = new Map();

// Several versions linger on disk after an update, so compare version numbers, not names
function versionOf(dirName) {
    const m = dirName.match(/anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/);
    return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
}

// Where the extension folders are. ~/.vscode/extensions is only right in stock VS Code on this machine
// — Cursor, Windsurf and Insiders each keep their own root, and over Remote-SSH or WSL the bundle is
// under ~/.vscode-server on the remote host. The extension host already knows which one it loaded
// Claude Code from, so the root is the parent of that path and nothing has to be configured. This file
// runs inside the bundle it is asking about, so the API is always there; the home-directory guess is
// the last resort for a test harness that stubs `vscode` without it.
function extensionsRoot() {
    try {
        const running = vscode.extensions.getExtension('anthropic.claude-code')?.extensionPath;
        if (running) return path.dirname(running);
    } catch {}
    return path.join(HOME, '.vscode', 'extensions');
}

// Retired folders linger on disk until VS Code garbage-collects them, and .obsolete is what marks them.
// Skipping them matters for the update watcher, which reads "the newest folder is not the one this
// window is running" as an update having landed — an obsolete folder answering that question would send
// the patcher at a version nobody is about to load.
function newestExtensionDir({ includeObsolete = false } = {}) {
    const root = extensionsRoot();
    try {
        let obsolete = {};
        if (!includeObsolete) {
            try {
                obsolete = JSON.parse(fs.readFileSync(path.join(root, '.obsolete'), 'utf8')) || {};
            } catch {}
        }
        const dir = fs
            .readdirSync(root)
            .filter((d) => d.startsWith('anthropic.claude-code-') && !obsolete[d])
            .sort((a, b) => {
                const [x, y] = [versionOf(a), versionOf(b)];
                return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
            })
            .pop();
        return dir ? path.join(root, dir) : null;
    } catch {
        return null;
    }
}

// The extension flips the tab icon between these three on every rename_tab
const STOCK_LOGO = { idle: 'claude-logo.svg', done: 'claude-logo-done.svg', pending: 'claude-logo-pending.svg' };

function defaultIcon(state = 'idle') {
    // An icon is only a file to read, so an obsolete folder still serves it — better a stale logo than
    // none on the window that is running one
    const dir = newestExtensionDir() || newestExtensionDir({ includeObsolete: true });
    if (!dir) return null;
    const icon = path.join(dir, 'resources', STOCK_LOGO[state] || STOCK_LOGO.idle);
    return fs.existsSync(icon) ? icon : null;
}

const S = (globalThis.__ccxState ||= {
    webviews: new Set(),
    panels: new Map(),
    settingsWatcher: null,
    bindingsWatcher: null,
    defaultWatcher: null,
    profilesWatcher: null,
    extensionsWatcher: null,
    repatching: false,
    repatchTries: new Map(),
    activeSessionByPanel: new Map(),
    profileByWebview: new Map(),
    pendingProfile: null,
    // Plugin channels, keyed by the extension's channel id: one record per tab (which servers it has
    // started, and a click that arrived before the channel said it was up) and the session manager
    // that owns it.
    channels: new Map(),
    channelManagers: new Map(),
    channelHookSeen: false,
    badges: new Map(),
    iconUris: new Map(),
    warnedOverrides: new Set(),
});


// Hooks reload this module independently; progress ownership must outlive the require cache.
const progress = (S.progress ||= {
    broker: null,
    sessionCapabilities: new Map(),
    runtimeEpochs: new Map(),
    lastRuntimeRevision: new Map(),
    sessionProjections: new Map(),
    transportRevisions: new Map(),
    inactiveSessionTimers: new Map(),
    brokerSubscription: null,
    brokerSubscribedId: null,
    settings: { enabled: true, channels: true, nativeSemantic: true, expandedView: false },
    disableLatched: false,
});
const nativeBridges = (progress.nativeBridges ||= new Map());
// Launches this host started, keyed by the channel id the session manager hands over with:
// channelId -> { sessionId, webview, fresh }. It lives in the shared state because the hooks
// reload this module independently, and a launch outlives the module that recorded it.
const launchRecords = (progress.launchRecords ||= new Map());
const nativeProgress = () => require(path.join(DIR, 'native-progress.js'));
function nativeSemanticEnabled() {
    try { return progressAvailable() && vscode.workspace.getConfiguration('vannevar').get('progress.nativeSemantic', true) === true; }
    catch { return false; }
}
function bindNativeProducer(query, context) {
    if (context?.nativeBridge) nativeProgress().bindNativeProducer(query, context.nativeBridge);
}
function observeNativeFrame(query, frame) {
    if (nativeBridges.size) nativeProgress().observeNativeFrame(query, frame);
}
function getProgressBroker() {
    if (!progress.broker) {
        progress.broker = createProgressBroker({ listen: true });
    }
    return progress.broker;
}

// Session capability storage
const sessionCapabilities = progress.sessionCapabilities; // sessionId -> { capability, webview }

function issueSessionCapability(sessionId, webview) {
    if (!progressAvailable()) return null;
    try {
        const broker = getProgressBroker();
        const issued = broker.issueSessionCapability(sessionId);
        sessionCapabilities.set(sessionId, { capability: issued.capability, webview });
        dlog('session capability issued', { sessionId });
        return issued.capability;
    } catch (e) {
        dlog('session capability issue failed', { sessionId, error: e && e.message });
        return null;
    }
}

function revokeSessionCapability(sessionId) {
    nativeBridges.get(sessionId)?.dispose();
    nativeBridges.delete(sessionId);
    if (!progressAvailable()) return false;
    const entry = sessionCapabilities.get(sessionId);
    if (!entry) return false;
    try {
        const broker = getProgressBroker();
        // Find the capability hash by looking up the token
        // The broker stores capabilities by hash, we need to find the right one
        // Since we don't have direct access to the hash, we'll use the broker's revokeCapability
        // but we need the hash. Let's store the hash too.
        // For now, we'll iterate through the broker's capabilities to find the one for this session
        // Actually, the broker's issueSessionCapability returns the token, we can hash it
        const crypto = require('crypto');
        const hash = crypto.createHash('sha256').update(entry.capability).digest('hex');
        broker.revokeCapability(hash);
        sessionCapabilities.delete(sessionId);
        dlog('session capability revoked', { sessionId });
        return true;
    } catch (e) {
        dlog('session capability revoke failed', { sessionId, error: e && e.message });
        return false;
    }
}

function getSessionCapability(sessionId) {
    if (!progressAvailable()) return null;
    const entry = sessionCapabilities.get(sessionId);
    return entry ? entry.capability : null;
}

// Replace broker (security rollback) - revokes all existing capabilities
function replaceProgressBroker() {
    if (!progressAvailable()) return;
    try {
        if (progress.broker) {
            progress.broker.close();
        }
        progress.broker = createProgressBroker({ listen: true });
        // Revoke all session capabilities since broker instance changed
        for (const sessionId of sessionCapabilities.keys()) {
            revokeSessionCapability(sessionId);
        }
        // A new broker instance resets every page's ordering baseline: fresh epochs, full snapshots.
        resetProgressTransport();
        dlog('progress broker replaced, all capabilities revoked');
    } catch (e) {
        dlog('progress broker replace failed', { error: e && e.message });
    }
}

// Close progress broker (extension deactivation)
function closeProgressBroker() {
    try {
        for (const bridge of nativeBridges.values()) bridge.dispose();
        nativeBridges.clear();
        if (progress.broker) {
            progress.broker.close();
            progress.broker = null;
        }
        sessionCapabilities.clear();
        try { if (progress.brokerSubscription) progress.brokerSubscription(); } catch {}
        progress.brokerSubscription = null;
        progress.brokerSubscribedId = null;
        runtimeEpochs.clear();
        lastRuntimeRevision.clear();
        sessionProjections.clear();
        transportRevisions.clear();
        for (const timer of inactiveSessionTimers.values()) clearTimeout(timer);
        inactiveSessionTimers.clear();
        for (const panel of S.panels.keys()) decorate(panel);
        dlog('progress broker closed');
    } catch (e) {
        dlog('progress broker close failed', { error: e && e.message });
    }
}

// Progress settings: sticky channels preference, enabled gate, emergency disable
const progressSettings = progress.settings;
function isProgressEnabled() {
    if (process.env.VANNEVAR_DISABLE_PROGRESS === '1') return false;
    try {
        return vscode.workspace.getConfiguration('vannevar').get('progress.enabled', progressSettings.enabled) === true;
    } catch (e) {
        return progressSettings.enabled;
    }
}

function progressAvailable() {
    if (!isProgressEnabled()) {
        if (!progress.disableLatched) {
            progress.disableLatched = true;
            for (const webview of S.webviews) {
                post(webview, {
                    type: 'ccx:progressSnapshot',
                    sessionId: webview.__ccxSessionId || null,
                    runtimeEpoch: null,
                    brokerInstanceId: null,
                    revision: -1,
                    root: null,
                    broker: null,
                    disabled: true,
                });
            }
            closeProgressBroker();
        }
        return false;
    }
    progress.disableLatched = false;
    return true;
}
// --- Broker state transport ---------------------------------------------------------------------
//
// The host is the sole authority on progress ordering. When a page attaches to a session it is given
// one producer `runtimeEpoch`, and the host keeps the highest `runtimeRevision` it has accepted for
// that (session, epoch) pair. A runtime event carrying any other epoch belongs to a producer that was
// replaced — typically a webview reload — and is dropped whole; within the current epoch a revision
// that is old or equal is dropped too. Revisions are generated broker/host side, so a late-joining or
// restarted page can never roll the state back. The four canonical message types are
// `ccx:progressRuntime` and `ccx:requestProgressSnapshot` (page to host) and `ccx:progressSnapshot`
// and `ccx:progressDelta` (host to page).
const runtimeEpochs = progress.runtimeEpochs;         // sessionId -> current producer runtimeEpoch
const lastRuntimeRevision = progress.lastRuntimeRevision;   // `${sessionId}:${epoch}` -> highest accepted revision
const sessionProjections = progress.sessionProjections;    // sessionId -> latest accepted runtime projection
const transportRevisions = progress.transportRevisions;   // host-issued outbound revision, independent of producer counters
const inactiveSessionTimers = progress.inactiveSessionTimers;

function newRuntimeEpoch() {
    return crypto.randomBytes(8).toString('hex');
}

// Issue a fresh producer epoch and forget the ordering state of the previous one, so the first event
// of the new producer applies immediately instead of being silently dropped for a long stretch behind
// the old producer's higher revisions.
function issueRuntimeEpoch(sessionId) {
    const epoch = newRuntimeEpoch();
    runtimeEpochs.set(sessionId, epoch);
    const prefix = sessionId + ':';
    for (const key of [...lastRuntimeRevision.keys()]) if (key.startsWith(prefix)) lastRuntimeRevision.delete(key);
    return epoch;
}

// Host-side runtimeRevision rejection: true only when the event belongs to the current producer epoch
// and its revision is strictly newer than anything accepted in that epoch.
function acceptRuntimeRevision(sessionId, epoch, runtimeRevision) {
    if (typeof runtimeRevision !== 'number' || !Number.isFinite(runtimeRevision)) return false;
    if (!epoch || runtimeEpochs.get(sessionId) !== epoch) return false;
    const key = sessionId + ':' + epoch;
    const previous = lastRuntimeRevision.get(key);
    if (previous !== undefined && runtimeRevision <= previous) return false;
    lastRuntimeRevision.set(key, runtimeRevision);
    return true;
}

function progressBrokerInstanceId() {
    try { return getProgressBroker().info().instanceId; } catch { return null; }
}

// Subscribe the transport once per broker instance. An ordinary broker change becomes a bounded
// `ccx:progressDelta`; a new broker instance resets every page baseline and is answered with a full
// `ccx:progressSnapshot`, so a gap never turns into a silent stall.
function ensureProgressBrokerSubscription() {
    if (!progressAvailable()) return;
    const instance = progressBrokerInstanceId();
    if (!instance || (progress.brokerSubscription && progress.brokerSubscribedId === instance)) return;
    try { if (progress.brokerSubscription) progress.brokerSubscription(); } catch {}
    progress.brokerSubscription = null;
    progress.brokerSubscribedId = instance;
    try {
        progress.brokerSubscription = getProgressBroker().onChange((event) => broadcastProgressChange(instance, event));
    } catch (e) {
        dlog('progress broker subscribe failed', { error: e && e.message });
    }
}

function webviewForSession(sessionId) {
    for (const webview of S.webviews) if (webview.__ccxSessionId === sessionId) return webview;
    return null;
}

function broadcastProgressChange(instance, event) {
    if (!progressAvailable() || !progress.broker || progress.broker.info().instanceId !== instance) return;
    if (!event || typeof event.sessionId !== 'string') return;
    const revision = (transportRevisions.get(event.sessionId) || 0) + 1;
    transportRevisions.set(event.sessionId, revision);
    const runtime = sessionProjections.get(event.sessionId);
    const broker = getProgressBroker().snapshot(event.sessionId);
    const root = runtime && runtime.root
        ? { ...runtime.root, semantic: broker.root && broker.root.semantic || null } : null;
    for (const webview of S.webviews) {
        if (webview.__ccxSessionId !== event.sessionId) continue;
        const panel = panelFor(webview);
        if (panel) decorate(panel);
        post(webview, {
            type: 'ccx:progressDelta', sessionId: event.sessionId, brokerInstanceId: instance,
            revision, payload: { ...event.payload, changedRoot: root },
        });
    }
}

// Full state for attach, recovery and broker-instance reset.
function postProgressSnapshot(webview, sessionId) {
    if (!progressAvailable()) return;
    const target = sessionId || (webview && webview.__ccxSessionId) || null;
    if (!webview || !target) return;
    const epoch = runtimeEpochs.get(target) || issueRuntimeEpoch(target);
    const panel = panelFor(webview);
    if (panel) decorate(panel);
    let brokerSnapshot = null;
    try { brokerSnapshot = getProgressBroker().snapshot(target); } catch {}
    post(webview, {
        type: 'ccx:progressSnapshot',
        sessionId: target,
        runtimeEpoch: epoch,
        brokerInstanceId: progressBrokerInstanceId(),
        revision: transportRevisions.get(target) || 0,
        root: sessionProjections.get(target)?.root
            ? { ...sessionProjections.get(target).root, semantic: brokerSnapshot?.root?.semantic || null } : null,
        broker: brokerSnapshot,
    });
}

// A page event carrying a runtime projection. Rejected wholesale when stale; otherwise stored and
// forwarded to the broker, whose own change feeds the delta broadcast.
function applyRuntimeProgress(webview, m) {
    if (!progressAvailable()) return;
    const target = webview.__ccxSessionId || (typeof m.sessionId === 'string' ? m.sessionId : null);
    if (!target) return;
    if (typeof m.sessionId === 'string' && m.sessionId && m.sessionId !== target) return;
    if (!acceptRuntimeRevision(target, m.runtimeEpoch, m.runtimeRevision)) return;
    const projection = m.projection && typeof m.projection === 'object' ? m.projection : { root: m.root || null };
    sessionProjections.set(target, { ...projection, active: true });
    clearTimeout(inactiveSessionTimers.get(target));
    inactiveSessionTimers.delete(target);
    try {
        const broker = getProgressBroker();
        ensureProgressBrokerSubscription();
        const root = m.root || (m.projection && m.projection.root) || null;
        const terminal = root && ['done', 'failed', 'stopped'].includes(root.state);
        const brokerRoot = broker.snapshot(target).root;
        if (root && root.rootId && !terminal && (!brokerRoot || brokerRoot.rootId !== root.rootId)) {
            broker.observeRoot({
                sessionId: target,
                rootId: root.rootId,
                state: root.state,
                startedAt: root.startedAt,
                generation: root.rootId,
            });
        } else if (brokerRoot && (!root || terminal)) {
            broker.finishRoot({ sessionId: target, rootId: brokerRoot.rootId });
        } else {
            broadcastProgressChange(broker.info().instanceId, { sessionId: target, payload: {} });
        }
    } catch (e) {
        dlog('progress runtime apply failed', { sessionId: target, error: e && e.message });
    }
}

// A page that lost a delta, or started with none, asks for the full projection.
function answerProgressSnapshotRequest(webview, m) {
    if (!progressAvailable()) return;
    if (m.sessionId && m.sessionId !== webview.__ccxSessionId) return;
    ensureProgressBrokerSubscription();
    postProgressSnapshot(webview, (typeof m.sessionId === 'string' && m.sessionId) || webview.__ccxSessionId);
}

// A page keeps its producer epochs across tab switches; a new page gets fresh epochs.
function beginRuntimeTransport(webview, sessionId) {
    if (!progressAvailable() || !sessionId) return;
    const oldSession = webview.__ccxProgressSession;
    if (oldSession && oldSession !== sessionId) {
        clearTimeout(inactiveSessionTimers.get(oldSession));
        inactiveSessionTimers.set(oldSession, setTimeout(() => {
            inactiveSessionTimers.delete(oldSession);
            const projection = sessionProjections.get(oldSession);
            if (projection) sessionProjections.set(oldSession, { ...projection, active: false });
        }, 5000));
    }
    webview.__ccxProgressSession = sessionId;
    const epochs = (webview.__ccxProgressEpochs ||= new Map());
    if (!epochs.has(sessionId) || epochs.get(sessionId) !== runtimeEpochs.get(sessionId)) {
        epochs.set(sessionId, issueRuntimeEpoch(sessionId));
    }
    ensureProgressBrokerSubscription();
    postProgressSnapshot(webview, sessionId);
}

// A security rollback replaces the broker instance; every page gets a new epoch and a full snapshot.
function resetProgressTransport() {
    if (!progressAvailable()) return;
    try { if (progress.brokerSubscription) progress.brokerSubscription(); } catch {}
    progress.brokerSubscription = null;
    progress.brokerSubscribedId = null;
    transportRevisions.clear();
    ensureProgressBrokerSubscription();
    for (const sessionId of [...runtimeEpochs.keys()]) {
        issueRuntimeEpoch(sessionId);
        const webview = webviewForSession(sessionId);
        if (webview) postProgressSnapshot(webview, sessionId);
    }
}

const LOG_FILE = path.join(DIR, 'debug.log');

function dlog(...parts) {
    try {
        const line = `${new Date().toISOString()} ${parts
            .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
            .join(' ')}\n`;
        fs.appendFileSync(LOG_FILE, line, 'utf8');
    } catch {}
}

// The ChatGPT sign-in, which the command in the palette runs too — this file is the door from the
// command menu. Resolved against the runtime directory rather than beside this file, and lazily: in
// production host.js is a copy inside DIR with the module next to it, while the tests load it from a
// copy somewhere else, where there is no module and the row simply reads "not signed in".
let signinModule;
function signin() {
    if (signinModule === undefined)
        try {
            signinModule = require(path.join(DIR, 'chatgpt-signin.js'));
        } catch (e) {
            dlog('chatgpt sign-in unavailable', e && e.message);
            signinModule = null;
        }
    return signinModule;
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

// The built-in Claude Code checker is rendered only by its terminal UI; the VS Code composer does not
// receive its results. This bridge runs the same local Hunspell dictionary from the extension host and
// returns only the misspelled tokens, never the complete draft or anything over the network.
const SPELLCHECK_MAX_WORDS = 200;
const SPELLCHECK_MAX_WORD_LENGTH = 80;
const SPELLCHECK_TIMEOUT_MS = 1500;

function spellcheckConfig() {
    const config = readJson(SETTINGS_FILE)?.spellcheck;
    if (!config || config.enabled !== true) return null;
    if (config.checker && config.checker !== 'hunspell' && config.checker !== 'auto') return null;
    return { language: typeof config.language === 'string' && config.language ? config.language : null };
}

function hunspellPath() {
    // winget puts its user-facing command links here. Fall back to PATH for other installers and OSes.
    const link =
        process.platform === 'win32' && process.env.LOCALAPPDATA
            ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'hunspell.exe')
            : null;
    return link && fs.existsSync(link) ? link : 'hunspell';
}

function checkedWords(words) {
    const config = spellcheckConfig();
    if (!config || !Array.isArray(words)) return Promise.resolve(null);
    const accepted = [];
    for (const word of words) {
        if (
            typeof word === 'string' &&
            word.length > 1 &&
            word.length <= SPELLCHECK_MAX_WORD_LENGTH &&
            /^[А-Яа-яЁё]+$/.test(word) &&
            !accepted.includes(word)
        ) {
            accepted.push(word);
            if (accepted.length === SPELLCHECK_MAX_WORDS) break;
        }
    }
    if (!accepted.length) return Promise.resolve({ unknown: new Set(), suggestions: {} });

    const args = [];
    if (config.language) args.push('-d', config.language);
    // -a emits one machine-readable line per word, including suggestions for misspellings.
    args.push('-a');
    return new Promise((resolve) => {
        let done = false;
        let stdout = '';
        let child;
        let timer = null;
        const finish = (result) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            resolve(result);
        };
        try {
            child = spawn(hunspellPath(), args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        } catch {
            finish(null);
            return;
        }
        timer = setTimeout(() => {
            child.kill();
            finish(null);
        }, SPELLCHECK_TIMEOUT_MS);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
            if (stdout.length > 64 * 1024) {
                child.kill();
                finish(null);
            }
        });
        child.once('error', () => finish(null));
        child.once('close', (code) => {
            if (code !== 0) return finish(null);
            const unknown = new Set();
            const suggestions = {};
            for (const line of stdout.split(/\r?\n/)) {
                const match = /^&\s+(\S+)\s+\d+\s+\d+:\s*(.*)$/.exec(line);
                if (!match) continue;
                const word = match[1].toLowerCase();
                unknown.add(word);
                const list = match[2]
                    .split(',')
                    .map((item) => item.trim())
                    .filter((item) => /^[А-Яа-яЁё]+$/.test(item))
                    .slice(0, 5);
                if (list.length) suggestions[word] = list;
            }
            finish({ unknown, suggestions });
        });
        child.stdin.end(accepted.join('\n') + '\n', 'utf8');
    });
}

function writeJson(file, data) {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    } catch (e) {
        console.error('ccx: writeJson failed', e);
    }
}

// Claude (the direct Anthropic subscription) is built in: it needs no profile file and its
// environment is whatever the CLI itself would inherit from settings.json. A leftover claude.json
// on disk is ignored rather than treated as a user profile.
const BUILTIN_PROFILE = 'claude';
function listProfiles() {
    let files = [];
    try {
        files = fs
            .readdirSync(PROFILES_DIR)
            .filter((f) => f.endsWith('.json'))
            .map((f) => f.replace(/\.json$/, ''))
            .filter((name) => name !== BUILTIN_PROFILE);
    } catch {}
    return [BUILTIN_PROFILE, ...files];
}

function profileEnv(name) {
    if (name === BUILTIN_PROFILE) return {};
    const p = readJson(path.join(PROFILES_DIR, name + '.json'));
    return p && typeof p.env === 'object' && p.env ? p.env : {};
}

function currentEnv() {
    const cfg = readJson(SETTINGS_FILE);
    return cfg && typeof cfg.env === 'object' && cfg.env ? cfg.env : {};
}

function modelOf(env) {
    return env.ANTHROPIC_DEFAULT_OPUS_MODEL || env.ANTHROPIC_MODEL || '';
}

function profileMatchesEnv(name, env) {
    const pEnv = profileEnv(name);
    if (!env.ANTHROPIC_BASE_URL) return Object.keys(pEnv).length === 0;
    return pEnv.ANTHROPIC_BASE_URL === env.ANTHROPIC_BASE_URL;
}

function loadBindings() {
    const raw = readJson(BINDINGS_FILE);
    return raw && typeof raw === 'object' ? raw : {};
}

function saveBindings(bindings) {
    writeJson(BINDINGS_FILE, bindings);
}

// Bindings are stored per environment: one conversation keeps a separate provider choice for the
// host and for every sandbox. Older files hold a bare profile string, which is the host binding.
function bindingRawFor(sessionId, env) {
    if (!sessionId) return { has:false, value:undefined };
    const raw = loadBindings()[sessionId];
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return Object.hasOwn(raw, env) ? { has:true, value:raw[env] } : { has:false, value:undefined };
    }
    if (raw !== undefined && env === HOST_ENV) return { has:true, value:raw };
    return { has:false, value:undefined };
}
function getBinding(sessionId, env = HOST_ENV) {
    if (!sessionId) return null;
    const raw = bindingRawFor(sessionId, env);
    if (raw.has) return raw.value === null || isPi(raw.value) || profileNamesForEnv(env).includes(raw.value) ? raw.value : null;
    if (env === HOST_ENV) {
        const old = legacyPi(sessionId);
        return old ? 'pi:' + old.provider : null;
    }
    return null;
}

function setBinding(sessionId, name, env = HOST_ENV) {
    if (!sessionId) return;
    const bindings = loadBindings();
    const raw = bindings[sessionId];
    let map;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) map = { ...raw };
    else if (raw !== undefined) map = { [HOST_ENV]: raw };
    else map = {};
    const legacy = env === HOST_ENV && legacyPi(sessionId);
    if (name === null && !legacy && !defaultPiSelection(env)) delete map[env];
    else if (name === null || isPi(name) || profileNamesForEnv(env).includes(name)) map[env] = name;
    const keys = Object.keys(map);
    // Keep the historical flat shape whenever only the host is present, so older files and
    // readers stay identical; the per-environment map appears only once a sandbox is involved.
    if (!keys.length) delete bindings[sessionId];
    else if (keys.length === 1 && keys[0] === HOST_ENV) bindings[sessionId] = map[HOST_ENV];
    else bindings[sessionId] = map;
    saveBindings(bindings);
}

function isPi(profile) {
    return typeof profile === 'string' && profile.startsWith('pi:') && validModelId(profile.slice(3));
}
// A saved profile always wins over the read-only legacy Pi file.
function legacyPi(id) {
    const old = id && readJson(PI_BINDINGS_FILE)?.[id];
    return validModelId(old?.provider) && validModelId(old?.model) ? old : null;
}
function historyBindings(env = HOST_ENV) {
    const bindings = loadBindings();
    const out = {};
    for (const [id, raw] of Object.entries(bindings)) {
        let has = false, value;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            has = Object.hasOwn(raw, env);
            value = raw[env];
        } else if (env === HOST_ENV) { has = true; value = raw; }
        if (has && (value === null || isPi(value) || profileNamesForEnv(env).includes(value))) out[id] = value;
    }
    if (env === HOST_ENV) {
        for (const [id, old] of Object.entries(readJson(PI_BINDINGS_FILE) || {})) {
            if (!Object.hasOwn(out, id) && validModelId(old?.provider) && validModelId(old?.model)) out[id] = 'pi:' + old.provider;
        }
    }
    return out;
}
function readDefaultCliEntries() {
    const raw = readJson(DEFAULT_CLI_FILE);
    if (raw && raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) return { entries:{ ...raw.env }, legacy:false };
    if (raw && typeof raw === 'object') return { entries:{ [HOST_ENV]:raw }, legacy:true };
    return { entries:{}, legacy:false };
}
function loadDefaultCli(env = HOST_ENV) {
    const entry = readDefaultCliEntries().entries[env];
    if (!entry) return env === HOST_ENV ? { cli:'claude' } : null;
    if (entry.cli === 'pi' && typeof entry.provider === 'string' && entry.provider && validModelId(entry.model)) {
        return { cli:'pi', provider:entry.provider,
            model:modelPreferences.get('pi:' + entry.provider, env).defaultModel || entry.model };
    }
    if (typeof entry.provider === 'string' && entry.provider && validModelId(entry.model)) {
        return { cli:'claude', provider:entry.provider, model:entry.model };
    }
    return entry.cli === 'pi' ? (env === HOST_ENV ? { cli:'claude' } : null) : { cli:'claude' };
}
function saveDefaultCli(change, env = HOST_ENV) {
    const { entries } = readDefaultCliEntries();
    const next = { ...(loadDefaultCli(env) || { cli:'claude' }), ...change };
    if (next.cli === 'pi' && (!next.provider || !validModelId(next.model))) throw new Error('Choose a Pi provider and model first.');
    entries[env] = next;
    const keys = Object.keys(entries);
    const payload = keys.length === 1 && keys[0] === HOST_ENV ? entries[HOST_ENV] : { version:2, env:entries };
    const tmp = DEFAULT_CLI_FILE + '.' + crypto.randomUUID() + '.tmp';
    try {
        fs.mkdirSync(DIR, {recursive:true});
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', {mode:0o600});
        fs.renameSync(tmp, DEFAULT_CLI_FILE);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
function bindTab(webview, id) {
    if (!id || !S.profileByWebview.has(webview)) return;
    const env = envNameFor(id, webview);
    const profile = S.profileByWebview.get(webview);
    const model = webview.__ccxSessionModel;
    if (model && modelPreferences.getSession(id, profile, env) !== model) {
        modelPreferences.setSession(id, profile, model, env);
    }
    if (getBinding(id, env) !== profile && (profile || bindingRawFor(id, env).has || defaultPiSelection(env))) {
        setBinding(id, profile, env);
    }
}
function defaultPiSelection(env = HOST_ENV) {
    const value = loadDefaultCli(env);
    return value && value.cli === 'pi' ? value : null;
}
function routeFor(id, tab) {
    const env = envNameFor(id, tab);
    const bound = tab && S.profileByWebview.has(tab);
    const fallback = loadDefaultCli(env) || { cli:'claude' };
    const saved = !bound && id ? getBinding(id, env) : undefined;
    const raw = bindingRawFor(id, env);
    const profile = bound ? S.profileByWebview.get(tab) : saved === null && id && raw.has && raw.value === null
        ? null : saved || (fallback.cli === 'pi' ? 'pi:' + fallback.provider : loadDefaultProfile(env));
    if (!isPi(profile)) return {profile};
    const provider = profile.slice(3);
    const old = legacyPi(id);
    const model = (bound && tab.__ccxSessionModel) || (id && modelPreferences.getSession(id, profile, env))
        || (old?.provider === provider && env === HOST_ENV && !bindingRawFor(id, env).has && old.model)
        || modelPreferences.get(profile, env).defaultModel || (fallback.provider === provider && fallback.model);
    return {profile,model};
}
let piCatalogCache = null;
function piAvailable() {
    try { return !!require('./pi-cli.cjs').resolvePiCli(); } catch { return false; }
}
function piCatalog() {
    if (!piAvailable()) { piCatalogCache=null; return []; }
    if (piCatalogCache) return piCatalogCache;
    try { piCatalogCache = require('./pi-cli.cjs').listPiModels(); } catch { piCatalogCache = []; }
    return piCatalogCache;
}

// --- Docker Sandboxes (sbx) -----------------------------------------------------------------------
//
// One preference for the window, one selection per tab: the checkbox in the Sandbox dialog only
// exposes the environment list, and picking an environment routes that tab into the sandbox. The
// per-session record on disk survives a window reload the same way a provider binding does, so a
// resumed conversation returns to the environment it ran in.
let sbxExecutable, sbxProbed;
const sbxBackend = () => {
    try {
        const mod = require('./sbx.cjs');
        return {
            // Resolved once per module load: the lookup walks PATH and the install roots, and
            // stateFor asks on every state push.
            resolveSbx: () => {
                if (!sbxProbed) { sbxExecutable = mod.resolveSbx(); sbxProbed = true; }
                return sbxExecutable;
            },
            listEnvironments: mod.listEnvironments,
            probeEnvironment: mod.probeEnvironment,
        };
    } catch { return null; }
};
// The folder the mounts are verified against: a single workspace root, the same folder the Pi
// hooks trust. Multi-root or folderless windows have no verified session folder to offer.
function sbxRoot() {
    const folders = vscode.workspace.workspaceFolders || [];
    return folders.length === 1 ? folders[0].uri.fsPath : undefined;
}
function loadSbxBindings() {
    const raw = readJson(SBX_BINDINGS_FILE);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}
function sbxBindingFor(sessionId) {
    if (!sessionId) return null;
    const v = loadSbxBindings()[sessionId];
    return v && typeof v === 'object' && typeof v.name === 'string' && typeof v.path === 'string'
        && typeof v.claudeAvailable === 'boolean' && typeof v.piAvailable === 'boolean' ? v : null;
}
function saveSbxBinding(sessionId, selection) {
    if (!sessionId) return;
    const bindings = loadSbxBindings();
    if (selection) bindings[sessionId] = { name:selection.name, path:selection.path, cli:selection.cli,
        claudeAvailable:selection.claudeAvailable, piAvailable:selection.piAvailable };
    else if (Object.hasOwn(bindings, sessionId)) delete bindings[sessionId];
    else return;
    writeJson(SBX_BINDINGS_FILE, bindings);
}
function makeSbxController() {
    try {
        // The selections map lives in the cross-module state: hooks may hold a second copy of
        // this module, and a selection made through one copy has to be visible to the other.
        const runtime = (S.sbxRuntime ||= { selections: new WeakMap(), epochs: new WeakMap(), revision: 0 });
        return require('./sbx-controller.cjs').createSandboxController({
            runtime,
            backend: sbxBackend,
            settings: {
                get: () => readJson(SBX_SETTINGS_FILE)?.enabled === true,
                set: (value) => writeJson(SBX_SETTINGS_FILE, { enabled: value }),
            },
            cwd: () => sbxRoot(),
            trusted: () => vscode.workspace.isTrusted === true,
            preflight: async () => {},
            changed: () => broadcast(),
            warn: (message) => vscode.window.showWarningMessage(message),
        });
    } catch {
        // A runtime copy without the sandbox modules keeps the host alive: the menu reports sbx
        // as unavailable and every action names its refusal instead of failing silently.
        return {
            state: () => ({ available:false, enabled:false, selected:null }),
            selection: () => null, clear: () => {},
            select: async () => { throw Error('Sandbox support is unavailable in this runtime copy.'); },
            enable: async () => { throw Error('sbx not found.'); },
            list: async () => [],
        };
    }
}
const sbxController = makeSbxController();
// The live tab pick wins while it exists; otherwise the session's saved record decides — the same
// precedence a provider route uses.
function sbxSelectionFor(sessionId, webview) {
    const live = sbxController.selection(webview);
    if (live) return live;
    return sessionId ? sbxBindingFor(sessionId) : null;
}
function sbxStateFor(webview, selection) {
    const state = sbxController.state(webview);
    return { ...state, selected: state.available && selection ? selection.name : null };
}
// The environment a tab or session runs in: the live pick wins, then the saved sandbox
// selection, otherwise the host. Defaults, pins and bindings are all keyed by this name.
function envNameFor(sessionId, webview) {
    const live = webview ? sbxController.selection(webview) : null;
    if (live) return live.name;
    if (sessionId) {
        const saved = sbxBindingFor(sessionId);
        if (saved) return saved.name;
    }
    if (webview?.__ccxSessionId) {
        const saved = sbxBindingFor(webview.__ccxSessionId);
        if (saved) return saved.name;
    }
    return HOST_ENV;
}
// The Providers section also lives in the sessions sidebar, a separate webview without a panel
// or a session of its own. What it draws must follow the chat tab the user is actually looking at,
// not the host: its environment, provider list and defaults come from that tab's view.
function isPanelWebview(webview) {
    for (const view of S.panels.values()) if (view === webview) return true;
    return false;
}
function envViewFor(webview) {
    if (!webview || isPanelWebview(webview)) return webview;
    const active = S.lastActivePanel && isPanelWebview(S.lastActivePanel)
        ? S.lastActivePanel : [...S.panels.values()].at(-1);
    return active || webview;
}
function envNameForWebview(webview) {
    const view = envViewFor(webview);
    return envNameFor(view?.__ccxSessionId || null, view);
}
function sbxSelectionForWebview(webview) {
    const view = envViewFor(webview);
    return sbxSelectionFor(view?.__ccxSessionId || null, view);
}
// Whether the active chat is bound to a Docker Sandbox. Inside the sandbox every action is
// already contained by the guest filesystem and network boundary, so the editor may offer its
// bypass-permissions mode there even when the host setting leaves it off.
function sandboxBypassAllowed() {
    const candidates = [S.lastActiveWebview, S.lastActivePanel];
    for (const view of candidates) {
        if (!view) continue;
        const target = envViewFor(view) || view;
        if (sbxController.selection(view) || sbxController.selection(target)) return true;
        const sid = view.__ccxSessionId || target?.__ccxSessionId;
        if (sid && sbxBindingFor(sid)) return true;
    }
    return false;
}
globalThis.__ccxSandboxBypassAllowed = sandboxBypassAllowed;
// Which CLIs an environment really has: probed inside a sandbox, installed on the host.
function envClis(env, selection) {
    if (selection && selection.name === env) {
        return { claude: selection.claudeAvailable === true, pi: selection.piAvailable === true };
    }
    if (env === HOST_ENV) return { claude: true, pi: piAvailable() };
    return { claude: false, pi: false };
}
// Provider profiles inside a sandbox live in that sandbox's own ~/.claude/profiles and are read
// through sbx exec into a per-environment cache. The host reads its own directory directly.
async function refreshSbxProfiles(selection) {
    if (!selection || !selection.name || selection.name === HOST_ENV) return null;
    const mod = require('./sbx.cjs');
    const loading = (S.sbxProfilesLoading ||= new Map());
    if (loading.has(selection.name)) return loading.get(selection.name);
    const task = (async () => {
        try {
            const result = await mod.readProfiles(selection.name, selection.hostCwd || sbxRoot(), selection.path);
            const store = { envs: result.envs || {}, raws: result.raws || {}, home: result.home || '', at: Date.now() };
            (S.sbxProfiles ||= new Map()).set(selection.name, store);
            return store;
        } catch (e) {
            dlog('sbx profiles read failed', { name: selection.name, error: e.message });
            const store = { envs:{}, raws:{}, error:e.message, at:Date.now() };
            (S.sbxProfiles ||= new Map()).set(selection.name, store);
            return store;
        } finally {
            loading.delete(selection.name);
        }
    })();
    loading.set(selection.name, task);
    return task;
}
function sbxProfileStore(name) {
    return S.sbxProfiles?.get(name) || null;
}
function profileNamesForEnv(env) {
    if (!env || env === HOST_ENV) return listProfiles();
    const store = sbxProfileStore(env);
    const names = store ? Object.keys(store.envs || {}) : [];
    return [BUILTIN_PROFILE, ...names.filter((n) => n !== BUILTIN_PROFILE)];
}
function profileEnvFor(env, name) {
    if (name === BUILTIN_PROFILE) return {};
    if (!env || env === HOST_ENV) return profileEnv(name);
    const envs = sbxProfileStore(env)?.envs || {};
    return Object.prototype.hasOwnProperty.call(envs, name) ? envs[name] : {};
}
// Pi providers inside a sandbox are whatever that sandbox's own Pi CLI lists. The catalog is
// cached per environment, never merged with the host's.
async function refreshSbxPiCatalog(selection) {
    if (!selection || !selection.name || selection.name === HOST_ENV) return [];
    if (selection.piAvailable !== true) {
        (S.sbxPiCatalogs ||= new Map()).set(selection.name, []);
        return [];
    }
    const loading = (S.sbxPiLoading ||= new Map());
    if (loading.has(selection.name)) return loading.get(selection.name);
    const task = (async () => {
        let rows = [];
        try {
            const mod = require('./sbx.cjs');
            const result = await mod.readPiModels(selection.name, selection.hostCwd || sbxRoot(), selection.path);
            if (result && result.available) {
                rows = require('./pi-cli.cjs').parseModels(result.stdout);
            }
        } catch (e) {
            dlog('sbx pi catalog read failed', { name: selection.name, error: e.message });
        }
        (S.sbxPiCatalogs ||= new Map()).set(selection.name, rows);
        return rows;
    })();
    loading.set(selection.name, task);
    try { return await task; } finally { loading.delete(selection.name); }
}
function piCatalogForEnv(env, selection) {
    if (!env || env === HOST_ENV) return piCatalog();
    if (!selection || selection.piAvailable !== true) return S.sbxPiCatalogs?.get(env) || [];
    return S.sbxPiCatalogs?.get(env) || [];
}
// Applies an environment's own defaults when it is selected: the saved default CLI wins, else
// the only available CLI is taken; otherwise the menu has to ask. The same rule continues with
// the provider and, for Pi, the model. `choose` names the missing step for the page to open.
function applyEnvironmentRoute(webview, selection) {
    const env = selection?.name || HOST_ENV;
    const clis = envClis(env, selection);
    const avail = ['claude', 'pi'].filter((c) => clis[c]);
    const sessionId = webview.__ccxSessionWeak ? null : webview.__ccxSessionId || null;
    const savedEntry = readDefaultCliEntries().entries[env];
    let cli = savedEntry?.cli && avail.includes(savedEntry.cli) ? savedEntry.cli : null;
    if (!cli && avail.length === 1) cli = avail[0];
    if (!cli) {
        S.profileByWebview.delete(webview);
        webview.__ccxSessionModel = null;
        return { choose:'cli' };
    }
    if (cli === 'pi') {
        const catalog = piCatalogForEnv(env, selection);
        let provider = savedEntry?.provider && typeof savedEntry.provider === 'string' ? savedEntry.provider : null;
        if (provider && catalog.length && !catalog.some((r) => r.provider === provider)) provider = null;
        if (!provider && catalog.length === 1) provider = catalog[0].provider;
        if (!provider) {
            S.profileByWebview.delete(webview);
            webview.__ccxSessionModel = null;
            return { choose:'provider' };
        }
        const entry = catalog.find((r) => r.provider === provider);
        const inCatalog = (id) => validModelId(id) && (!entry || entry.models.includes(id));
        let model = modelPreferences.get('pi:' + provider, env).defaultModel;
        if (!inCatalog(model)) model = savedEntry?.provider === provider && inCatalog(savedEntry.model) ? savedEntry.model : null;
        S.profileByWebview.set(webview, 'pi:' + provider);
        webview.__ccxSessionModel = model;
        if (sessionId) bindTab(webview, sessionId);
        return model ? {} : { choose:'model', provider };
    }
    const names = profileNamesForEnv(env);
    let profile = loadDefaultProfile(env);
    if (!profile && names.length === 1) profile = names[0];
    if (!profile && names.length > 1) {
        S.profileByWebview.delete(webview);
        webview.__ccxSessionModel = null;
        return { choose:'provider', cli:'claude' };
    }
    if (!profile) profile = null; // no named profiles: the guest/CLI's own settings are the provider
    const preferred = profile ? modelPreferences.get(profile, env).defaultModel : null;
    S.profileByWebview.set(webview, profile);
    webview.__ccxSessionModel = validModelId(preferred) ? preferred : null;
    if (sessionId) bindTab(webview, sessionId);
    return {};
}

function loadPiHealth() {
    const raw = readJson(PI_HEALTH_FILE);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}
function savePiHealth(health) { writeJson(PI_HEALTH_FILE, health); }

// `pi auth check --provider X --json` answers whether that provider is usable: credentials,
// reachability and model access in one word. It is a real request to the provider, so it runs
// only on demand (the Providers tab or overlay) and at most once per provider per TTL.
function runPiAuthCheck(provider) {
    return new Promise((resolve) => {
        try {
            const {spawn} = require('child_process');
            const cmd=require('./pi-cli.cjs').piCommand(['auth','check','--provider',provider,'--json']);
            const child = spawn(cmd.file,cmd.args, {
                windowsHide: true,
                env:cmd.env,
            });
            let out = '', err = '';
            const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ok: false, note: 'auth check timed out'}); }, 20000);
            child.stdout.on('data', (c) => { out += c.toString('utf8'); });
            child.stderr.on('data', (c) => { err += c.toString('utf8'); });
            child.on('error', (e) => { clearTimeout(timer); resolve({ok: false, note: String(e && e.message || e).slice(0, 200)}); });
            child.on('exit', (code) => {
                clearTimeout(timer);
                const text = out.trim().split(String.fromCharCode(10)).filter(Boolean).pop();
                if (code === 0 && text) {
                    try {
                        const parsed = JSON.parse(text);
                        if (parsed && typeof parsed.status === 'string') {
                            resolve({ok: parsed.status === 'ready', note: parsed.error || (parsed.authType ? 'auth: ' + parsed.authType : '')});
                            return;
                        }
                    } catch {}
                }
                resolve({ok: false, note: ((err || out || 'auth check failed') + '').trim().slice(0, 200)});
            });
        } catch (e) {
            resolve({ok: false, note: String(e && e.message || e).slice(0, 200)});
        }
    });
}

const PI_HEALTH_TTL_MS = 5 * 60 * 1000;
let piHealthBusy = false;
async function refreshPiHealth(force = false) {
    if (piHealthBusy) return;
    const health = loadPiHealth();
    const catalog = piCatalog();
    const now = Date.now();
    const pending = (force ? catalog : catalog.filter((entry) => !health[entry.provider] || now - health[entry.provider].at > PI_HEALTH_TTL_MS))
        .map((entry) => entry.provider);
    if (!pending.length) return;
    piHealthBusy = true;
    (async () => {
        try {
            for (const provider of pending) {
                const outcome = await runPiAuthCheck(provider);
                const fresh = loadPiHealth();
                fresh[provider] = {ok: outcome.ok === true, at: Date.now(), note: outcome.note || ''};
                savePiHealth(fresh);
                broadcast();
            }
        } finally {
            setTimeout(() => { piHealthBusy = false; }, 500);
        }
    })();
}

// --- Retracted messages -----------------------------------------------------------------------
//
// The retract gesture hides a message visually without touching the .jsonl — the agent keeps the
// context, only the view drops the turn. The hidden uuids live here, keyed by session, so a resume
// re-hides them and content search skips them. The set only ever grows: there is no un-retract.
function loadHidden() {
    const raw = readJson(HIDDEN_FILE);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function hiddenMessagesFor(sessionId) {
    if (!sessionId) return [];
    const arr = loadHidden()[sessionId];
    return Array.isArray(arr) ? arr : [];
}

function addHidden(sessionId, uuids) {
    if (!sessionId || !Array.isArray(uuids) || !uuids.length) return;
    const map = loadHidden();
    const set = new Set(map[sessionId] || []);
    for (const u of uuids) if (typeof u === 'string') set.add(u);
    map[sessionId] = [...set];
    writeJson(HIDDEN_FILE, map);
    // The search cache holds the session's text as it was before the retract; drop it so the next
    // read rebuilds without the hidden lines.
    S.transcriptTextCache && S.transcriptTextCache.delete(sessionId);
}

// --- Pinned sessions --------------------------------------------------------------------------
//
// Session ids the history list floats above the rest. A flat array rather than a map: the list is
// short, it is read on every state push, and nothing about it is per-session except membership.
// The order stored here is the order they were pinned in and is not the order they render in — the
// list keeps its own recency order inside the pinned block, so pinning never reshuffles it.
function loadPinned() {
    const raw = readJson(PINNED_FILE);
    return Array.isArray(raw) ? raw.filter((id) => typeof id === 'string' && id) : [];
}

function setPinned(sessionId, pinned) {
    if (!sessionId || typeof sessionId !== 'string') return;
    const list = loadPinned().filter((id) => id !== sessionId);
    if (pinned) list.push(sessionId);
    writeJson(PINNED_FILE, list);
}

// Nothing else ever revisits the list, and a deleted session's id can never come back — without
// this it would hold its slot for as long as the file lives.
function forgetPinned(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return false;
    const list = loadPinned();
    if (!list.includes(sessionId)) return false;
    writeJson(PINNED_FILE, list.filter((id) => id !== sessionId));
    return true;
}

// forgetPinned runs only on a delete made through the picker. A transcript removed any other way —
// a Claude Code retention pass, a hand delete — leaves the pin holding a card with nothing behind
// it, and opening that card fails with "Couldn't open this session". The served list drops pins
// whose transcript no longer exists anywhere on disk and takes them out of the file in the same
// pass; a live pin costs one transcript lookup per state push, and the healing write happens once.
function livePinned() {
    const list = loadPinned();
    const alive = list.filter((id) => transcriptExists(id));
    if (alive.length !== list.length) writeJson(PINNED_FILE, alive);
    return alive;
}

function profileFromSettings() {
    const env = currentEnv();
    for (const name of listProfiles()) if (profileMatchesEnv(name, env)) return name;
    return null;
}

// The default provider is the profile a new tab runs on when nothing else — a per-tab pick or a
// session binding — has said otherwise. It lives in Vannevar's own directory rather than settings.json,
// which this extension never writes. A name that no longer matches a profile is dropped, so deleting a
// profile file also clears the default that pointed at it.
function readDefaultProfileEntries() {
    const raw = readJson(DEFAULT_PROFILE_FILE);
    if (raw && raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) return { ...raw.env };
    if (raw && typeof raw.name === 'string' && raw.name) return { [HOST_ENV]:raw.name };
    return {};
}
function loadDefaultProfile(env = HOST_ENV) {
    const name = readDefaultProfileEntries()[env];
    return typeof name === 'string' && name && profileNamesForEnv(env).includes(name) ? name : null;
}

function saveDefaultProfile(name, env = HOST_ENV) {
    const entries = readDefaultProfileEntries();
    if (name && profileNamesForEnv(env).includes(name)) entries[env] = name;
    else delete entries[env];
    const keys = Object.keys(entries);
    writeJson(DEFAULT_PROFILE_FILE,
        keys.length === 1 && keys[0] === HOST_ENV ? { name:entries[HOST_ENV] } : { version:2, env:entries });
}

function effectiveProfile(sessionId, webview) {
    if (webview && S.profileByWebview.has(webview)) return S.profileByWebview.get(webview);
    return routeFor(sessionId, webview).profile || profileFromSettings();
}

function managedKeys() {
    const keys = new Set();
    for (const n of listProfiles()) for (const k of Object.keys(profileEnv(n))) keys.add(k);
    return keys;
}

// Credentials and routing that must never cross a provider change. The union of profile keys is
// not enough: a key nobody declares is a key nobody deletes, so an ANTHROPIC_API_KEY sitting in the
// ambient environment would ride along to DeepSeek or GLM. The CLI resolves auth first-match-wins
// (ANTHROPIC_API_KEY before ANTHROPIC_AUTH_TOKEN) and rejects requests carrying both, so a leftover
// key does not just leak — it also breaks the profile's own auth.
const CREDENTIAL_KEYS = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
];

// True when the profile brings its own routing or credentials, and the ambient ones must therefore go.
// Keying this on ANTHROPIC_BASE_URL alone would miss two real shapes: a profile that only overrides
// ANTHROPIC_AUTH_TOKEN (same endpoint, different account) and one that flips CLAUDE_CODE_USE_BEDROCK
// or _USE_VERTEX. In both, a leftover ANTHROPIC_API_KEY still wins — the CLI reads it first.
//
// A profile with an empty env means "the Anthropic subscription": it declares none of these, so
// nothing is stripped and it keeps inheriting exactly what the user already had.
function crossesProvider(profile) {
    const env = profileEnv(profile);
    return CREDENTIAL_KEYS.some((k) => k in env);
}

// The editor's own process.env is not the whole environment: the corporate proxy usually lives in
// VSCodium's `claudeCode.environmentVariables`, which the CLI's spawn applies (Dm() in the bundle)
// and nothing else does. Everything this host starts whose connections leave the machine — the local
// provider adapter and the channel relay — is spawned here, so the setting is merged the same way
// the CLI merges it: a null value is an empty one, and anything that is not a name/value entry is
// skipped. Settings outrank any proxy-specific defaults in base. With no readable setting the base
// environment passes through by identity.
function editorEnv(base = process.env) {
    let env = base;
    try {
        const configured = vscode.workspace.getConfiguration('claudeCode').get('environmentVariables');
        if (Array.isArray(configured)) {
            env = Object.assign({}, base);
            for (const entry of configured) {
                if (entry && typeof entry.name === 'string') env[entry.name] = entry.value == null ? '' : String(entry.value);
            }
        }
    } catch (e) {
        dlog('editor env from settings failed', (e && e.message) || String(e));
    }
    return env;
}

const PROXY_SCRIPT = path.join(DIR, 'proxy', 'server.mjs');

const ADAPTER_URL = /^https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/;

function localProxyPort(profile) {
    const match = (profileEnv(profile).ANTHROPIC_BASE_URL || '').match(ADAPTER_URL);
    return match ? Number(match[1]) : null;
}

// The adapter's first path segment names the upstream it fronts (/codex, /gemini, …) — the same
// segment `endpointOf()` displays. Without one the URL points straight at a local server of the
// profile's own: there is no upstream for the adapter to route to, and the port belongs to that
// server, not to us.
function adapterUpstream(base) {
    if (!ADAPTER_URL.test(base)) return '';
    return base.replace(ADAPTER_URL, '').split(/[?#]/)[0].split('/').filter(Boolean)[0] || '';
}

function portIsOpen(port) {
    return new Promise((resolve) => {
        const socket = net.connect({ port, host: '127.0.0.1' });
        const done = (open) => {
            socket.destroy();
            resolve(open);
        };
        socket.setTimeout(400);
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
    });
}

async function ensureProxy(profile) {
    const port = localProxyPort(profile);
    if (!port || !fs.existsSync(PROXY_SCRIPT)) return;
    if (!adapterUpstream(profileEnv(profile).ANTHROPIC_BASE_URL || '')) return;
    if (S.proxyStarting) return;
    if (await portIsOpen(port)) return;

    S.proxyStarting = true;
    try {
        const extraEnv = readJson(path.join(DIR, 'proxy.json'))?.env || {};
        const localNoProxy = '127.0.0.1,localhost';
        const configuredNoProxy = String(process.env.NO_PROXY || '').split(',').map((v) => v.trim()).filter(Boolean);
        if (!configuredNoProxy.includes(localNoProxy)) configuredNoProxy.push(localNoProxy);
        const noProxy = configuredNoProxy.join(',');
        const child = spawn(process.execPath, ['--use-env-proxy', PROXY_SCRIPT, '--port', String(port)], {
            detached: true,
            stdio: 'ignore',
            env: { ...editorEnv({ ...process.env, ...extraEnv }), NO_PROXY: noProxy, no_proxy: noProxy, ELECTRON_RUN_AS_NODE: '1' },
        });
        child.unref();
        dlog('proxy spawned', { port, profile });
    } catch (e) {
        dlog('proxy spawn failed', e.message);
    } finally {
        setTimeout(() => (S.proxyStarting = false), 3000);
    }
}

// Keep the loopback endpoint and its credentials private to this extension host.
function piContext(directory) {
    const folders = vscode.workspace.workspaceFolders || [];
    const cwd = directory || (folders.length === 1 ? folders[0].uri.fsPath : undefined);
    return {home:HOME,cwd,trusted:vscode.workspace.isTrusted === true,file:path.join(DIR,'pi-hooks.json'),
        agent:process.env.PI_CODING_AGENT_DIR || path.join(HOME,'.pi','agent')};
}
function piMcp(directory) {
    return require('./pi-mcp.cjs').createPiMcp(piContext(directory));
}
async function piFilesRequest(view,m) {
    const channel = view.__ccxChannelId;
    const launch = launchRecords.get(channel);
    if (!launch?.effortKey || launch.effortKey !== m.route || launch.webview !== view || !isPi(launch.route?.profile))
        throw Error('Pi chat changed. Reopen the dialog.');
    if (!launch.piHooks?.trusted || !vscode.workspace.isTrusted || S.channelManagers.get(channel)?.isConfined?.())
        throw Error('Pi instructions require a trusted workspace.');
    if (m.kind!=='instructions' || !piAvailable()) throw Error('Pi instructions unavailable.');
    const rows = require('./pi-context.cjs').sources(launch.piHooks);
    if (m.action==='open') {
        const row = rows.find(item=>item.id===m.id);
        if (!row) throw Error('Instruction file changed. Reopen the dialog.');
        const uri = vscode.Uri.file(row.path);
        const doc = await vscode.workspace.openTextDocument(row.exists ? uri : uri.with({scheme:'untitled'}));
        if (view.__ccxChannelId!==channel || launchRecords.get(channel)!==launch) throw Error('Chat changed.');
        await vscode.window.showTextDocument(doc);
        return {};
    }
    return {files:rows.map(row=>({id:row.id,path:row.path,kind:'other',
        label:`${row.exists?'':'Create '}${row.name} · ${row.scope}`,description:row.path}))};
}
async function piHookRequest(view,m) {
    if (!piAvailable()) throw Error('Pi CLI not found.');
    const hooks = require('./pi-hooks.cjs');
    const channel = view.__ccxChannelId;
    const launch = launchRecords.get(channel);
    const context = piContext(launch?.piCwd);
    if (!context.trusted || S.channelManagers.get(channel)?.isConfined?.()) throw Error('Pi hooks require a trusted workspace.');
    const plugins=m.type==='ccx:piPlugins' ? require('./pi-plugins.cjs') : null;
    function checkChat() {
        if (!piAvailable() || !vscode.workspace.isTrusted || view.__ccxChannelId!==channel || launchRecords.get(channel)!==launch ||
            S.channelManagers.get(channel)?.isConfined?.() || (plugins && (!launch?.piHooks?.trusted || launch.webview!==view || (isPi(launch.route?.profile) ? !launch.effortKey || launch.effortKey!==m.route : !launch.identity || m.route!=='claude:'+channel))))
            throw Error('Chat changed or unavailable. Reopen the dialog.');
    }
    checkChat();
    if (plugins && m.action==='gallery') {
        const gallery=await plugins.gallery(m.query,m.page);
        checkChat();
        return {gallery,operation:S.piPackageBusy,packages:plugins.list(context),scopes:plugins.scopes(context).map(([name])=>name)};
    }
    if (plugins && m.action==='openGallery') {
        await vscode.env.openExternal(vscode.Uri.parse(plugins.galleryUrl(m.query,m.page).href));
        return {};
    }
    if (plugins && m.action==='details') {
        await vscode.env.openExternal(vscode.Uri.parse(plugins.packageUrl(m.name)));
        return {};
    }
    const rows = () => hooks.list(context);
    if (plugins && ['install','remove','update'].includes(m.action)) {
        if (S.piPackageBusy) return {operation:S.piPackageBusy};
        const scope=m.scope;
        const label={install:'Install',remove:'Remove',update:'Update'}[m.action];
        let source=m.source;
        if (!source && m.action==='install') {
            source=(await vscode.window.showInputBox({title:`Install Pi package · ${scope}`,prompt:'npm:package or npm:@scope/package@version',ignoreFocusOut:true}))?.trim();
            if (!source) return {};
            checkChat();
            if (S.piPackageBusy) return {operation:S.piPackageBusy};
        }
        plugins.args(context,m.action,scope,source);
        const operation={source,scope,action:m.action,id:crypto.randomUUID()};
        function announce(phase) {
            const event={...operation,phase};
            S.piPackageBusy=['confirm','running'].includes(phase)?event:null;
            for (const target of S.webviews) {
                if (target!==view && !launchRecords.get(target.__ccxChannelId)?.piHooks?.trusted) continue;
                post(target,{type:'ccx:packageProgress',operation:event});
            }
        }
        announce('confirm');
        try {
            const choice=await vscode.window.showWarningMessage(`${label} ${source}?`,{modal:true,detail:`Pi ${scope} settings: ${scope==='Project'?context.cwd:context.agent}\nThis changes standalone Pi too. Package scripts can run with your account permissions. Chat extensions require separate approval.`},label);
            if (choice!==label) { announce('cancelled'); return {}; }
            checkChat();
            announce('running');
            const run=()=>plugins.run(context,m.action,scope,source);
            if (vscode.window.withProgress && vscode.ProgressLocation?.Notification) {
                await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:`Pi · ${label} ${source} · ${scope}`},run);
            } else await run();
        } catch (error) { announce('failed'); throw error; }
        announce('done');
        checkChat();
    } else if (m.action !== 'list') {
        const row = rows().find(item => item.id === m.id);
        if (!row) throw Error('Extension changed. Refresh the list.');
        if (m.action === 'edit') {
            await vscode.window.showTextDocument(vscode.Uri.file(row.path));
        } else if (m.action === 'toggle') {
            if (m.enabled) {
                const choice = await vscode.window.showWarningMessage(`Enable Pi extension ${row.name}?`,
                    {modal:true,detail:`${row.path}\nThis runs the entire extension, including imports, with your account permissions. It can read chats, files and credentials. Only enable code you trust.`},'Enable');
                if (choice !== 'Enable') return {};
            }
            checkChat();
            hooks.toggle(context,row.id,m.enabled);
        } else throw Error('Unknown hook action');
    }
    const result={rows:rows().map(({path,...row})=>row)};
    if (plugins) {
        result.operation=S.piPackageBusy;
        result.packages=plugins.list(context);
        result.scopes=plugins.scopes(context).map(([name])=>name);
    }
    return result;
}
async function piMcpRequest(view,m) {
    if (!piAvailable()) throw Error('Pi CLI not found.');
    const channel = view.__ccxChannelId;
    const launch = launchRecords.get(channel);
    const manager = launch?.webview === view && isPi(launch.route?.profile) && S.channelManagers.get(channel);
    const record = manager?.channels?.get(channel);
    const config = piMcp(launch?.piCwd);
    const query = record?.query;
    const attached = launch?.piServers || [];
    const live = query && query.mcpServerStatus ? await query.mcpServerStatus() : [];
    if (channel !== view.__ccxChannelId || launchRecords.get(channel) !== launch) throw Error('Chat changed. Reopen MCP servers.');
    const rows = config.rows(live.filter(item=>attached.includes(item.name)));
    if (m.action === 'list') return {mcpServers:rows};
    const row = rows.find(item=>item.name===m.name);
    const id = 'pi_' + m.name;
    if (m.action !== 'add' && !row) throw Error('Pi server not found');
    if (m.action === 'reconnect') {
        if (!query || !attached.includes(id)) throw Error('Start a new Pi session to load this server.');
        await query.reconnectMcpServer(id);
        return {};
    }
    if (m.action === 'add') {
        const detail = m.value?.transport === 'stdio' ? m.value.command : new URL(m.value.url).origin;
        const choice = await vscode.window.showWarningMessage(`Add Pi MCP server ${m.name} (${m.scope})?`,
            {modal:true,detail:`${detail}\nThis server will run when Pi chats start.`},'Add server');
        if (choice !== 'Add server') throw Error('Cancelled');
    }
    if (m.action === 'remove' && row?.scope !== m.scope) throw Error('Server scope changed. Reopen MCP servers.');
    if (channel !== view.__ccxChannelId || launchRecords.get(channel) !== launch) throw Error('Chat changed. Reopen MCP servers.');
    if (!vscode.workspace.isTrusted || manager?.isConfined?.()) throw Error('MCP changes require a trusted chat.');
    config.change(m.action,m.name,m.action==='add' ? m.scope : row.scope,m.value);
    if (query && typeof manager.setChannelMcpServers === 'function') {
        const next = config.servers()[id];
        try {
            await manager.setChannelMcpServers(record,existing=>{
                const merged = {...existing};
                if (attached.includes(id)) delete merged[id];
                if (next && Object.hasOwn(merged,id)) throw Error('Server name conflict');
                if (next) merged[id]=next;
                return merged;
            });
        } catch { throw Error('Pi configuration saved but live update failed. Restart this chat.'); }
        launch.piServers = attached.filter(name=>name!==id);
        if (next) launch.piServers.push(id);
        post(view,{type:'ccx:state',...stateFor(view.__ccxSessionId,view)});
    } else if (query) vscode.window.showInformationMessage('Restart this Pi chat to apply MCP changes.');
    return {};
}

function piProxyDescriptor() {
    // The descriptor is needed on every Pi route even when no translator process runs: the bridge
    // owns the chat, while the translator is spawned lazily for the panels that still use it
    // (Pi command discovery, delegated runs).
    return S.piProxy ||= {port:crypto.randomInt(49152, 65536), token:crypto.randomUUID()};
}
function ensurePiProxy() {
    const proxy = piProxyDescriptor();
    if (proxy.child || !fs.existsSync(PI_PROXY_SCRIPT) || !piAvailable()) return proxy;
    const {resolveNode} = require('./pi-cli.cjs');
    const env = {...process.env, ELECTRON_RUN_AS_NODE:'1', VANNEVAR_PI_TOKEN:proxy.token,
        VANNEVAR_PI_CWD:vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || process.cwd()};
    for (const key of CREDENTIAL_KEYS) delete env[key];
    const child = spawn(resolveNode(), [PI_PROXY_SCRIPT, '--port', String(proxy.port)], {
        env, stdio:['ignore','ignore','ignore','ipc'], windowsHide:true,
    });
    proxy.child = child;
    const clear = () => {
        if (proxy.child !== child) return;
        proxy.child = null;
    };
    child.once('exit', clear);
    child.once('error', clear);
    child.unref();
    child.channel?.unref();
    return proxy;
}

const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');

// The CLI writes <projects>/<cwd-slug>/<sessionId>.jsonl on the first user turn — not on system/init.
// So an id can be perfectly real (the CLI announced it) and still resume to nothing: a session that
// was launched and died before anyone typed. That is what `--resume` answers with "No conversation
// found with session ID …". The disk is the only source that cannot be early, so it is the one that
// decides. Scanned across all project folders, because the id is unique and the slug is not ours to
// reconstruct.
function transcriptPathFor(sessionId) {
    if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) return null;
    let dirs = [];
    try {
        dirs = fs.readdirSync(PROJECTS_DIR);
    } catch {
        return null;
    }
    for (const d of dirs) {
        const file = path.join(PROJECTS_DIR, d, sessionId + '.jsonl');
        if (fs.existsSync(file)) return file;
    }
    return null;
}

function transcriptExists(sessionId) {
    return transcriptPathFor(sessionId) !== null;
}

// --- A message id from another provider closes the way back ---------------------------------
//
// The CLI sends `diagnostics: {previous_message_id: <id of the previous answer>}` — its own
// prompt-cache-break diagnosis — and only when the request goes to Anthropic. The id is read off
// the transcript, so a tab that answered on someone else's backend carries that provider's id
// shape: OpenRouter hands out `gen-1787815743-…`. Switch such a session back to Anthropic and
// every turn dies on
//   400 diagnostics.previous_message_id: must be the `id` from a prior /v1/messages response
//       (starts with `msg_`)
// with no answer at all. There is no retry without the field — the CLI only classifies the failure
// as `previous_message_id_invalid` — and relaunching does not clear it, because the id comes back
// off disk. From Anthropic the session is then unreachable for good.
//
// The CLI builds the field as `previous_message_id: u ?? null` and null is accepted, so dropping
// `message.id` is enough. Only ids no Anthropic endpoint could have issued are touched, only on the
// spawn that is actually going to Anthropic, and every other line is written back byte for byte.
const ANTHROPIC_HOST = /^https?:\/\/api\.anthropic\.com(?:[:\/]|$)/i;

// Where this spawn's requests will land. A profile that brings its own routing answers for itself;
// one with an empty env is the Anthropic subscription and inherits, so the ambient environment and
// settings.json decide — the same layering the CLI itself applies.
function targetsAnthropic(profile, baseEnv) {
    const url =
        profile && crossesProvider(profile)
            ? profileEnv(profile).ANTHROPIC_BASE_URL || ''
            : currentEnv().ANTHROPIC_BASE_URL || (baseEnv && baseEnv.ANTHROPIC_BASE_URL) || '';
    return !url || ANTHROPIC_HOST.test(url);
}

// Rewritten in place rather than through a temp file and a rename: on Windows a rename over a path
// the CLI still holds open fails outright, and this runs in the gap between the old process going
// away and the new one starting.
function stripForeignMessageIds(sessionId) {
    const file = transcriptPathFor(sessionId);
    if (!file) return 0;
    let lines;
    try {
        lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch {
        return 0;
    }
    let stripped = 0;
    const out = lines.map((line) => {
        if (!line.includes('"assistant"')) return line;
        let row;
        try {
            row = JSON.parse(line);
        } catch {
            return line; // a partially written trailing line while the CLI is mid-append
        }
        const message = row && row.type === 'assistant' ? row.message : null;
        if (!message || typeof message.id !== 'string' || message.id.startsWith('msg_')) return line;
        delete message.id;
        stripped++;
        return JSON.stringify(row);
    });
    if (!stripped) return 0;
    try {
        fs.writeFileSync(file, out.join('\n'), 'utf8');
    } catch (e) {
        console.error('ccx: could not strip foreign message ids', e);
        return 0;
    }
    // The search cache keys on mtime+size and would otherwise keep serving the pre-strip bytes
    S.transcriptTextCache && S.transcriptTextCache.delete(sessionId);
    dlog('foreign message ids stripped', { session: sessionId, lines: stripped });
    console.log(`ccx: dropped ${stripped} foreign message id(s) from ${sessionId} before an Anthropic spawn`);
    return stripped;
}

// --- MCP tool-use blocks before a non-Anthropic spawn -------------------------------
//
// `mcp_tool_use` is an Anthropic-only content block type. It appears in a session's transcript
// when the tab ran on native Anthropic with MCP tools connected. If the same session is then
// spawned on a non-Anthropic provider — and the request bypasses Vannevar's local proxy (a
// profile pointing ANTHROPIC_BASE_URL directly at an upstream) — the block reaches the upstream
// as-is and is rejected with
//   400 messages[N].content[M].type: content type mcp_tool_use requires a native Anthropic
//       Messages target
// The proxy translators drop `mcp_tool_use` blocks when the request passes through them, but a
// direct upstream never sees the translation. Strip the blocks from the transcript on the spawn
// that leaves Anthropic, mirroring stripForeignMessageIds which runs on the way back in.
//
// Transcripts reach hundreds of megabytes and every session open would otherwise pay a full
// read-split-join synchronously in the extension host, so the pass is gated twice: a chunked byte
// scan answers "does this file even carry the block type" without building any giant string, and a
// size+mtime memo (S.mcpStripScan) skips the scan entirely for a file already seen clean. A size
// re-check before the read and again before the write keeps a CLI appending mid-pass from losing
// its tail or having its handle truncated under it.
function stripMcpToolUseBlocks(sessionId) {
    const file = transcriptPathFor(sessionId);
    if (!file) return 0;
    let size = 0;
    let mtimeMs = 0;
    try {
        ({ size, mtimeMs } = fs.statSync(file));
    } catch {
        return 0;
    }
    const memo = (S.mcpStripScan ||= new Map());
    const seen = memo.get(sessionId);
    if (seen && seen.size === size && seen.mtimeMs === mtimeMs) return 0;
    if (!transcriptHasMarker(file, size)) {
        memo.set(sessionId, { size, mtimeMs });
        return 0;
    }
    try {
        if (fs.statSync(file).size !== size) return 0;
    } catch {
        return 0;
    }
    let lines;
    try {
        lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch {
        return 0;
    }
    let stripped = 0;
    const out = lines.map((line) => {
        if (!line.includes('mcp_tool_use')) return line;
        let row;
        try {
            row = JSON.parse(line);
        } catch {
            return line; // a partially written trailing line while the CLI is mid-append
        }
        const message = row && row.message;
        if (!message || !Array.isArray(message.content)) return line;
        const had = message.content.filter((b) => b && b.type === 'mcp_tool_use').length;
        if (!had) return line;
        message.content = message.content.filter((b) => !(b && b.type === 'mcp_tool_use'));
        if (!message.content.length) message.content = [{ type: 'text', text: '[MCP tool call]' }];
        stripped += had;
        return JSON.stringify(row);
    });
    if (!stripped) {
        memo.set(sessionId, { size, mtimeMs });
        return 0;
    }
    try {
        if (fs.statSync(file).size !== size) return 0;
    } catch {
        return 0;
    }
    try {
        fs.writeFileSync(file, out.join('\n'), 'utf8');
    } catch (e) {
        console.error('ccx: could not strip mcp_tool_use blocks', e);
        return 0;
    }
    S.transcriptTextCache && S.transcriptTextCache.delete(sessionId);
    dlog('mcp_tool_use blocks stripped', { session: sessionId, blocks: stripped });
    console.log(`ccx: dropped ${stripped} mcp_tool_use block(s) from ${sessionId} before a non-Anthropic spawn`);
    try {
        const st = fs.statSync(file);
        memo.set(sessionId, { size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
    return stripped;
}

// Sequential byte scan for the `mcp_tool_use` marker in bounded chunks. Consecutive reads overlap
// by needle-minus-one bytes, so a marker split across a chunk boundary is still found; the scan
// only decides whether a rewrite is needed at all, and any failure answers "yes" — the safe side,
// where the caller falls through to the full pass it would have run without the scan.
function transcriptHasMarker(file, size) {
    const NEEDLE = Buffer.from('mcp_tool_use');
    const CHUNK = 1 << 20;
    const buffer = Buffer.alloc(CHUNK + NEEDLE.length);
    let fd = null;
    try {
        fd = fs.openSync(file, 'r');
        for (let start = 0; start < size; start += CHUNK) {
            const want = Math.min(buffer.length, size - start);
            const read = fs.readSync(fd, buffer, 0, want, start);
            if (read <= 0) break;
            if (buffer.subarray(0, read).includes(NEEDLE)) return true;
        }
        return false;
    } catch {
        return true;
    } finally {
        if (fd !== null)
            try {
                fs.closeSync(fd);
            } catch {}
    }
}

// --- Live view of a delegated agent ---------------------------------------------------------
//
// A run started through the Vannevar MCP server is a separate `claude -p` process: it says nothing
// until it is finished, and from the tab it looks the same whether it is thinking or hung. The server
// now picks the session id before the spawn and drops a manifest in agent-runs/, so the transcript it
// is about to write is known here from the run's first second and can simply be followed.
//
// Everything below is one-way, host to page. Nothing read out of an agent's transcript is ever sent
// back into the tab's own conversation: the parent session's context stays exactly what it was — the
// tool call it made and, at the end, the tool result. This is a window onto the run, not a channel
// into the turn.
const AGENT_RUNS_DIR = path.join(DIR, 'agent-runs');
// A frame shows the tail of a run, not its history. Older lines are dropped as they scroll past,
// which also keeps a long agent transcript from being carried into the page in one message.
const MAX_RUN_EVENTS = 160;
const MAX_EVENT_TEXT = 1200;
// A transcript line is JSON on one line, but a 400 KB tool result is also JSON on one line. The tail
// is read in bounded chunks so a single enormous line cannot pull the whole file into the host.
const MAX_TAIL_BYTES = 512 * 1024;
const RUN_POLL_MS = 700;

function readAgentRuns() {
    let files = [];
    try {
        files = fs.readdirSync(AGENT_RUNS_DIR).filter((f) => f.endsWith('.json'));
    } catch {
        return [];
    }
    const runs = [];
    for (const f of files) {
        const run = readJson(path.join(AGENT_RUNS_DIR, f));
        if (run && typeof run.session === 'string') runs.push(run);
    }
    return runs.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

// One readable line per tool call: the argument that names what it touched, not the whole input.
function toolArgument(input) {
    if (!input || typeof input !== 'object') return '';
    for (const key of ['file_path', 'command', 'pattern', 'path', 'query', 'url', 'prompt', 'description']) {
        const v = input[key];
        if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim().slice(0, 200);
    }
    return '';
}

function blockEvents(entry, out) {
    const content = entry.message && entry.message.content;
    if (typeof content === 'string') {
        if (content.trim()) out.push({ k: entry.type === 'user' ? 'prompt' : 'text', t: content.slice(0, MAX_EVENT_TEXT) });
        return;
    }
    if (!Array.isArray(content)) return;
    for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim())
            out.push({ k: entry.type === 'user' ? 'prompt' : 'text', t: block.text.slice(0, MAX_EVENT_TEXT) });
        else if (block.type === 'thinking') out.push({ k: 'thinking' });
        else if (block.type === 'tool_use') out.push({ k: 'tool', n: String(block.name || 'tool'), t: toolArgument(block.input) });
        else if (block.type === 'tool_result') out.push({ k: 'result', ok: !block.is_error });
    }
}

// Read only what has been appended since the last pass. A transcript that came back shorter than the
// offset (a fork, a manual edit) is re-read from the start rather than decoded from the middle.
function tailTranscript(sessionId, state) {
    const file = transcriptPathFor(sessionId);
    if (!file) return state;
    let size = 0;
    try {
        size = fs.statSync(file).size;
    } catch {
        return state;
    }
    if (size === state.size) return state;
    let from = size < state.size ? 0 : state.offset;
    if (size < state.size) {
        state.events = [];
        state.tools = 0;
        state.context = 0;
        state.model = null;
    }
    if (size - from > MAX_TAIL_BYTES) from = size - MAX_TAIL_BYTES;

    let text = '';
    let fd = null;
    try {
        fd = fs.openSync(file, 'r');
        const buffer = Buffer.alloc(size - from);
        fs.readSync(fd, buffer, 0, buffer.length, from);
        text = buffer.toString('utf8');
    } catch {
        return state;
    } finally {
        if (fd !== null)
            try {
                fs.closeSync(fd);
            } catch {}
    }

    // The last line may be half-written; its bytes are left unconsumed for the next pass.
    const lines = text.split('\n');
    const trailing = lines.pop() ?? '';
    for (const line of lines) {
        if (!line.trim()) continue;
        let entry = null;
        try {
            entry = JSON.parse(line);
        } catch {
            continue;
        }
        if (!entry || (entry.type !== 'user' && entry.type !== 'assistant')) continue;
        blockEvents(entry, state.events);
        if (entry.type === 'assistant' && !entry.parent_tool_use_id && !entry.parentToolUseId &&
            (!state.since || Date.parse(entry.timestamp) >= state.since)) noteAssistant(entry.message, state);
    }
    if (state.events.length > MAX_RUN_EVENTS) state.events = state.events.slice(-MAX_RUN_EVENTS);
    state.size = size;
    state.offset = size - Buffer.byteLength(trailing, 'utf8');
    return state;
}

// What the agent map shows for a run beside its time: the model that actually answered, how full its
// context is, and how many tools it has called. The first is not the one the run asked for — a
// profile maps `sonnet` to whatever its provider serves — and the transcript is the only place that
// says. The second is the measure Claude Code puts on its own subagents: the last turn's input, cache
// and output, which is the context the next turn starts from, not a running total.
function noteAssistant(message, state) {
    if (!message || typeof message !== 'object') return;
    if (typeof message.model === 'string' && message.model && message.model !== '<synthetic>') state.model = message.model;
    const u = message.usage;
    if (u && typeof u === 'object') {
        const context =
            (Number(u.input_tokens) || 0) +
            (Number(u.cache_creation_input_tokens) || 0) +
            (Number(u.cache_read_input_tokens) || 0) +
            (Number(u.output_tokens) || 0);
        if (context > 0) state.context = context;
    }
    if (Array.isArray(message.content))
        for (const block of message.content) if (block && block.type === 'tool_use') state.tools++;
}

function agentRunsPayload() {
    const tails = (S.agentTails ||= new Map());
    const runs = readAgentRuns();
    const alive = new Set(runs.map((r) => r.session));
    for (const id of [...tails.keys()]) if (!alive.has(id)) tails.delete(id);

    return runs.map((run) => {
        let state = tails.get(run.session);
        if (!state || state.attempt !== run.attemptId) tails.set(run.session, (state = { attempt:run.attemptId, since:run.resumed ? run.startedAt : null, offset: 0, size: -1, events: [], tools: 0, context: 0, model: null }));
        tailTranscript(run.session, state);
        return {
            session: run.session,
            attemptId: run.attemptId || null,
            scopeId: typeof run.scopeId === 'string' ? run.scopeId : null,
            parent: typeof run.parent === 'string' ? run.parent : null,
            owner: typeof run.owner === 'string' ? run.owner : null,
            description: typeof run.description === 'string' ? run.description : null,
            background: Boolean(run.background),
            cli:run.cli || null,
            profile: run.profile || null,
            model: run.resolvedModel || run.model || null,
            servedModel: state.model || run.servedModel || null,
            contextTokens: state.context || null,
            toolUses: state.tools,
            mode: run.mode || null,
            cwd: run.cwd || null,
            prompt: typeof run.prompt === 'string' ? run.prompt : '',
            promptLength: run.promptLength ?? (run.prompt ? run.prompt.length : 0),
            resumed: Boolean(run.resumed),
            startedAt: run.startedAt || null,
            finishedAt: run.finishedAt || null,
            state: run.state || 'running',
            turns: run.turns ?? null,
            tokens: run.tokens || null,
            error: run.error || null,
            events: state.events,
        };
    });
}

// Polled rather than watched: the manifest changes twice in a run's life, while the transcript it
// points at grows all the way through. The timer only exists while something is actually running,
// and stops itself one pass after the last run has ended.
function pumpAgentRuns() {
    let payload = [];
    try {
        payload = agentRunsPayload();
    } catch (e) {
        dlog('agent runs failed', e.message);
    }
    const stamp = JSON.stringify(payload);
    if (stamp !== S.agentRunsStamp) {
        S.agentRunsStamp = stamp;
        for (const w of S.webviews) post(w, { type: 'ccx:agentRuns', runs: payload });
    }
    const live = payload.some((r) => r.state === 'running');
    clearTimeout(S.agentRunsTimer);
    S.agentRunsTimer = live ? setTimeout(pumpAgentRuns, RUN_POLL_MS) : null;
}

// A manifest appearing is the one moment the poll has to be woken up; after that it keeps itself
// going for as long as a run is live.
function wakeAgentRuns() {
    clearTimeout(S.agentRunsTimer);
    S.agentRunsTimer = setTimeout(pumpAgentRuns, 0);
}

// "Open transcript" on a delegated run in the agent map. Claude Code answers that button by reading a
// subagent file under the tab's own session; a delegated run is a session of its own, so the page asks
// here instead and gets the run's transcript in the shape the app's own reader returns — SDK messages,
// which the dialog feeds through the same accumulator it uses for a subagent. Sidechains are left out
// for the same reason the stock replay drops them, and a transcript too large to post is cut to its
// tail rather than refused.
const MAX_AGENT_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

function agentTranscript(sessionId) {
    const file = transcriptPathFor(sessionId);
    if (!file) return { ok: false, error: 'this run left no transcript' };
    let text = '';
    let cut = false;
    let fd = null;
    try {
        const size = fs.statSync(file).size;
        const from = Math.max(0, size - MAX_AGENT_TRANSCRIPT_BYTES);
        cut = from > 0;
        fd = fs.openSync(file, 'r');
        const buffer = Buffer.alloc(size - from);
        fs.readSync(fd, buffer, 0, buffer.length, from);
        text = buffer.toString('utf8');
    } catch (e) {
        return { ok: false, error: e.message };
    } finally {
        if (fd !== null)
            try {
                fs.closeSync(fd);
            } catch {}
    }
    const lines = text.split('\n');
    // A cut lands mid-line, and so can a write still in progress: both ends are dropped, not parsed.
    if (cut) lines.shift();
    const messages = [];
    for (const line of lines) {
        if (!line.trim()) continue;
        let entry = null;
        try {
            entry = JSON.parse(line);
        } catch {
            continue;
        }
        if (!entry || (entry.type !== 'user' && entry.type !== 'assistant') || entry.isSidechain) continue;
        if (!entry.message || typeof entry.message !== 'object') continue;
        messages.push({
            type: entry.type,
            message: entry.message,
            uuid: entry.uuid,
            timestamp: entry.timestamp,
            session_id: sessionId,
            parent_tool_use_id: null,
            is_meta: entry.isMeta === true,
        });
    }
    return { ok: true, messages };
}

// "Stop agent" on a delegated run. Only a run its manifest still calls running is asked, and asking is
// all this does: the MCP server that owns the child polls for the request, ends the run and closes the
// manifest as stopped — which is what the map then shows.
// The runs a window may address with a Stop: the session that owns its tab, plus every run
// reachable from it by the owner/parent chain. A delegated run started by another tab (or by
// another window's session) is outside the set and cannot be stopped from here — the owner is
// the host's own view of the requesting tab, never an id the page hands over (PLAN-001 task 20).
function agentOwnerSet(ownerSession) {
    const set = new Set();
    if (typeof ownerSession !== 'string' || !ownerSession) return set;
    set.add(ownerSession);
    const runs = readAgentRuns();
    for (let grew = true; grew; ) {
        grew = false;
        for (const run of runs) {
            if (set.has(run.session)) continue;
            if ((run.owner && set.has(run.owner)) || (run.parent && set.has(run.parent))) {
                set.add(run.session);
                grew = true;
            }
        }
    }
    return set;
}

function requestAgentStop(sessionId, attemptId, requesterOwner) {
    if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) return { ok: false, error: 'not a run' };
    const run = readJson(path.join(AGENT_RUNS_DIR, `${sessionId}.json`));
    if (!run || run.state !== 'running') return { ok: false, error: 'the run has already finished' };
    if (requesterOwner && !agentOwnerSet(requesterOwner).has(sessionId))
        return { ok: false, error: 'that run belongs to another session' };
    // A Stop names the attempt the card was clicked on: a request carried over from an earlier
    // attempt of the same child session (a resumed run) must not end the one running now. An
    // unknown or terminal attempt is refused rather than falling back to the current one
    // (PLAN-001 task 20).
    if (attemptId && run.attemptId && attemptId !== run.attemptId)
        return { ok: false, error: 'that attempt has already ended' };
    try {
        fs.writeFileSync(path.join(AGENT_RUNS_DIR, `${sessionId}.stop`), String(run.attemptId || attemptId || Date.now()));
    } catch (e) {
        return { ok: false, error: e.message };
    }
    dlog('agent stop requested', { session: sessionId, attempt: run.attemptId || attemptId || null });
    return { ok: true };
}

// --- History before compaction ---------------------------------------------------------------
//
// A compaction deletes nothing. The CLI appends a compact_boundary and a summary, and every line
// before them stays in the .jsonl. What hides that part is how the extension rebuilds a transcript
// for the page, in two places:
//
//   - the walk goes back along parentUuid from the newest message, and the boundary is written with
//     `parentUuid: null` — the link to the conversation it closed survives only as logicalParentUuid;
//   - a file over 5 MB is not even parsed before its last boundary: the reader seeks past those bytes.
//
// With the switch on, both readers in extension.js ask here first (injection points #12 and #13). The
// size shortcut is skipped, and every boundary is joined back to the chain it closed before the stock
// walk runs. Only the page's copy changes: the CLI rebuilds its own context from the same file in a
// different process, and that one still stops at the boundary.
//
// Read from disk on every call rather than cached in S. Each VS Code window is its own extension host
// with its own S, and the switch flipped in one window has to reach the next session opened in another.
function historyBeforeCompaction() {
    const raw = readJson(HISTORY_FILE);
    return Boolean(raw && raw.enabled === true);
}

function setHistoryBeforeCompaction(enabled) {
    writeJson(HISTORY_FILE, { enabled: Boolean(enabled) });
}

// What extension.js stamped beside this runtime when it copied it out of the .vsix: the extension's own
// version, the Claude Code releases its signatures were checked against, and the bundle path the
// extension host resolved. The watcher below reads it to tell an update to Vannevar Code from an update
// to Claude Code.
const STAMP_FILE = path.join(DIR, 'patch-version.json');

// `byUuid` is the stock walk's own map, taken before it relinks anything. Every compaction keeps a short
// tail of the conversation (compactMetadata.preservedMessages), and the walk moves that tail to just
// after the summary. So a boundary is joined to what preceded the tail, not to logicalParentUuid: that
// IS the tail's last message, and linking there would lead the walk back into the tail it had just
// left — the loop guard would end the history right there, one compaction deep.
//
// The kept-list conditions mirror the stock relink exactly. A list with a uuid missing from the map is
// not relinked at all, so the tail stays where it was and logicalParentUuid is the right link after all.
function stitchCompactions(byUuid) {
    if (!(byUuid instanceof Map) || !historyBeforeCompaction()) return 0;
    let stitched = 0;
    for (const [uuid, entry] of byUuid) {
        if (!entry || entry.type !== 'system' || entry.subtype !== 'compact_boundary' || entry.parentUuid) continue;
        const logical = entry.logicalParentUuid;
        // Absent when the part before was never read — a transcript continued from another session
        if (typeof logical !== 'string' || !byUuid.has(logical)) continue;
        const meta = entry.compactMetadata || {};
        let head = null;
        if (meta.preservedMessages) {
            const kept = meta.preservedMessages.uuids;
            if (Array.isArray(kept) && kept.length && kept.every((id) => byUuid.has(id))) head = kept[0];
        } else if (meta.preservedSegment && byUuid.has(meta.preservedSegment.headUuid)) {
            head = meta.preservedSegment.headUuid;
        }
        // A kept tail that starts the whole transcript leaves nothing before it to show
        const parent = head ? byUuid.get(head).parentUuid : logical;
        if (!parent || !byUuid.has(parent)) continue;
        byUuid.set(uuid, { ...entry, parentUuid: parent });
        stitched++;
    }
    return stitched;
}

function stripProgressEnvironment(env) {
    const clean = { ...env };
    for (const key of Object.keys(clean)) {
        if (key.startsWith('VANNEVAR_PROGRESS_')) delete clean[key];
    }
    return clean;
}

// The launch a CLI spawn belongs to.
//
// The session manager keeps a record for every channel it starts: the launch sits in
// `pendingChannels` until the CLI is up and in `channels` afterwards, and the record's input
// queue is the very queue the CLI was started with. That queue ties a spawn to a channel, and
// the launch record — written when the tab asked to launch — ties the channel to the tab.
// Nothing else decides it: not the tab that was last in the foreground, and not the profile
// that happens to be pending.
function resolveLaunch(context, opts) {
    if (!context || !context.manager || !context.input) return null;
    const manager = context.manager;
    for (const source of [manager.pendingChannels, manager.channels]) {
        if (!source || typeof source.entries !== 'function') continue;
        for (const [channelId, record] of source.entries()) {
            if (!record || record.in !== context.input) continue;
            const recorded = launchRecords.get(channelId);
            if (recorded) {
                // The tab that asked for this launch is the one the capability belongs to. A tab
                // that has since moved on to another channel is not it.
                if (recorded.webview && recorded.webview.__ccxChannelId
                    && recorded.webview.__ccxChannelId !== channelId) return null;
                return recorded;
            }
            // A launch this host never saw the request for — a session restored in a new window,
            // a session taken over from another holder — still names its channel, and the channel
            // names the tab. The id it will report is the one it resumes, or a fresh one: the
            // same rule the launch itself follows.
            const views = [...S.webviews].filter((view) => view.__ccxChannelId === channelId);
            if (views.length !== 1) return null;
            const resume = opts && typeof opts.resume === 'string' && opts.resume ? opts.resume : null;
            const launch = { sessionId: resume || require('crypto').randomUUID(), webview: views[0], fresh: !resume };
            launchRecords.set(channelId, launch);
            return launch;
        }
    }
    return null;
}

function progressEnvironment(baseEnv, opts, context, options = {}) {
    const env = stripProgressEnvironment(baseEnv);
    if (!progressAvailable() || !opts) return env;
    const launch = resolveLaunch(context, opts);
    // A spawn that no launch of ours started — a config probe, an auth-only spawn — gets no
    // credentials: there is no tab to attribute them to.
    if (!launch) return env;
    const { sessionId, webview, fresh } = launch;
    if (typeof sessionId !== 'string' || !sessionId) return env;
    // The CLI is told which session id to run under, so the id the capability is issued for and
    // the id the session reports afterwards are one and the same. A resume keeps the id it
    // resumes and is left to the CLI's own --resume.
    if (fresh) opts.sessionId = sessionId;
    // A capability belongs to the tab it was issued for. Once that tab is disposed, the token can no
    // longer be presented — and keeping it would leave the session without telemetry for good, since
    // every later tab fails the same lookup and walks away empty. A live holder still keeps its tab's
    // capability, which is what stops a second launch from stealing a session that is still running.
    let existing = sessionCapabilities.get(sessionId);
    if (existing && existing.webview !== webview) {
        if (webviewAlive(existing.webview)) return env;
        revokeSessionCapability(sessionId);
        existing = null;
    }
    const capability = existing ? existing.capability : issueSessionCapability(sessionId, webview);
    if (!capability) return env;
    // Everything past this point decorates the capability. A failure in one of them — the
    // transport, the reporting hooks, the native bridge — must not take the capability with it:
    // the tab would go back to reporting nothing, with nothing in the log to say why.
    try {
        noteSessionId(webview, sessionId);
        beginRuntimeTransport(webview, sessionId);
    } catch (e) {
        dlog('progress transport failed', { sessionId, error: e && e.message });
    }
    let info;
    try {
        info = getProgressBroker().info();
    } catch (e) {
        dlog('progress broker unavailable', { sessionId, error: e && e.message });
        return env;
    }
    env.VANNEVAR_PROGRESS_CAP = capability;
    env.VANNEVAR_PROGRESS_ENDPOINT = info.endpoint;
    env.VANNEVAR_PROGRESS_PROTOCOL = String(info.protocol);
    try {
        const reporting = require('./progress-reporting.js').createReportingHooks({
            ownerSession: sessionId, enabled: progressAvailable, nativeEnabled: nativeSemanticEnabled,
        });
        opts.allowedTools = [...new Set([...(opts.allowedTools || []), 'mcp__vannevar__progress'])];
        opts.hooks ||= {};
        for (const [event, callback] of [['UserPromptSubmit', reporting.prompt], ['SubagentStart', reporting.start]]) {
            opts.hooks[event] ||= [];
            opts.hooks[event].push({ hooks: [callback] });
        }
    } catch (e) {
        dlog('progress reporting hooks failed', { sessionId, error: e && e.message });
    }
    try {
        const piSession = options?.pi === true || (launch.route && isPi(launch.route.profile));
        if (piSession) {
            // Pi's custom MCP tools have no Claude Code toolUseId/PreToolUse attribution, so the
            // native semantic classifier would reject every progress report as unattributed.
            nativeBridges.get(sessionId)?.dispose();
            nativeBridges.delete(sessionId);
            const broker = getProgressBroker();
            broker.setNativeClassifier(sessionId, () => ({ accepted: false, reason: 'unattributed_call' }), 'disabled', () => false);
            broker.setNativeStatus(sessionId, 'disabled');
        } else if (nativeSemanticEnabled()) {
            const broker = getProgressBroker();
            nativeBridges.get(sessionId)?.dispose();
            const bridge = nativeProgress().createNativeProgressBridge({ broker, ownerSession: sessionId,
                resumed: Boolean(opts.resume), enabled: nativeSemanticEnabled,
                createClient: (credentials) => {
                    let client;
                    return {
                        async report(report) {
                            const { createProgressClient } = await import('./mcp/progress-client.mjs');
                            client ||= createProgressClient(credentials);
                            return client.report(report);
                        },
                        close() { client?.close(); },
                    };
                } });
            context.nativeBridge = bridge;
            nativeBridges.set(sessionId, bridge);
            broker.setNativeClassifier(sessionId, (id) => nativeSemanticEnabled() ? bridge.classify(id) : { root: true },
                opts.resume ? 'unsupported_resume' : 'supported_initial_attempt', nativeSemanticEnabled);
            opts.hooks ||= {};
            for (const [event, callback] of [['PreToolUse', bridge.pre], ['PostToolUse', bridge.post],
                ['PostToolUseFailure', bridge.failure]]) {
                opts.hooks[event] ||= [];
                opts.hooks[event].push({ matcher: event === 'PreToolUse'
                    ? 'mcp__vannevar__progress|Agent|Task' : 'mcp__vannevar__progress', hooks: [callback] });
            }
        }
    } catch (e) {
        dlog('native progress bridge failed', { sessionId, error: e && e.message });
    }
    return env;
}

function optionalProgressEnvironment(env, opts, context, options = {}) {
    try {
        return progressEnvironment(env, opts, context, options);
    } catch (e) {
        // Only the kind of failure and where it was raised. The message can quote whatever context the
        // throw came from — a tab's state, a session record — and debug.log is not the place for that.
        const frame = e && typeof e.stack === 'string' ? (e.stack.split('\n')[1] || '').trim() : '';
        dlog('progress environment failed', { reason: 'initialization_failed', error: (e && e.name) || typeof e, frame });
        return stripProgressEnvironment(env);
    }
}

function envFor(baseEnv, resumeSessionId, opts, context) {
    // The requested resume id outlives the host-transcript guard below: a sandbox chat keeps its
    // transcript inside the sandbox, so the host has none under that id, yet the id is still the
    // key the session's sandbox binding was stored under.
    const requestedResume = resumeSessionId;
    let launch;
    try { launch = resolveLaunch(context, opts); } catch {}
    // Guarding the resume is independent of the profile: even a plain Anthropic tab can be relaunched
    // by the extension itself with an id whose transcript never came to be. Clearing opts.resume here
    // is what turns `--resume=<id>` into a fresh start — the SDK reads that field after this runs.
    if (opts && resumeSessionId && !transcriptExists(resumeSessionId)) {
        dlog('resume dropped', { session: resumeSessionId, reason: 'no transcript on disk' });
        console.log(`ccx: dropping --resume ${resumeSessionId} — no transcript on disk, starting fresh`);
        opts.resume = undefined;
        resumeSessionId = undefined;
    }
    // A tab bound to a sandbox launches its chat CLI through `sbx exec` instead of the host
    // executable. The hook is installed before anything below reads or writes the options, and a
    // sandbox that cannot host the chat throws here — the launch fails where it started, never on
    // the host. The transport env itself is built inside sbx-chat; this handoff only names the
    // mounts-verified root and the transcript lookup the conversation copy needs.
    const liveSbx = launch?.webview ? sbxController.selection(launch.webview) : null;
    const boundSbx = (requestedResume && sbxBindingFor(requestedResume))
        || (launch?.webview?.__ccxSessionId && sbxBindingFor(launch.webview.__ccxSessionId)) || null;
    const sbxLaunch = liveSbx || boundSbx;
    if (launch?.webview || requestedResume) {
        dlog('sbx launch check', { launch: Boolean(launch), tab: Boolean(launch?.webview), live: liveSbx?.name || null,
            bound: boundSbx?.name || null, session: requestedResume || 'new' });
    }
    const id = resumeSessionId || launch?.sessionId;
    const tab = launch?.webview;
    const legacy = !tab && S.webviews.size <= 1 && (!id || !S.webviews.size) ? S.pendingProfile : null;
    const route = launch?.route || (legacy ? {profile:legacy} : routeFor(id,tab));
    const {profile} = route;
    const pi = isPi(profile);
    const runEnv = sbxLaunch?.name || HOST_ENV;
    const attachBridgeEvents = (launchRecord, child) => {
        if (!launchRecord || !child) return;
        launchRecord.piBridgeChild = child;
        launchRecord.piBridgePending = false;
        if (launchRecord.pendingEfforts?.length) {
            for (const pending of launchRecord.pendingEfforts.splice(0)) {
                try { child.send(pending); } catch {}
            }
        }
        child.on('message', (msg) => {
            if (launchRecord.piBridgeChild !== child || !msg || msg.type !== 'effort' || !launchRecord.webview) return;
            post(launchRecord.webview, { type: 'ccx:effort', effortKey: msg.key, seq: msg.seq,
                level: msg.level, levels: msg.levels, error: msg.error });
        });
        child.once('exit', () => {
            if (launchRecord.piBridgeChild !== child) return;
            launchRecord.piBridgeChild = null;
            launchRecord.piBridgePending = false;
            if (launchRecord.webview && launchRecord.effortKey) {
                post(launchRecord.webview, { type: 'ccx:effortReset', effortKey: launchRecord.effortKey });
            }
        });
    };
    if (sbxLaunch && opts && typeof opts === 'object') {
        try {
            if (pi) {
                if (sbxLaunch.piAvailable !== true) throw Error('Pi CLI is unavailable in this sandbox.');
                if (launch) launch.piBridgePending = true;
                const sbxFile = sbxBackend()?.resolveSbx();
                const piSetup = {
                    mode: 'sandbox', selection: sbxLaunch, provider: profile.slice(3), model: route.model,
                    runtimeDir: DIR, sessionId: launch?.sessionId, sbxFile,
                    onSpawn: (child) => attachBridgeEvents(launch, child),
                };
                if (launch) launch.piBridgeSetup = piSetup;
                require('./pi-bridge-host.cjs').installPiBridge(opts, piSetup);
                dlog('pi bridge installed', { mode: 'sandbox', name: sbxLaunch.name, provider: profile.slice(3), model: route.model });
            } else {
                // The profile lives inside the sandbox when it runs there: forward only that profile's
                // own environment variables to the guest CLI, never the host's spawn environment.
                const guestProfileEnv = profile && !isPi(profile) ? profileEnvFor(runEnv, profile) : {};
                const selection = { ...sbxLaunch, profileEnv: guestProfileEnv };
                require('./sbx-chat.cjs').installSandboxChat(opts, selection, {
                    sandboxCommand: (name, guestCwd, argv, hostRoot, envVars) => require('./sbx.cjs').sandboxCommand(name, guestCwd, argv, hostRoot, envVars),
                    transcriptPath: transcriptPathFor,
                });
                dlog('sbx chat transport installed', { name: sbxLaunch.name, path: sbxLaunch.path, session: resumeSessionId || 'new' });
            }
        } catch (e) {
            // Fail closed: without a spawn hook of its own the SDK would start the host CLI, which
            // is exactly the reroute a sandbox refusal must never perform. The throwing hook keeps
            // the failure where the decision was made, with the reason attached.
            dlog('sbx launch refused', { name: sbxLaunch.name, error: e.message });
            if (launch) launch.piBridgePending = false;
            console.log(`ccx: refusing to launch in sandbox "${sbxLaunch.name}" — ${e.message}`);
            const refusal = e.message;
            opts.spawnClaudeCodeProcess = () => { throw new Error(refusal); };
        }
    } else if (pi && opts && typeof opts === 'object') {
        try {
            if (launch) launch.piBridgePending = true;
            const piSetup = {
                mode: 'host', provider: profile.slice(3), model: route.model, runtimeDir: DIR,
                sessionId: launch?.sessionId, cwd: opts.cwd || (vscode.workspace.workspaceFolders || [])[0]?.uri?.fsPath,
                onSpawn: (child) => attachBridgeEvents(launch, child),
            };
            if (launch) launch.piBridgeSetup = piSetup;
            require('./pi-bridge-host.cjs').installPiBridge(opts, piSetup);
            dlog('pi bridge installed', { mode: 'host', provider: profile.slice(3), model: route.model });
        } catch (e) {
            dlog('pi bridge refused', { error: e.message });
            if (launch) launch.piBridgePending = false;
            const refusal = e.message;
            opts.spawnClaudeCodeProcess = () => { throw new Error(refusal); };
        }
    }
    const direct = !pi && targetsAnthropic(profile, baseEnv);
    let adapter;
    if (launch) launch.piHooks=undefined;
    if (launch && opts && vscode.workspace.isTrusted === true && !opts.allowedControlRequests && !context?.manager?.isConfined?.() && (piAvailable() || (pi && sbxLaunch?.piAvailable === true))) {
        const folder = opts.cwd && vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(opts.cwd));
        launch.piCwd = folder?.uri.fsPath;
        launch.piHooks = piContext(launch.piCwd);
    }
    if (pi) {
        // Host Pi MCP configuration is host-only: a sandboxed Pi runs with the guest's own MCP
        // configuration, and only the bridge-delivered Vannevar tools are added to it.
        if (launch?.piHooks?.trusted && runEnv === HOST_ENV) {
            try {
                const servers = piMcp(launch.piCwd).servers();
                launch.piServers = Object.keys(servers).filter(name=>!Object.hasOwn(opts.mcpServers || {},name));
                launch.piConfigs = Object.fromEntries(launch.piServers.map(name=>[name,servers[name]]));
                opts.mcpServers = {...servers,...opts.mcpServers};
            } catch { vscode.window.showErrorMessage('Cannot load Pi MCP configuration. Check mcp.json.'); }
        }
        const selectedPi = {provider:profile.slice(3), model:route.model};
        const proxy = piProxyDescriptor();
        const endpoint = `http://127.0.0.1:${piAvailable() ? proxy.port : 0}`;
        if (launch) launch.effortKey ||= crypto.randomUUID();
        adapter = {
            ANTHROPIC_BASE_URL: validModelId(route.model)
                ? `${endpoint}/pi/${encodeURIComponent(selectedPi.provider)}/${encodeURIComponent(route.model)}`
                : `${endpoint}/missing-model`,
            ANTHROPIC_AUTH_TOKEN:proxy.token,
            ...(launch ? {ANTHROPIC_CUSTOM_HEADERS:`X-Vannevar-Route: ${launch.effortKey}`} : {}),
        };
        if (opts && validModelId(route.model)) opts.model = route.model;
    } else if (!direct) {
        const preferenceProfile = profile || 'claude';
        const preferences = modelPreferences.get(preferenceProfile, runEnv);
        const profileModel = profile ? modelOf(profileEnvFor(runEnv, profile)) : '';
        const switching = launch?.applyModelDefault === true;
        const sessionModel = route.model || (resumeSessionId ? modelPreferences.getSession(resumeSessionId, preferenceProfile, runEnv) : null);
        const preferredModel = !switching && validModelId(sessionModel) ? sessionModel
            : validModelId(preferences.defaultModel) ? preferences.defaultModel
            : validModelId(profileModel) ? profileModel : undefined;
        if (preferredModel && opts) opts.model = preferredModel;
    }
    if (launch?.webview) {
        const channelId = launch.webview.__ccxChannelId;
        if (launchRecords.get(channelId) === launch) {
            const model = opts?.model || null;
            const settings = currentEnv();
            const wanted = adapter || (profile ? profileEnvFor(runEnv, profile) : baseEnv);
            const conflict = profile && (pi || crossesProvider(profile)) && Object.keys(settings).some(key =>
                (CREDENTIAL_KEYS.includes(key) || /^ANTHROPIC_(DEFAULT_\w+_)?MODEL$/.test(key)) && String(settings[key]) !== String(wanted[key] ?? ''));
            const upstream = adapterUpstream(wanted?.ANTHROPIC_BASE_URL || '');
            const config = upstream && readJson(path.join(DIR,'proxy.json'))?.upstreams?.[upstream];
            let protocol = config?.protocol;
            if (!protocol && upstream && !pi) {
                // Catalog discovery must never interrupt launch or change credential routing.
                try { protocol = require('./model-catalog.js').DEFAULTS[upstream]?.protocol; } catch {}
            }
            const responses = protocol === 'responses';
            const effortLevels = !upstream || pi ? undefined : responses && !config?.reasoningEffort ? ['low','medium','high','xhigh'] : [];
            launch.identity = {type:'ccx:route', channelId, thirdParty:!pi && !direct, effortLevels, effortKey:launch.effortKey, sessionId:launch.sessionId, draftFrom:launch.draftFrom, profile:profile || (runEnv === HOST_ENV ? profileFromSettings() : null), model, conflict:!!conflict};
            if (opts) {
                opts.hooks ||= {};
                opts.hooks.PreToolUse ||= [];
                opts.hooks.PreToolUse.push({matcher:'^(Agent|Task)$', hooks:[async input => {
                    const requested = input.tool_input?.model;
                    const pinned = launch.identity;
                    let reason;
                    if (launchRecords.get(channelId) !== launch || launch.webview.__ccxChannelId !== channelId || pinned.conflict ||
                        S.profileByWebview.get(launch.webview) !== profile) reason = 'The parent provider changed or is not confirmed.';
                    else if (pi && requested && requested !== 'inherit' && requested !== pinned.model)
                        reason = `Pi is pinned to ${pinned.model}; cannot run a child as ${requested}.`;
                    else if (!direct && !pi && /^(haiku|sonnet|opus|fable)$/i.test(requested) && !modelsOf(profile)[requested.toLowerCase()])
                        reason = `No model mapping for ${requested} on ${profile}.`;
                    return reason ? {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}} : {};
                }]});
            }
            post(launch.webview, launch.identity);
        }
    }
    // Ahead of the early return, because a tab with no profile at all is the plainest way back to
    // Anthropic — and the one that would otherwise keep failing with nothing in the log to explain it.
    if (resumeSessionId && !pi) {
        if (direct) stripForeignMessageIds(resumeSessionId);
        else stripMcpToolUseBlocks(resumeSessionId);
    }
    if (!profile && !launch?.piHooks?.trusted) return optionalProgressEnvironment(baseEnv, opts, context);
    const env = { ...baseEnv };
    if (profile) {
        for (const k of managedKeys()) delete env[k];
        if (pi || crossesProvider(profile)) for (const k of CREDENTIAL_KEYS) delete env[k];
        Object.assign(env, adapter || profileEnvFor(runEnv, profile));
    }

    // Local adapter: without this the CLI routes even 127.0.0.1 through the corporate proxy and cannot connect
    if (pi || (profile && localProxyPort(profile))) {
        const noProxy = '127.0.0.1,localhost';
        env.NO_PROXY = env.NO_PROXY ? `${env.NO_PROXY},${noProxy}` : noProxy;
        env.no_proxy = env.NO_PROXY;
    }

    // From Claude Code 2.1.278 auto mode asks the server to run its safety classifier inside the
    // session's own requests — it sends a `safeguards` field and reads `safeguard_results` back —
    // and stops billing for it. Nothing this extension routes to can answer that way: the adapter
    // translates to the Responses or Gemini protocol entirely, and DeepSeek or GLM never saw the
    // field. Left to discover that by itself, the CLI holds the first checked action and reports
    // that the session is not eligible. Saying so up front skips the notice and leaves auto mode on
    // its own classifier requests, which is what it would have fallen back to anyway. The variable
    // is ignored on a direct connection to Anthropic and Bedrock and Vertex do serve the checks, so
    // only a profile that routes somewhere else gets it. It is documented as temporary, and a value
    // the user set themselves — in the profile or in settings.json, which the CLI layers on top —
    // still wins.
    if (!direct && !('CLAUDE_CODE_AUTO_MODE_SERVER' in env)) {
        env.CLAUDE_CODE_AUTO_MODE_SERVER = '0';
    }

    // Artifacts are Anthropic's own service: the Artifact tool publishes a page to claude.ai and keeps
    // its versions, assets and comments there, and the CLI already answers "ineligible" for a
    // third-party provider or a custom base URL. That verdict comes back from the server, so a session
    // that asks before it lands still registers the tool and still sends its schema — and DeepSeek
    // refuses that schema outright, on the `^[^\0]*$` pattern zod emits for the Artifact tool's
    // `file_paths` (its validator is a Rust regex, where `\0` is not an escape). The 400 arrives before
    // a single token is read, so the session never answers again. Off up front instead, for every
    // profile that does not talk to Anthropic; a value the user set themselves still wins.
    if (!direct && !('CLAUDE_CODE_DISABLE_ARTIFACT' in env)) {
        env.CLAUDE_CODE_DISABLE_ARTIFACT = '1';
    }
    const progressEnv = optionalProgressEnvironment(env, opts, context, { pi });
    if (launch?.piHooks?.trusted && launch.identity && !launch.identity.conflict && (!pi || (launch.effortKey && validModelId(route.model)))) {
        const server=path.join(DIR,'mcp','agent-server.mjs');
        if (fs.existsSync(server) && !Object.hasOwn(opts.mcpServers || {},'vannevar')) {
            // Keep the native MCP permission boundary. Only this server gets the route descriptor.
            const serverEnv={ELECTRON_RUN_AS_NODE:'1',VANNEVAR_AGENT_PI_ROOT:launch.piHooks.cwd || opts.cwd || process.cwd()};
            // Sandbox delegation rides the same server: enabled only when the window turned it on,
            // rooted at the workspace the mounts were verified against. A parent name is not set
            // here — the host chat is the parent until a launch actually runs inside a sandbox.
            const sbxRootDir = sbxRoot();
            if (readJson(SBX_SETTINGS_FILE)?.enabled === true && sbxRootDir) {
                serverEnv.VANNEVAR_SBX_ENABLED = '1';
                serverEnv.VANNEVAR_SBX_ROOT = sbxRootDir;
            }
            if (pi) Object.assign(serverEnv,{VANNEVAR_PI_PROFILE:profile,VANNEVAR_PI_MODEL:route.model,
                VANNEVAR_PI_ENDPOINT:adapter.ANTHROPIC_BASE_URL,VANNEVAR_PI_AUTH:adapter.ANTHROPIC_AUTH_TOKEN,
                VANNEVAR_PI_ROUTE:launch.effortKey});
            for (const k of ['VANNEVAR_PROGRESS_CAP','VANNEVAR_PROGRESS_ENDPOINT','VANNEVAR_PROGRESS_PROTOCOL'])
                if (progressEnv[k]) serverEnv[k]=progressEnv[k];
            opts.mcpServers ||= {};
            opts.mcpServers.vannevar={type:'stdio',command:process.execPath,args:[server],env:serverEnv};
            if (pi && launch?.piBridgeSetup) launch.piBridgeSetup.progress = Boolean(progressEnv.VANNEVAR_PROGRESS_CAP);
        }
        if (pi) progressEnv.ENABLE_TOOL_SEARCH ??= 'false';
    }
    dlog('envFor', { profile, session: resumeSessionId || 'new', baseUrl: env.ANTHROPIC_BASE_URL });
    if (sbxLaunch) console.log(`ccx: spawning in sandbox "${sbxLaunch.name}" (${sbxLaunch.path}, session ${resumeSessionId || 'new'})`);
    else console.log(`ccx: spawning with profile "${profile}" (session ${resumeSessionId || 'new'})`);
    return progressEnv;
}

// The CLI layers ~/.claude/settings.json's `env` block on top of the spawn environment. Its own
// filter would strip provider keys, but only for hosts it treats as managed — the list is
// ["claude-desktop","claude-desktop-3p","local-agent"] and "claude-vscode" is not in it. So whatever
// is left in that block silently outranks the per-tab profile, which is exactly the hand-editing
// this project exists to replace. Warn instead of editing: settings.json is the user's file and
// Vannevar never writes to it.
function warnSettingsOverride(profile) {
    const settings = currentEnv();
    const wanted = profileEnv(profile);
    // Coerced, because settings.json is hand-written JSON and a number or boolean there means the same
    // thing as its string form once it reaches process.env — warning about that would be pure noise.
    const conflicting = Object.keys(settings).filter((k) =>
        k in wanted ? String(settings[k]) !== String(wanted[k]) : CREDENTIAL_KEYS.includes(k),
    );
    if (!conflicting.length) return;

    const stamp = `${profile}:${conflicting.slice().sort().join(',')}`;
    if (S.warnedOverrides.has(stamp)) return;
    S.warnedOverrides.add(stamp);
    dlog('settings override', { profile, keys: conflicting });
    vscode.window.showWarningMessage(
        `~/.claude/settings.json sets ${conflicting.join(', ')}. Claude Code applies that on top of ` +
            `the spawn environment, so it overrides the "${profile}" profile in every tab. ` +
            `Remove those keys from settings.json for per-tab switching to take effect.`,
    );
}

function panelProfile(panel) {
    const sessionId = S.activeSessionByPanel.get(panel);
    return effectiveProfile(sessionId, panel.webview);
}

function readLocalCatalog(url, headers) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { headers, timeout: 15000 }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { if (text.length < 5_000_000) text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode || 0, text }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

async function localProxyCatalog(profile, env) {
    const base = env.ANTHROPIC_BASE_URL || '';
    const upstream = adapterUpstream(base);
    if (!upstream) return null;
    if (profile) await ensureProxy(profile);
    const origin = new URL(base).origin;
    const headers = { accept: 'application/json' };
    if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`;
    else if (env.ANTHROPIC_API_KEY) headers['x-api-key'] = env.ANTHROPIC_API_KEY;
    for (let attempt = 0; attempt < 15; attempt++) {
        let response;
        try {
            response = await readLocalCatalog(`${origin}/${encodeURIComponent(upstream)}/models`, headers);
        } catch {
            await new Promise((resolve) => setTimeout(resolve, 150));
            continue;
        }
        if (response.status < 200 || response.status >= 300) {
            return { available: false, models: [], error: `Model discovery failed (HTTP ${response.status}).` };
        }
        try {
            const body = JSON.parse(response.text);
            if (body && typeof body.available === 'boolean' && Array.isArray(body.models)) return body;
        } catch {}
        return { available: false, models: [], error: 'Model discovery failed.' };
    }
    return { available: false, models: [], error: 'Model catalog unavailable.' };
}

function looksLikePlaceholderKey(value) {
    return typeof value === 'string' && /^(?:sk-)?(?:replace|placeholder|dummy|fake)/i.test(value.trim());
}

async function catalogFor(profile, refresh = false, envName = HOST_ENV) {
    if (isPi(profile)) {
        if (refresh) piCatalogCache = null;
        const entry = piCatalog().find(item => item.provider === profile.slice(3));
        const vision = new Set(entry?.vision);
        return {available:!!entry, models:(entry?.models || []).map(id => ({id,name:id,vision:vision.has(id)}))};
    }
    const env = profile ? profileEnvFor(envName, profile) : (envName === HOST_ENV ? currentEnv() : profileEnvFor(envName, profile));
    const proxyConfig = readJson(path.join(DIR, 'proxy.json')) || {};
    const key = crypto.createHash('sha256').update(JSON.stringify({ profile, envName, env, proxyConfig })).digest('hex');
    const cached = modelCatalogCache.get(key);
    if (!refresh && cached && Date.now() - cached.at < 60000) return cached.promise;
    const upstreamName = adapterUpstream(env?.ANTHROPIC_BASE_URL || '');
    const credential = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '';
    if (looksLikePlaceholderKey(credential) && !(upstreamName && proxyConfig.upstreams?.[upstreamName]?.apiKey)) {
        return { available: false, models: [], error: 'Profile API key is a placeholder. Set a real key in the profile to load models.' };
    }
    const promise = upstreamName
        ? localProxyCatalog(profile, env).then((result) => result || require('./model-catalog.js').discoverModels({ env, proxyConfig }))
        : require('./model-catalog.js').discoverModels({ env, proxyConfig });
    modelCatalogCache.set(key, { at: Date.now(), promise });
    if (modelCatalogCache.size > 32) modelCatalogCache.delete(modelCatalogCache.keys().next().value);
    return promise;
}

function modelsOf(name) {
    const env = profileEnv(name);
    return {
        opus: env.ANTHROPIC_DEFAULT_OPUS_MODEL || env.ANTHROPIC_MODEL || '',
        sonnet: env.ANTHROPIC_DEFAULT_SONNET_MODEL || '',
        haiku: env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '',
        fable: env.ANTHROPIC_DEFAULT_FABLE_MODEL || '',
    };
}

// --- The attachment draft, in the language from /config ------------------------------------------
//
// /config writes `language` into ~/.claude/settings.json, and the CLI accepts three shapes for it: a
// name ("russian"), that name in its own script ("русский"), or a code or locale ("ru", "ru-RU").
// The twenty languages below are exactly the ones it resolves; anything else falls back to English
// there, so it falls back here too — the draft should never be in a language the answer will not be.
//
// The wording is the payload: one row per language, the noun going into %s so the carrier sentence
// is written once. To reword a language, edit its row and nothing else.
const NOUN_KEYS = ['image', 'images', 'attachment', 'attachments'];

// The retract instruction is deliberately NOT localised the way the attachment and resume prompts
// are. Those are written into the user's visible composer, so they must read like the user's own
// prose; the retract instruction is meant to be hidden the moment it renders, and the extension's
// own UI is English, so the wording is English for every language.
const RETRACT_TEMPLATE = 'The message «%s» was a mistake — ignore it and your response to it.';

const LANGUAGES = {
    en: {
        names: ['english'],
        prompt: 'Analyse the %s in the context of this conversation',
        nouns: ['image', 'images', 'attachment', 'attachments'],
        resume: "Continue from where you stopped",
    },
    es: {
        names: ['spanish', 'español', 'espanol'],
        prompt: 'Analiza %s en el contexto de esta conversación',
        nouns: ['la imagen', 'las imágenes', 'el archivo adjunto', 'los archivos adjuntos'],
        resume: "Continúa desde donde lo dejaste",
    },
    fr: {
        names: ['french', 'français', 'francais'],
        prompt: 'Analyse %s dans le contexte de cette conversation',
        nouns: ["l'image", 'les images', 'la pièce jointe', 'les pièces jointes'],
        resume: "Reprends là où tu t'es arrêté",
    },
    ja: {
        names: ['japanese', '日本語'],
        prompt: 'この会話の文脈で%sを分析してください',
        nouns: ['画像', '画像', '添付ファイル', '添付ファイル'],
        resume: "中断したところから続けてください",
    },
    de: {
        names: ['german', 'deutsch'],
        prompt: 'Analysiere %s im Kontext dieser Unterhaltung',
        nouns: ['das Bild', 'die Bilder', 'den Anhang', 'die Anhänge'],
        resume: "Mach dort weiter, wo du aufgehört hast",
    },
    pt: {
        names: ['portuguese', 'português', 'portugues'],
        prompt: 'Analise %s no contexto desta conversa',
        nouns: ['a imagem', 'as imagens', 'o anexo', 'os anexos'],
        resume: "Continue de onde parou",
    },
    it: {
        names: ['italian', 'italiano'],
        prompt: 'Analizza %s nel contesto di questa conversazione',
        nouns: ["l'immagine", 'le immagini', "l'allegato", 'gli allegati'],
        resume: "Riprendi da dove ti sei fermato",
    },
    ko: {
        // The object particle is part of the noun: 이미지 takes 를, 첨부 파일 takes 을
        names: ['korean', '한국어'],
        prompt: '이 대화의 맥락에서 %s 분석해 주세요',
        nouns: ['이미지를', '이미지들을', '첨부 파일을', '첨부 파일들을'],
        resume: "중단된 지점부터 이어서 진행해 주세요",
    },
    hi: {
        names: ['hindi', 'हिन्दी', 'हिंदी'],
        prompt: 'इस बातचीत के संदर्भ में %s का विश्लेषण करें',
        nouns: ['छवि', 'छवियों', 'संलग्न फ़ाइल', 'संलग्न फ़ाइलों'],
        resume: "जहाँ रुके थे वहीं से जारी रखें",
    },
    id: {
        names: ['indonesian', 'bahasa indonesia', 'bahasa'],
        prompt: 'Analisis %s dalam konteks percakapan ini',
        nouns: ['gambar', 'gambar-gambar', 'lampiran', 'lampiran-lampiran'],
        resume: "Lanjutkan dari tempat kamu berhenti",
    },
    ru: {
        names: ['russian', 'русский'],
        prompt: 'Проанализируй %s в контексте этого диалога',
        nouns: ['изображение', 'изображения', 'вложение', 'вложения'],
        resume: "Продолжай с того места, где остановился",
    },
    pl: {
        names: ['polish', 'polski'],
        prompt: 'Przeanalizuj %s w kontekście tej rozmowy',
        nouns: ['obraz', 'obrazy', 'załącznik', 'załączniki'],
        resume: "Kontynuuj od miejsca, w którym przerwałeś",
    },
    tr: {
        names: ['turkish', 'türkçe', 'turkce'],
        prompt: 'Bu sohbetin bağlamında %s analiz et',
        nouns: ['görseli', 'görselleri', 'eki', 'ekleri'],
        resume: "Kaldığın yerden devam et",
    },
    nl: {
        names: ['dutch', 'nederlands'],
        prompt: 'Analyseer %s in de context van dit gesprek',
        nouns: ['de afbeelding', 'de afbeeldingen', 'de bijlage', 'de bijlagen'],
        resume: "Ga verder waar je gebleven was",
    },
    uk: {
        names: ['ukrainian', 'українська'],
        prompt: 'Проаналізуй %s у контексті цієї розмови',
        nouns: ['зображення', 'зображення', 'вкладення', 'вкладення'],
        resume: "Продовжуй з того місця, де зупинився",
    },
    el: {
        names: ['greek', 'ελληνικά'],
        prompt: 'Ανάλυσε %s στο πλαίσιο αυτής της συζήτησης',
        nouns: ['την εικόνα', 'τις εικόνες', 'το συνημμένο', 'τα συνημμένα'],
        resume: "Συνέχισε από εκεί που σταμάτησες",
    },
    cs: {
        names: ['czech', 'čeština', 'cestina'],
        prompt: 'Analyzuj %s v kontextu této konverzace',
        nouns: ['obrázek', 'obrázky', 'přílohu', 'přílohy'],
        resume: "Pokračuj tam, kde jsi skončil",
    },
    da: {
        names: ['danish', 'dansk'],
        prompt: 'Analysér %s i konteksten af denne samtale',
        nouns: ['billedet', 'billederne', 'den vedhæftede fil', 'de vedhæftede filer'],
        resume: "Fortsæt hvor du slap",
    },
    sv: {
        names: ['swedish', 'svenska'],
        prompt: 'Analysera %s i kontexten av den här konversationen',
        nouns: ['bilden', 'bilderna', 'bilagan', 'bilagorna'],
        resume: "Fortsätt där du slutade",
    },
    no: {
        names: ['norwegian', 'norsk'],
        prompt: 'Analyser %s i konteksten av denne samtalen',
        nouns: ['bildet', 'bildene', 'vedlegget', 'vedleggene'],
        resume: "Fortsett der du slapp",
    },
};

// Same order of attempts as the CLI: an exact code, then a name, then the part before the dash so a
// full locale still lands. Unrecognised is English, which is also what the CLI answers in.
function languageOf(value) {
    if (typeof value !== 'string') return 'en';
    const wanted = value.toLowerCase().trim();
    if (!wanted) return 'en';
    if (LANGUAGES[wanted]) return wanted;
    for (const code of Object.keys(LANGUAGES)) if (LANGUAGES[code].names.includes(wanted)) return code;
    const base = wanted.split('-')[0];
    return LANGUAGES[base] ? base : 'en';
}

// The webview is handed the four finished sentences rather than the language, so it only has to look
// at what is attached. Riding on ccx:state means a /config change repaints them without a reload:
// settings.json is already watched, and every change broadcasts.
function attachmentPrompts() {
    const lang = LANGUAGES[languageOf(readJson(SETTINGS_FILE)?.language)] || LANGUAGES.en;
    const out = {};
    NOUN_KEYS.forEach((key, i) => {
        out[key] = lang.prompt.replace('%s', lang.nouns[i]);
    });
    // The resume and retract phrases ride on the same payload — one less field on ccx:state, and the
    // webview reads them from the same place it reads the attachment prompts. The resume prompt is
    // per-language like the drafts; the retract instruction is English for every language (see above).
    out.resume = lang.resume;
    out.retract = RETRACT_TEMPLATE;
    return out;
}

// --- Provider health ---------------------------------------------------------------------------
//
// The MCP server probes a profile before it delegates to it and records the verdict in
// agent-health.json — one entry per profile, overwritten by the next probe. That file is the only
// place in the install where "this provider answered / refused / never replied" is written down, so
// the account panel reads it instead of probing again: a panel that opened a connection per provider
// every time it rendered would spend real quota to draw a row.
//
// Nothing here claims to be true *now*. An entry says what happened at `at`, which is why the stamp
// travels with it and the page draws an old verdict as old rather than as green.
function providerHealth() {
    const raw = readJson(HEALTH_FILE);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

// One entry, trimmed to what a row can show. `message` is the provider's own error text and has no
// bound — the page gets a slice of it, never the whole body.
function healthFor(name, health) {
    const h = health[name];
    if (!h || typeof h !== 'object' || typeof h.at !== 'string') return null;
    const at = Date.parse(h.at);
    if (!Number.isFinite(at)) return null;
    const resets = typeof h.resets_at === 'string' ? Date.parse(h.resets_at) : NaN;
    return {
        at,
        ok: Boolean(h.ok),
        // A probe that could not connect is not a provider that refused. Kept apart because the two
        // send the reader to different places: one to the adapter, the other to the account.
        unreachable: Boolean(h.unreachable),
        status: Number.isFinite(h.status) ? h.status : null,
        message: typeof h.message === 'string' ? h.message.slice(0, 200) : '',
        resetsAt: Number.isFinite(resets) ? resets : null,
        // What the probe actually reached, which is not always what the profile asks for
        model: typeof h.model === 'string' ? h.model : '',
    };
}

// Where a profile sends its requests, in the words a row has room for.
function endpointOf(name, env) {
    const base = env.ANTHROPIC_BASE_URL || '';
    if (!base) return 'Anthropic subscription';
    const port = localProxyPort(name);
    try {
        const url = new URL(base);
        // The adapter's first path segment names the upstream it fronts (/codex, /glm, …) — the one
        // thing `127.0.0.1:8787` does not say, and the only part of the URL worth the space.
        const upstream = url.pathname.split('/').filter(Boolean)[0];
        if (port && upstream) return `adapter :${port} · ${upstream}`;
        return url.host;
    } catch {
        return base;
    }
}

// A profile is a JSON file. On the host it is opened in place; inside a sandbox the guest file is
// mirrored to a temp copy on the host, edited there and written back through sbx on save.
function profileSelectionFor(webview, sessionId, env) {
    const live = webview ? sbxController.selection(webview) : null;
    if (live && live.name === env) return live;
    const bound = (sessionId && sbxBindingFor(sessionId)) || (webview?.__ccxSessionId && sbxBindingFor(webview.__ccxSessionId));
    return bound && bound.name === env ? { ...bound, hostCwd: bound.hostCwd || sbxRoot() } : null;
}
async function openGuestProfile(selection, name, raw) {
    await refreshSbxProfiles(selection);
    const store = sbxProfileStore(selection.name);
    if (store && raw === undefined) raw = store.raws?.[name]
        || JSON.stringify({ env: store.envs?.[name] || {} }, null, 4) + '\n';
    if (raw === undefined) raw = JSON.stringify({ env: {} }, null, 4) + '\n';
    const dir = path.join(DIR, 'sbx-edit', selection.name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name + '.json');
    fs.writeFileSync(file, raw, { mode: 0o600 });
    try {
        await vscode.window.showTextDocument(vscode.Uri.file(file));
    } catch (e) {
        dlog('open guest profile failed', e.message);
    }
    const key = selection.name + ':' + name;
    const watchers = (S.sbxEditWatchers ||= new Map());
    if (watchers.has(key)) return true;
    let timer = null;
    try {
        const watcher = fs.watch(dir, { persistent:false }, (_event, changed) => {
            if (changed && String(changed) !== name + '.json') return;
            clearTimeout(timer);
            timer = setTimeout(async () => {
                try {
                    const text = fs.readFileSync(file, 'utf8');
                    JSON.parse(text);
                    const mod = require('./sbx.cjs');
                    await mod.writeProfile(selection.name, selection.hostCwd || sbxRoot(), selection.path, name, text);
                    const liveStore = sbxProfileStore(selection.name);
                    if (liveStore) {
                        liveStore.raws = liveStore.raws || {};
                        liveStore.raws[name] = text;
                        try {
                            const data = JSON.parse(text);
                            if (data && data.env && typeof data.env === 'object' && !Array.isArray(data.env)) {
                                liveStore.envs = liveStore.envs || {};
                                const env = {};
                                for (const [k, v] of Object.entries(data.env)) {
                                    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') env[k] = String(v);
                                }
                                liveStore.envs[name] = env;
                            }
                        } catch {}
                    }
                    broadcast();
                } catch (e) {
                    dlog('guest profile save failed', { name, error: e.message });
                    vscode.window.showErrorMessage('Could not save the provider profile in the sandbox: ' + e.message);
                }
            }, 300);
        });
        watchers.set(key, watcher);
    } catch (e) {
        dlog('guest profile watch failed', e.message);
    }
    return true;
}
async function openProfileFile(name, env = HOST_ENV, webview = null) {
    if (name === BUILTIN_PROFILE) {
        vscode.window.showInformationMessage('Claude is built in and has no profile file.');
        return false;
    }
    if (env !== HOST_ENV) {
        const view = envViewFor(webview);
        const selection = profileSelectionFor(view, view?.__ccxSessionId || null, env);
        if (!selection) {
            vscode.window.showErrorMessage('The sandbox for this profile is not available.');
            return false;
        }
        await refreshSbxProfiles(selection);
        if (typeof name !== 'string' || !profileNamesForEnv(env).includes(name)) return false;
        return openGuestProfile(selection, name);
    }
    if (typeof name !== 'string' || !profileNamesForEnv(env).includes(name)) return false;
    try {
        vscode.window.showTextDocument(vscode.Uri.file(path.join(PROFILES_DIR, `${name}.json`)));
        return true;
    } catch (e) {
        dlog('open profile failed', e.message);
        return false;
    }
}
function validNewProfileName(value, env) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return 'Use 1-64 Latin letters, digits, dots, dashes or underscores; start with a letter or digit.';
    if (name.toLowerCase() === BUILTIN_PROFILE) return 'Claude is built in and needs no profile.';
    if (profileNamesForEnv(env).some((existing) => existing.toLowerCase() === name.toLowerCase())) return 'A profile with this name already exists here.';
    return null;
}
async function addProviderFlow(webview, cli) {
    if (cli === 'pi') return;
    const env = envNameForWebview(webview);
    const view = envViewFor(webview);
    let selection = null;
    if (env !== HOST_ENV) {
        selection = profileSelectionFor(view, view?.__ccxSessionId || null, env);
        if (!selection) {
            vscode.window.showErrorMessage('The sandbox for this tab is not available.');
            return;
        }
        await refreshSbxProfiles(selection);
    }
    const templates = require('./provider-templates.cjs');
    const kinds = await vscode.window.showQuickPick(templates.listTypes(), {
        placeHolder: 'Provider type for the new profile',
    });
    if (!kinds) return;
    const name = await vscode.window.showInputBox({
        prompt: 'Profile name',
        placeHolder: 'my-provider',
        validateInput: (value) => validNewProfileName(value, env) || null,
    });
    if (name === undefined) return;
    const trimmed = name.trim();
    const problem = validNewProfileName(trimmed, env);
    if (problem) {
        vscode.window.showErrorMessage(problem);
        return;
    }
    const content = JSON.stringify(templates.templateFor(kinds.value || kinds), null, 4) + '\n';
    if (env === HOST_ENV) {
        fs.mkdirSync(PROFILES_DIR, { recursive: true });
        fs.writeFileSync(path.join(PROFILES_DIR, `${trimmed}.json`), content, { mode: 0o600 });
        broadcast();
        await openProfileFile(trimmed, env, webview);
        return;
    }
    const mod = require('./sbx.cjs');
    await mod.writeProfile(selection.name, selection.hostCwd || sbxRoot(), selection.path, trimmed, content);
    const store = sbxProfileStore(selection.name);
    if (store) {
        store.raws = store.raws || {};
        store.raws[trimmed] = content;
        try {
            const data = JSON.parse(content);
            store.envs = store.envs || {};
            const parsed = {};
            for (const [k, v] of Object.entries(data.env || {})) {
                if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') parsed[k] = String(v);
            }
            store.envs[trimmed] = parsed;
        } catch {}
    }
    broadcast();
    await openGuestProfile(selection, trimmed, content);
}

// The one thing the page's resource list cannot do for itself: hand a URL to the OS, a file to the
// editor, or the bytes of a pasted attachment to whatever opens that kind of thing. All three are
// refused rather than guessed at — a path that is not absolute has no directory to be resolved
// against here (the host tracks no reliable per-session cwd), and opening the wrong file is worse
// than a refusal — so the reply carries the reason and the page shows it as a toast.
//
// The bytes travel with the request rather than being looked up again: an attachment exists in the
// transcript and nowhere on disk, and re-reading a session's jsonl to find one block is a fragile way
// to avoid a copy. Past this size the request is refused instead of moved — a pasted screenshot is a
// few hundred kilobytes, and anything at this size is a file the user has on disk somewhere.
const RESOURCE_MEDIA_MAX = 12 * 1024 * 1024;

const EXT_BY_TYPE = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'image/svg+xml': '.svg',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'text/csv': '.csv',
    'application/json': '.json',
};

function extensionForType(type) {
    const known = EXT_BY_TYPE[String(type || '').toLowerCase()];
    if (known) return known;
    const sub = /^[a-z]+\/([a-z0-9.+-]+)/i.exec(String(type || ''));
    return sub ? '.' + sub[1].replace(/[^a-z0-9]/gi, '').slice(0, 8) : '.bin';
}

// Named after the payload, so opening the same screenshot twice reuses one file rather than filling
// the temp directory with copies of it.
function mediaFile(mediaType, data) {
    const dir = path.join(os.tmpdir(), 'vannevar-resources');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) + extensionForType(mediaType));
    if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
}

function openResource(m, webview) {
    const seq = typeof m.seq === 'number' ? m.seq : null;
    const reply = (ok, error) => post(webview, { type: 'ccx:openResourceResult', seq, ok, error });
    const openExternal = (uri, what) =>
        Promise.resolve(vscode.env.openExternal(uri)).then(
            () => reply(true),
            (e) => reply(false, `could not open the ${what}: ` + ((e && e.message) || e)),
        );
    try {
        const value = typeof m.value === 'string' ? m.value.trim() : '';
        const link = typeof m.url === 'string' ? m.url.trim() : '';
        if (m.kind === 'url' || (m.kind === 'media' && link)) {
            // A scheme whitelist, so a `vscode:`/`file:`/`command:` value that arrived from a
            // transcript the model wrote never reaches the shell.
            const url = link || value;
            if (!/^https?:\/\//i.test(url)) throw new Error('only http(s) links are opened');
            openExternal(vscode.Uri.parse(url), 'link');
        } else if (m.kind === 'file') {
            if (!path.isAbsolute(value)) throw new Error(`${value} is not an absolute path — open it from the terminal`);
            // A tool that names a directory — a search rooted at one, most often — is a place the
            // session touched as much as a file is, so the row is kept and the folder is revealed
            // rather than opened. `showTextDocument` on one answers with a paragraph about reading a
            // directory, which is what the first version of this showed the user.
            let isDir = false;
            try {
                isDir = fs.statSync(value).isDirectory();
            } catch (e) {
                /* a path that is not there is the editor's to report, in its own words */
            }
            if (isDir)
                Promise.resolve(vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(value))).then(
                    () => reply(true),
                    (e) => reply(false, 'could not reveal the folder: ' + ((e && e.message) || e)),
                );
            else
                vscode.window.showTextDocument(vscode.Uri.file(value), { preview: true }).then(
                    () => reply(true),
                    (e) => reply(false, 'could not open the file: ' + ((e && e.message) || e)),
                );
        } else if (m.kind === 'media') {
            const data = typeof m.data === 'string' ? m.data : '';
            if (!data) throw new Error('this attachment carries nothing to open');
            if (data.length > RESOURCE_MEDIA_MAX)
                throw new Error(
                    `this attachment is about ${Math.round((data.length * 3) / 4 / 1048576)} MB — too large to open from here`,
                );
            openExternal(vscode.Uri.file(mediaFile(m.mediaType, data)), 'attachment');
        } else if (!value) throw new Error('nothing to open');
        else throw new Error('unknown resource kind');
    } catch (e) {
        reply(false, (e && e.message) || String(e));
    }
}

// The Settings row in the command menu, which is where the account Claude Code itself runs on is
// switched — so the subscription is signed into from there rather than from the command palette, and
// the palette command stays for a window whose patch is off. One flow at a time, guarded on the shared
// state rather than per webview: every tab draws the same row, and a second flow would find port 1455
// taken by the first. Both edges are broadcast, because the chip on that row is drawn from ccx:state.
function startChatgptLogin() {
    const flow = signin();
    if (!flow || S.chatgptSigningIn) return;
    S.chatgptSigningIn = true;
    broadcast();
    flow.signIn({ vscode, dir: DIR, onLog: (line) => dlog(line) })
        .catch((e) => dlog('chatgpt sign-in failed', e && e.message))
        .then(() => {
            S.chatgptSigningIn = false;
            broadcast();
        });
}

// --- Plugin channels: any plugin's channel, started from the menu -------------------------------------
//
// Claude Code's plugin channels are launched with `--channels plugin:telegram@claude-plugins-official`,
// and that flag is out of reach from here: the SDK rebuilds the transport's options from a literal that
// does not carry `channels`, so whatever the spawn options say, the CLI never sees the flag (the whole
// of it is in the injection point that hands this file the session manager). Remote Control — the same
// kind of thing, a live connection started by a control request rather than by a spawn flag — is the
// shape followed instead: the session's query object takes `enableChannel(serverName)`, the CLI looks up
// that server's plugin, and the answer is what the row reports.
//
// Nothing here knows about Telegram. `channel_enable` takes the plugin-qualified name of an MCP
// server, and the CLI is what insists the server is marketplace-sourced — so the candidates are whatever
// the installed plugins declare, read off disk, qualified with the plugin name, and enabled by naming
// one of them. Whether a server actually pushes channel notifications is not in any manifest: the MCP server
// declares that capability in its own handshake, which is why the list can only offer the servers and
// the CLI has the last word ("server did not declare claude/channel capability").
const PLUGINS_FILE = path.join(HOME, '.claude', 'plugins', 'installed_plugins.json');

function readMcpServers(dir) {
    // The two places a plugin may declare its servers: `.mcp.json` beside the plugin, and the manifest
    // itself. `mcpServers` there is a map of name → command in the first and can be either a map or a
    // list of names in the second, so both shapes are taken.
    const names = [];
    const mcp = readJson(path.join(dir, '.mcp.json'));
    if (mcp && mcp.mcpServers && !Array.isArray(mcp.mcpServers)) names.push(...Object.keys(mcp.mcpServers));
    const manifest = readJson(path.join(dir, '.claude-plugin', 'plugin.json')) || readJson(path.join(dir, 'plugin.json'));
    const declared = manifest && manifest.mcpServers;
    if (Array.isArray(declared)) names.push(...declared.map((s) => (typeof s === 'string' ? s : s && s.name)));
    else if (declared && typeof declared === 'object') names.push(...Object.keys(declared));
    return names.filter((n) => typeof n === 'string' && n);
}

// The channels this machine could start: one entry per server declared by an installed plugin. Read
// per state push — a handful of small files — but memoised on the manifest's own mtime, so a session
// that pushes state a hundred times reads them once.
function channelCandidates() {
    let stamp = 0;
    try {
        stamp = fs.statSync(PLUGINS_FILE).mtimeMs;
    } catch {
        return [];
    }
    if (S.channelCandidates && S.channelCandidates.stamp === stamp) return S.channelCandidates.list;
    const list = [];
    const seen = new Set();
    const installed = readJson(PLUGINS_FILE);
    const plugins = (installed && installed.plugins) || {};
    for (const [spec, entries] of Object.entries(plugins)) {
        for (const entry of (Array.isArray(entries) ? entries : [entries]).filter(Boolean)) {
            if (typeof entry.installPath !== 'string') continue;
            for (const server of readMcpServers(entry.installPath)) {
                if (seen.has(server)) continue;
                seen.add(server);
                // The control protocol does not take the declaration's local key. MCP registers plugin
                // servers under `plugin:<plugin name>:<server key>`; handing channel_enable only `server`
                // makes it look for an unrelated user server and answer "server … is not connected".
                const separator = spec.lastIndexOf('@');
                const pluginName = separator > 0 ? spec.slice(0, separator) : spec;
                // The directory travels with the row: starting a plugin as a relay means reading the
                // same `.mcp.json` the CLI reads, and the list is the only place that knows where it is.
                list.push({ server, plugin: spec, mcpServer: `plugin:${pluginName}:${server}`, dir: entry.installPath });
            }
        }
    }
    list.sort((a, b) => a.server.localeCompare(b.server));
    S.channelCandidates = { stamp, list };
    return list;
}

function channelOf(webview) {
    const id = webview && webview.__ccxChannelId;
    if (!id) return null;
    return (S.channels ||= new Map()).get(id) || null;
}

// One status per server rather than one per tab: a session can run several channels at once, and each
// is started on its own. The record keeps what the click decided, the manager is kept apart from it.
function channelServer(rec, server) {
    rec.servers ||= {};
    rec.servers[server] ||= { status: 'idle', error: null };
    return rec.servers[server];
}

function channelStateOf(channelId, server) {
    const rec = (S.channels ||= new Map()).get(channelId);
    return rec ? channelServer(rec, server) : null;
}

// What the page's list draws from. Deliberately not the whole record: the page has no use for the
// manager, and nothing that lives in this file belongs on the wire by accident.
function channelPayload(webview) {
    const rec = channelOf(webview);
    if (!rec) return null;
    const candidates = channelCandidates();
    return {
        supported: rec.supported,
        // Only what is installed: a name the CLI would refuse is not worth a row. A channel that was
        // started and has since been uninstalled stays visible, because its session still runs it.
        servers: candidates
            .map(({ server, plugin }) => ({ server, plugin, ...channelServer(rec, server) }))
            .concat(
                Object.entries(rec.servers || {})
                    .filter(([server, s]) => s.status !== 'idle' && !candidates.some((c) => c.server === server))
                    .map(([server, s]) => ({ server, plugin: null, ...s })),
            ),
    };
}

function setChannel(channelId, patch) {
    const channels = (S.channels ||= new Map());
    const rec = channels.get(channelId) || { supported: false, servers: {}, pending: [] };
    Object.assign(rec, patch);
    channels.set(channelId, rec);
    return rec;
}

// Called from the patched bundle once per channel, right after the session's own init — the one moment
// this file can be handed both the session manager and that channel's id. The manager is kept because
// the click comes later, from a page that can reach neither.
function replayPiRoute(view, channelId) {
    const launch=launchRecords.get(channelId);
    const identity=launch?.identity;
    if (!view || view.__ccxChannelId!==channelId || launch?.webview!==view || !identity?.effortKey ||
        identity.channelId!==channelId || !isPi(identity.profile) || identity.profile!==launch.route?.profile ||
        identity.model!==launch.route.model || !S.channelManagers.get(channelId)?.channels?.has(channelId)) return;
    post(view,identity);
}
function onChannelReady(manager, channelId) {
    try {
        if (!manager || !channelId || !manager.channels) return;
        S.channelHookSeen = true;
        (S.channelManagers ||= new Map()).set(channelId, manager);
        // Whether this build can do it at all is decided here and not at the click: a release whose SDK
        // predates `enableChannel` gets a menu that says so, instead of a click that goes nowhere.
        const record = manager.channels.get(channelId);
        const query = record && record.query;
        const rec = setChannel(channelId, { supported: Boolean(query && typeof query.enableChannel === 'function') });
        dlog('channel ready', { channelId, supported: rec.supported });
        const launch = launchRecords.get(channelId);
        replayPiRoute(launch?.webview,channelId);
        if (launch?.piConfigs && record?.mcpServers) {
            record.mcpServers = {...launch.piConfigs,...record.mcpServers};
            delete launch.piConfigs;
        }
        if (launch?.identity?.thirdParty && typeof query?.getSettings === 'function') {
            const {profile,model} = launch.identity;
            if (profile && launch.identity.effortLevels?.length !== 0) {
                catalogFor(profile, false, envNameFor(launch.sessionId, launch.webview)).then(result => {
                    if (launchRecords.get(channelId) !== launch || launch.identity.model !== model) return;
                    const row = result.models?.find(item => item.id === model);
                    if (row?.effortLevels) post(launch.webview,{type:'ccx:effortLevels',channelId,profile,model,
                        sessionId:launch.sessionId,levels:row.effortLevels});
                }).catch(() => {});
            }
            Promise.resolve().then(() => query.getSettings()).then(({applied}) => {
                if (launchRecords.get(channelId) !== launch || launch.identity.model !== model || !applied) return;
                post(launch.webview,{type:'ccx:appliedEffort',channelId,profile,model,sessionId:launch.sessionId,
                    applied:{model:applied.model,effort:applied.effort,ultracode:applied.ultracode,ultracodeAvailable:applied.ultracodeAvailable}});
            }).catch(() => {});
        }
        const pending = (rec.pending || []).splice(0);
        if (rec.supported && pending.length) {
            for (const server of pending) {
                // A click remembered before the channel was up left its row saying "starting…" with no
                // request behind it, and startChannel refuses what is already starting; the start below
                // is the first one that actually goes out.
                Object.assign(channelServer(rec, server), { status: 'idle', error: null });
                startChannel(channelId, server);
            }
            return;
        }
    } catch (e) {
        dlog('channel ready failed', e && e.message);
        return;
    }
    broadcast();
}

function startChannel(channelId, server) {
    const rec = (S.channels ||= new Map()).get(channelId);
    if (!rec || typeof server !== 'string' || !server) return;
    const state = channelServer(rec, server);
    if (state.status === 'connecting' || state.status === 'enabled') return;
    let query = null;
    try {
        const manager = (S.channelManagers ||= new Map()).get(channelId);
        const record = manager && manager.channels.get(channelId);
        query = record && record.query;
    } catch {}
    if (!rec.supported || !query || typeof query.enableChannel !== 'function') {
        // Launched and not yet initialized: the click is remembered, and onChannelReady runs it. With no
        // hook in the build at all there is nothing to wait for, and the row says so.
        if (!rec.supported && S.channelHookSeen && !(S.channelManagers ||= new Map()).has(channelId)) {
            (rec.pending ||= []).push(server);
            Object.assign(state, { status: 'connecting', error: null });
        } else {
            Object.assign(state, { status: 'unsupported', error: 'this build of Claude Code has no channel support' });
        }
        broadcast();
        return;
    }
    Object.assign(state, { status: 'connecting', error: null });
    broadcast();
    const candidate = channelCandidates().find((item) => item.server === server);
    const mcpServer = candidate ? candidate.mcpServer : server;
    // Called as methods on the query, never detached: each control request is sent through `this`.
    // A server that failed before its environment was fixed remains behind the CLI's 15-minute failure
    // cache. The same live query can reconnect it; without that, every click can only repeat "not
    // connected" until a new session happens to start after the cache expires.
    Promise.resolve()
        .then(async () => {
            if (typeof query.mcpServerStatus === 'function' && typeof query.reconnectMcpServer === 'function') {
                const servers = await query.mcpServerStatus();
                const current = Array.isArray(servers) ? servers.find((item) => item && item.name === mcpServer) : null;
                // A server the CLI never managed to register is not in the list at all, so an absent
                // entry is a server to reconnect, not one to leave alone — and the reconnect is
                // best-effort either way: the answer that matters is the one enableChannel gives, so a
                // refusal here must not take the click down with it.
                if (!current || current.status !== 'connected') {
                    try {
                        await query.reconnectMcpServer(mcpServer);
                    } catch (e) {
                        dlog('channel reconnect failed', { channelId, mcpServer, error: (e && e.message) || String(e) });
                    }
                }
            }
            await query.enableChannel(mcpServer);
        })
        .then(() => {
            // Looked up again rather than closed over: the answer can arrive after a relaunch has
            // dropped this record, and the state it would write is one nobody is drawing any more.
            const s = channelStateOf(channelId, server);
            if (!s) return;
            Object.assign(s, { status: 'enabled', error: null });
            dlog('channel enabled', { channelId, server, mcpServer });
            broadcast();
        })
        .catch((e) => {
            const s = channelStateOf(channelId, server);
            const message = (e && e.message) || String(e);
            if (!s) return;
            Object.assign(s, { status: 'error', error: message });
            dlog('channel enable failed', { channelId, server, error: message });
            broadcast();
        });
}

function stateFor(sessionId, webview) {
    const viewForEnv = envViewFor(webview);
    const effectiveSessionId = viewForEnv === webview ? sessionId : (viewForEnv?.__ccxSessionId || null);
    const route = routeFor(effectiveSessionId, viewForEnv);
    const active = route.profile || (viewForEnv && S.profileByWebview.has(viewForEnv) ? null : profileFromSettings());
    const health = providerHealth();
    const piHealth = loadPiHealth();
    const sbxSelection = sbxSelectionFor(effectiveSessionId, viewForEnv);
    const env = sbxSelection?.name || HOST_ENV;
    const profileNames = profileNamesForEnv(env);
    // A tab restored straight into a sandbox has not fetched that sandbox's profiles yet: start the
    // read and repaint once they arrive.
    if (env !== HOST_ENV && sbxSelection && !sbxProfileStore(env)) {
        const full = sbxSelection.hostCwd ? sbxSelection : { ...sbxSelection, hostCwd:sbxRoot() };
        void refreshSbxProfiles(full).then(() => refreshSbxPiCatalog(full)).then(broadcast);
    } else if (env !== HOST_ENV && sbxSelection && sbxSelection.piAvailable === true && !S.sbxPiCatalogs?.has(env)) {
        void refreshSbxPiCatalog(sbxSelection.hostCwd ? sbxSelection : { ...sbxSelection, hostCwd:sbxRoot() }).then(broadcast);
    }
    return {
        // A weak id stays on the host. The page adopts whatever arrives here as state.sessionId and
        // hands it straight back on ccx:apply as the id to resume — so a weak one would leave here as
        // a guess and come back as an authoritative `--resume <id>`. It resolves the profile and the
        // models exactly as before; it is only not repeated to the page.
        sessionId: (webview && webview.__ccxSessionWeak ? null : sessionId) || null,
        active,
        // In a sandbox the CLIs that exist are the ones the probe found there; on the host they
        // are the installed ones. The menu reads both to decide what it may offer.
        piAvailable: sbxSelection ? sbxSelection.piAvailable === true : piAvailable(),
        claudeAvailable: sbxSelection ? sbxSelection.claudeAvailable === true : true,
        sbx: sbxStateFor(webview, sbxSelection),
        defaultCli: loadDefaultCli(env) || (env === HOST_ENV ? { cli:'claude' } : null),
        // The profile new tabs fall back to, for the picker's default marker
        defaultProfile: loadDefaultProfile(env),
        // The history list resolves each row's provider from here
        bindings: historyBindings(env),
        piServerNames: launchRecords.get(webview?.__ccxChannelId)?.piServers || [],
        attachmentPrompts: attachmentPrompts(),
        hiddenMessages: hiddenMessagesFor(sessionId),
        // Not about this tab's session — the whole list, since the history list is what reads it
        pinnedSessions: livePinned(),
        historyBeforeCompaction: historyBeforeCompaction(),
        // Drawn on the "Sign in to ChatGPT" row in Settings. `signingIn` is host state, not file
        // state: a flow already running is what the row has to show instead of starting a second one.
        chatgpt: { ...(signin() ? signin().status(DIR) : { loggedIn: false }), signingIn: Boolean(S.chatgptSigningIn) },
        // This tab's plugin channel, or null before a session exists (and on a build the channel hook
        // never reached). The tag on the "Telegram channel" row is drawn from this.
        channel: channelPayload(webview),
        // This window's own client of a channel plugin, when one is running: it is what answers a
        // permission question from the channel, so whether it is up is a fact about the window rather
        // than about any tab.
        relay: (() => {
            const state = relayState();
            return {
                status: state.relay ? state.status : state.status === 'error' ? 'error' : 'off',
                server: state.server,
                chatId: state.chatId,
                target: loadRelayTarget(),
                targets: relayTargets(),
                pending: state.pending ? state.pending.size : 0,
                error: state.error,
            };
        })(),
        models: isPi(active) ? {opus:route.model} : active && active !== 'claude' ? modelsOf(active) : null,
        modelPreferences: modelPreferences.get(active || 'claude', env),
        sessionModel: route.model || (effectiveSessionId ? modelPreferences.getSession(effectiveSessionId, active || 'claude', env) : null),
        // `now` rather than a per-row Date.now(): every age in the panel is then measured from the
        // same instant, so two rows probed together never read as a minute apart.
        now: Date.now(),
        profiles: profileNames.map((name) => {
            const envVars = profileEnvFor(env, name);
            return {
                name,
                model: modelOf(envVars),
                baseUrl: envVars.ANTHROPIC_BASE_URL || '',
                endpoint: endpointOf(name, envVars),
                health: healthFor(name, health),
            };
        }).concat(piCatalogForEnv(env, sbxSelection).map(({provider,models}) => {
            const name = 'pi:' + provider;
            const h = env === HOST_ENV ? piHealth[provider] : null;
            return {name, model:modelPreferences.get(name, env).defaultModel || models[0], endpoint:'Pi CLI',
                health:h ? {ok:h.ok,at:h.at,message:h.note} : null};
        })),
    };
}

const PI_PROVIDER_HOMES = {
    anthropic: 'https://www.anthropic.com/',
    openai: 'https://openai.com/',
    openrouter: 'https://openrouter.ai/',
    deepseek: 'https://www.deepseek.com/',
    zai: 'https://z.ai/',
    xai: 'https://x.ai/',
    google: 'https://ai.google.dev/',
    gemini: 'https://gemini.google.com/',
    groq: 'https://groq.com/',
    mistral: 'https://mistral.ai/',
    cerebras: 'https://www.cerebras.ai/',
    together: 'https://www.together.ai/',
};

function piModelsConfig() {
    const p = path.join(os.homedir(), '.pi', 'agent', 'models.json');
    try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function providerHomeUrl(baseUrl, fallback) {
    if (typeof baseUrl === 'string' && baseUrl) {
        try {
            const u = new URL(baseUrl);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback || null;
            if (['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(u.hostname)) return fallback || null;
            return u.origin + '/';
        } catch {}
    }
    return fallback || null;
}

function claudeProfileHomeUrl(name) {
    const base = profileEnv(name).ANTHROPIC_BASE_URL;
    if (base) return providerHomeUrl(base, null);
    return 'https://www.anthropic.com/';
}

function piProviderHomeUrl(provider) {
    const cfg = piModelsConfig();
    const custom = cfg && cfg.providers && cfg.providers[provider];
    if (custom && custom.baseUrl) {
        const home = providerHomeUrl(custom.baseUrl, null);
        if (home) return home;
    }
    if (PI_PROVIDER_HOMES[provider]) return PI_PROVIDER_HOMES[provider];
    if (provider.includes('openrouter')) return PI_PROVIDER_HOMES.openrouter;
    if (provider.includes('deepseek')) return PI_PROVIDER_HOMES.deepseek;
    if (provider.includes('zai')) return PI_PROVIDER_HOMES.zai;
    return null;
}

function faviconDir() { return path.join(ICONS_DIR, 'favicons'); }
function faviconKeyFile(key) {
    const hash = crypto.createHash('sha256').update(key).digest('hex');
    for (const ext of ['png', 'svg', 'ico', 'jpg', 'webp']) {
        const f = path.join(faviconDir(), `${hash}.${ext}`);
        if (fs.existsSync(f)) return f;
    }
    return null;
}
function iconExtForBuffer(buf, contentType) {
    const head = buf.subarray(0, 12).toString('latin1').toLowerCase();
    if (head.startsWith('\x89png') || (contentType || '').includes('png')) return 'png';
    if ((contentType || '').includes('svg') || head.includes('<svg')) return 'svg';
    if (head.startsWith('\x00\x00\x01\x00') || (contentType || '').includes('icon')) return 'ico';
    if (head.startsWith('\xff\xd8') || (contentType || '').includes('jpeg')) return 'jpg';
    if (head.includes('webp') || (contentType || '').includes('webp')) return 'webp';
    return null;
}
function startFaviconFetch(key, homeUrl) {
    const fetches = (S.faviconFetches ||= new Map());
    if (!homeUrl || fetches.has(key) || typeof fetch !== 'function') return;
    if (faviconKeyFile(key)) return;
    fetches.set(key, true);
    (async () => {
        try {
            const base = new URL(homeUrl);
            let iconUrls = [];
            try {
                const page = await fetch(base.href, {redirect: 'follow', signal: AbortSignal.timeout(6000), headers: {'user-agent': 'Mozilla/5.0 VannevarCode'}});
                if (page.ok) {
                    const html = (await page.text()).slice(0, 400000);
                    const linkTags = html.match(/<link\b[^>]*>/gi) || [];
                    for (const tag of linkTags) {
                        const rel = (tag.match(/\brel\s*=\s*["']?([^"'>\s]+)/i) || [])[1] || '';
                        const href = (tag.match(/\bhref\s*=\s*["']?([^"'>\s]+)/i) || [])[1] || '';
                        if (!href || !/icon/i.test(rel)) continue;
                        try { iconUrls.push(new URL(href, base).href); } catch {}
                    }
                }
            } catch {}
            iconUrls.push(new URL('/favicon.ico', base).href);
            let saved = null;
            for (const iconUrl of [...new Set(iconUrls)].slice(0, 5)) {
                try {
                    const res = await fetch(iconUrl, {redirect: 'follow', signal: AbortSignal.timeout(6000), headers: {'user-agent': 'Mozilla/5.0 VannevarCode'}});
                    if (!res.ok) continue;
                    const buf = Buffer.from(await res.arrayBuffer());
                    if (!buf.length || buf.length > MAX_ICON_BYTES) continue;
                    const ext = iconExtForBuffer(buf, res.headers.get('content-type') || '');
                    if (!ext) continue;
                    fs.mkdirSync(faviconDir(), {recursive: true});
                    const hash = crypto.createHash('sha256').update(key).digest('hex');
                    const file = path.join(faviconDir(), `${hash}.${ext}`);
                    fs.writeFileSync(file, buf);
                    saved = file;
                    break;
                } catch {}
            }
            if (saved) {
                (S.iconUris ||= new Map()).delete(saved);
                broadcast();
            }
        } catch {}
        finally { fetches.delete(key); }
    })();
}
function faviconFor(key, homeUrl) {
    const hit = faviconKeyFile(key);
    if (hit) return hit;
    startFaviconFetch(key, homeUrl);
    return null;
}
function piExplicitIconFile(provider) {
    for (const ext of ICON_EXTENSIONS) {
        const file = path.join(ICONS_DIR, 'pi', `${provider}.${ext}`);
        if (fs.existsSync(file)) return file;
    }
    return null;
}
function iconForPiProvider(provider) {
    const own = piExplicitIconFile(provider);
    if (own) return own;
    const fav = faviconFor(`pi:${provider}`, piProviderHomeUrl(provider));
    if (fav) return fav;
    return generatedIcon('pi-' + provider) || defaultIcon();
}

// Profile icon lives next to the profile itself: ~/.claude/profiles/<name>.png|svg
function profileIconFile(name) {
    for (const ext of ICON_EXTENSIONS) {
        const file = path.join(PROFILES_DIR, `${name}.${ext}`);
        if (fs.existsSync(file)) return file;
    }
    return null;
}

function hue(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
    return h;
}

function generatedIcon(name) {
    const color = `hsl(${hue(name)} 65% 52%)`;
    const letter = name[0].toUpperCase();
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
        `<circle cx="8" cy="8" r="7" fill="${color}"/>` +
        `<text x="8" y="11.5" font-family="Segoe UI, sans-serif" font-size="9" font-weight="600" ` +
        `text-anchor="middle" fill="#fff">${letter}</text></svg>`;
    const out = path.join(ICONS_DIR, 'generated', `${name}.svg`);
    try {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        if (!fs.existsSync(out) || fs.readFileSync(out, 'utf8') !== svg) fs.writeFileSync(out, svg, 'utf8');
        return out;
    } catch {
        return null;
    }
}

function iconForProfile(name) {
    if (!name) return defaultIcon();
    const own = profileIconFile(name);
    if (own) return own;
    const home = claudeProfileHomeUrl(name);
    const fav = faviconFor(`claude:${name}`, home);
    if (fav) return fav;
    return generatedIcon(name) || defaultIcon();
}

function brandIconFor(panel) {
    const sessionId = panel && S.activeSessionByPanel ? S.activeSessionByPanel.get(panel) : null;
    const profile = panelProfile(panel);
    if (isPi(profile)) return iconForPiProvider(profile.slice(3));
    if (!profile || profile === BUILTIN_PROFILE) return null;
    const icon = iconForProfile(profile);
    return icon && icon !== defaultIcon() ? icon : null;
}

// Which of the three stock logos the extension is trying to install, if any
function stockLogoState(value) {
    const uri = value && (value.fsPath || value.path || value.light?.fsPath || value.light?.path);
    if (typeof uri !== 'string') return null;
    const file = path.basename(uri).toLowerCase();
    for (const [state, name] of Object.entries(STOCK_LOGO)) if (file === name) return state;
    return null;
}

const BADGE_COLOR = { done: '#D97757', pending: '#3B82F6' };
const MIME = { '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg' };

// A stock indicator icon is the logo with a hole punched in the corner and a dot dropped into it.
// Repeat that geometry over the profile icon, otherwise indication simply replaces the brand.
function badgedIcon(src, state) {
    const color = BADGE_COLOR[state];
    if (!color) return src;
    const cache = (S.badges ||= new Map());
    const key = `${src}|${state}`;
    try {
        const { mtimeMs, size } = fs.statSync(src);
        const hit = cache.get(key);
        if (hit && hit.mtimeMs === mtimeMs && hit.size === size && fs.existsSync(hit.out)) return hit.out;

        const ext = path.extname(src).toLowerCase();
        const data = `data:${MIME[ext] || 'image/png'};base64,${fs.readFileSync(src).toString('base64')}`;
        const svg =
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="1em" height="1em">` +
            `<defs><mask id="ccx-badge"><rect width="24" height="24" fill="white"/>` +
            `<circle cx="19.5" cy="4.5" r="6.5" fill="black"/></mask></defs>` +
            `<image href="${data}" x="0" y="0" width="24" height="24" mask="url(#ccx-badge)"/>` +
            `<circle cx="19.5" cy="4.5" r="4.5" fill="${color}"/></svg>`;
        const out = path.join(ICONS_DIR, 'badged', `${path.basename(src, ext)}-${state}.svg`);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        let current = null;
        try {
            current = fs.readFileSync(out, 'utf8');
        } catch {}
        if (current !== svg) fs.writeFileSync(out, svg, 'utf8');
        cache.set(key, { mtimeMs, size, out });
        return out;
    } catch {
        return src;
    }
}

// The webview cannot reference ~/.claude/profiles by URI — localResourceRoots covers only the
// extension's own webview/ and resources/ — so the bytes travel inside the message instead.
// The webview CSP lists data: in img-src, which is what makes this work at all.
function iconDataUri(file) {
    if (!file) return null;
    // Cached on S, not in a module const: the injected require() drops this module from the cache every call
    const cache = (S.iconUris ||= new Map());
    try {
        const { mtimeMs, size } = fs.statSync(file);
        if (size > MAX_ICON_BYTES) return null;
        const hit = cache.get(file);
        if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.uri;
        const ext = path.extname(file).toLowerCase();
        const uri = `data:${MIME[ext] || 'image/png'};base64,${fs.readFileSync(file).toString('base64')}`;
        cache.set(file, { mtimeMs, size, uri });
        return uri;
    } catch {
        return null;
    }
}

// { profileName: dataUri } — the same resolution order as the tab icon, without the state badge:
// the history list wants the plain brand mark, not a pending/done indicator
function profileIcons() {
    const out = {};
    for (const name of listProfiles()) {
        if (name === BUILTIN_PROFILE) continue;
        try {
            const uri = iconDataUri(iconForProfile(name));
            if (uri) out[name] = uri;
        } catch {}
    }
    for (const entry of piCatalog()) {
        try {
            const uri = iconDataUri(iconForPiProvider(entry.provider));
            if (uri) out['pi:' + entry.provider] = uri;
        } catch {}
    }
    return out;
}

function iconProgress(panel) {
    if (!isProgressEnabled() || !progress.broker) return null;
    const sessionId = panel.webview && panel.webview.__ccxSessionId;
    const root = sessionProjections.get(sessionId)?.root;
    if (!root || !['starting', 'running', 'cancelling'].includes(root.state)) return null;
    try {
        const reported = progress.broker.snapshot(sessionId).root;
        const semantic = reported && reported.rootId === root.rootId && reported.semantic;
        if (!semantic || !Number.isInteger(semantic.done) || !Number.isInteger(semantic.total)
            || semantic.total <= 0 || semantic.done < 0 || semantic.done > semantic.total) return null;
        return Math.round(16 * semantic.done / semantic.total);
    } catch { return null; }
}

function progressIcon(src, pixels) {
    if (!src || pixels === null) return src;
    const cache = (S.progressIcons ||= new Map());
    try {
        const stat = fs.statSync(src);
        if (stat.size > MAX_ICON_BYTES) return src;
        const key = `${src}|${pixels}`;
        const hit = cache.get(key);
        if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size && fs.existsSync(hit.out)) return hit.out;
        const data = iconDataUri(src);
        if (!data) return src;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" data-ccx-progress="${pixels}">`
            + `<image href="${data}" width="24" height="20"/>`
            + '<rect x="3" y="20" width="18" height="4" rx="1" fill="#f5f5f5"/>'
            + '<rect x="4" y="21" width="16" height="2" fill="#303030"/>'
            + (pixels ? `<rect x="4" y="21" width="${pixels}" height="2" fill="#65b9f3"/>` : '') + '</svg>';
        const parent = path.join(ICONS_DIR, 'progress');
        const dir = path.join(parent, String(process.pid));
        fs.mkdirSync(dir, { recursive: true });
        if (!S.progressIconDirectoriesChecked) {
            S.progressIconDirectoriesChecked = true;
            for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
                if (!entry.isDirectory() || !/^[1-9]\d*$/.test(entry.name) || entry.name === String(process.pid)) continue;
                try { process.kill(Number(entry.name), 0); continue; }
                catch (error) { if (error.code !== 'ESRCH') continue; }
                const stale = path.join(parent, entry.name);
                try {
                    for (const file of fs.readdirSync(stale, { withFileTypes: true })) {
                        if (file.isFile() && /^[a-f0-9]{24}\.svg$/.test(file.name)) fs.unlinkSync(path.join(stale, file.name));
                    }
                    if (!fs.readdirSync(stale).length) fs.rmdirSync(stale);
                } catch {}
            }
        }
        const digest = crypto.createHash('sha256').update(key).update(svg).digest('hex').slice(0, 24);
        const out = path.join(dir, `${digest}.svg`);
        if (!fs.existsSync(out)) fs.writeFileSync(out, svg, 'utf8');
        if (hit) cache.delete(key);
        cache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, out });
        const displayed = new Set();
        for (const panel of S.panels.keys()) {
            const icon = panel.iconPath;
            for (const uri of [icon, icon && icon.light, icon && icon.dark]) {
                if (uri && uri.fsPath) displayed.add(uri.fsPath);
            }
        }
        for (const [cachedKey, entry] of cache) {
            if (cache.size <= Math.max(128, displayed.size + 1)) break;
            if (entry.out !== out && !displayed.has(entry.out)) cache.delete(cachedKey);
        }
        // Each extension host owns its directory; never prune another live window's files.
        const files = fs.readdirSync(dir).filter((name) => /^[a-f0-9]{24}\.svg$/.test(name));
        const limit = Math.max(128, displayed.size + 1);
        if (files.length > limit) {
            const retained = new Set([...cache.values()].map((entry) => entry.out));
            const oldest = files.map((name) => ({ file: path.join(dir, name), time: fs.statSync(path.join(dir, name)).mtimeMs }))
                .sort((a, b) => a.time - b.time);
            let excess = files.length - limit;
            for (const entry of oldest) {
                if (excess <= 0) break;
                if (entry.file === out || displayed.has(entry.file) || retained.has(entry.file)) continue;
                fs.unlinkSync(entry.file);
                excess--;
            }
        }
        return out;
    } catch { return src; }
}

function tabSafeIcon(file) {
    if (!file) return file;
    const ext = path.extname(file).toLowerCase();
    if (ext === '.svg' || ext === '.png') return file;
    const data = iconDataUri(file);
    if (!data) return file;
    try {
        const hash = crypto.createHash('sha256').update(data).digest('hex');
        const out = path.join(ICONS_DIR, 'tab', `${hash}.svg`);
        fs.mkdirSync(path.dirname(out), {recursive: true});
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><image href="${data}" width="16" height="16"/></svg>`;
        if (!fs.existsSync(out) || fs.readFileSync(out, 'utf8') !== svg) fs.writeFileSync(out, svg, 'utf8');
        return out;
    } catch { return file; }
}

function iconFor(panel, state) {
    const brand = brandIconFor(panel);
    const base = brand ? badgedIcon(brand, state) : defaultIcon(state) || defaultIcon();
    return tabSafeIcon(progressIcon(base, iconProgress(panel)));
}

function hookIcon(panel) {
    if (panel.__ccxIconHooked) return;
    const proto = Object.getPrototypeOf(panel);
    const d =
        Object.getOwnPropertyDescriptor(panel, 'iconPath') || (proto && Object.getOwnPropertyDescriptor(proto, 'iconPath'));
    if (!d || !d.set || !d.get) return;
    panel.__ccxIconHooked = true;
    Object.defineProperty(panel, 'iconPath', {
        configurable: true,
        enumerable: d.enumerable,
        get() {
            return d.get.call(panel);
        },
        set(value) {
            const detected = stockLogoState(value);
            const state = detected || panel.__ccxIconState || 'idle';
            if (detected) panel.__ccxIconState = detected;
            const icon = iconFor(panel, state);
            if (!icon) return d.set.call(panel, value);
            const uri = vscode.Uri.file(icon);
            d.set.call(panel, { light: uri, dark: uri });
        },
    });
}

function decorate(panel) {
    hookIcon(panel);
    try {
        const uri = vscode.Uri.file(iconFor(panel, panel.__ccxIconState || 'idle'));
        panel.iconPath = { light: uri, dark: uri };
    } catch {}
}

function post(webview, message) {
    try {
        Promise.resolve(webview.postMessage(message)).catch(() => S.webviews.delete(webview));
    } catch {
        S.webviews.delete(webview);
    }
}

// A session with no binding ran on whatever settings.json said at the time, so the row falls back to the
// profile that matches settings.json now — for an untouched install that is the Anthropic subscription and
// the stock mark. Where settings.json points somewhere no profile describes, we genuinely do not know.
function fallbackIcon(icons) {
    const defaultPi = defaultPiSelection();
    if (defaultPi && icons['pi:' + defaultPi.provider]) return {name: 'pi:' + defaultPi.provider, uri: icons['pi:' + defaultPi.provider]};
    // A session with no binding of its own ran on the default provider now that one is set, so the row
    // shows that mark; without one it falls back to the profile settings.json points at, as before.
    const name = loadDefaultProfile() || profileFromSettings();
    if (name) return icons[name] ? { name, uri: icons[name] } : null;
    if (currentEnv().ANTHROPIC_BASE_URL) return null;
    const uri = iconDataUri(defaultIcon());
    return uri ? { name: 'claude', uri } : null;
}

// Tens of kilobytes of base64. Sent once per webview and again only when the icon set actually
// changes — deliberately not folded into ccx:state, which is re-posted on every binding write
function postIcons(webview) {
    try {
        const icons = profileIcons();
        const fallback = fallbackIcon(icons);
        const stamp =
            Object.keys(icons)
                .map((n) => `${n}:${icons[n].length}`)
                .join(',') + `|${fallback ? `${fallback.name}:${fallback.uri.length}` : ''}`;
        if (webview.__ccxIconStamp === stamp) return;
        webview.__ccxIconStamp = stamp;
        post(webview, { type: 'ccx:icons', icons, fallback });
    } catch {}
}

function broadcast() {
    for (const panel of S.panels.keys()) decorate(panel);
    for (const w of S.webviews) {
        postIcons(w);
        const sessionId = w.__ccxSessionId || null;
        post(w, { type: 'ccx:state', ...stateFor(sessionId, w) });
    }
}

// Returns the watcher: without it the caller's `if (!S.xWatcher)` guard never latches and every
// attach installs another fs.watch on the same directory
function watchFile(file, onChange) {
    if (!fs.existsSync(path.dirname(file))) return null;
    let timer = null;
    try {
        return fs.watch(path.dirname(file), {persistent:false}, (_e, name) => {
            if (name && path.basename(file) !== name) return;
            clearTimeout(timer);
            timer = setTimeout(onChange, 200);
        });
    } catch {
        return null;
    }
}

function watchDir(dir, onChange, delay = 200) {
    if (!fs.existsSync(dir)) return null;
    let timer = null;
    try {
        return fs.watch(dir, () => {
            clearTimeout(timer);
            timer = setTimeout(onChange, delay);
        });
    } catch {
        return null;
    }
}

const PATCHER = path.join(DIR, 'apply-patch.mjs');
// A folder still being unpacked reads exactly like one whose signatures moved, so a failure is retried
// a couple of times before it is reported
const REPATCH_TRIES = 3;

function offerReload(message) {
    try {
        vscode.window.showInformationMessage(message, 'Reload Window').then((choice) => {
            if (choice === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
        });
    } catch {}
}

// Matching signatures are not a promise that the code around them still means the same thing — most of
// them match the *shape* of an assignment, and a release can move what is being assigned without moving
// the shape. A hand-run patch prints the version mismatch for someone who is reading; an automatic one
// has no reader, so the notification is the only place the mismatch can surface.
function reloadMessage(out) {
    const [, installed, verified] = out.match(/^ccx-unverified: (\S+) (\S+)$/m) || [];
    if (!installed) return 'Vannevar: Claude Code was updated — the patch has been re-applied.';
    return (
        `Vannevar: the patch was re-applied on Claude Code ${installed}, which is newer than the ` +
        `${verified} it was verified against. It went on cleanly, but nothing has checked this release.`
    );
}

function versionOfDir(dir) {
    return (path.basename(dir).match(/(\d+\.\d+\.\d+)/) || [])[1] || null;
}

// The fix for a patch that no longer fits arrives as an extension update, so the two things worth
// offering are the updater and the log. "Check for Updates" is the stock command — on a machine where
// the marketplace copy is installed it is the whole remedy, and on one running a .vsix by hand it is a
// no-op that costs a click.
function showUpdateProblem(message) {
    try {
        vscode.window.showWarningMessage(message, 'Check for Updates', 'Show log').then((choice) => {
            if (choice === 'Check for Updates')
                vscode.commands.executeCommand('workbench.extensions.action.checkForUpdates');
            if (choice === 'Show log') vscode.window.showTextDocument(vscode.Uri.file(LOG_FILE));
        });
    } catch {}
}

// --- a Vannevar Code update that landed with the Claude Code one ----------------------------------
//
// The runtime under ~/.claude/vannevar is a copy, taken by extension.js at activation. On the day a
// Claude Code release moves a signature, both folders appear within minutes of each other: VS Code
// installs the new Claude Code and the new Vannevar Code that knows it. The copy in this window is the
// old one, and sending it at the new bundle would fail on signatures that the version sitting on disk
// beside it already handles — one false warning, then a reload, then a second reload once the fresh
// copy patches for real.
//
// So the newest extension folder is consulted first, and its runtime/ replaces the copy before the
// patcher runs. Nothing is downloaded here: those files were installed by the VS Code updater, which is
// the same trust path as the code running this line.
const SELF_ID = 'beatlejute.vannevarcode';

function semver(text) {
    const m = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [+m[1], +m[2], +m[3]] : null;
}

function newer(a, b) {
    const [x, y] = [semver(a), semver(b)];
    if (!x) return false;
    if (!y) return true;
    return (x[0] - y[0] || x[1] - y[1] || x[2] - y[2]) > 0;
}

function newestSelfDir() {
    const root = extensionsRoot();
    try {
        let obsolete = {};
        try {
            obsolete = JSON.parse(fs.readFileSync(path.join(root, '.obsolete'), 'utf8')) || {};
        } catch {}
        const dirs = fs
            .readdirSync(root)
            .filter((d) => d.toLowerCase().startsWith(`${SELF_ID}-`) && !obsolete[d] && semver(d))
            .sort((a, b) => {
                const [x, y] = [semver(a), semver(b)];
                return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
            });
        return dirs.length ? path.join(root, dirs.at(-1)) : null;
    } catch {
        return null;
    }
}

// Returns the version it installed, or null when the copy on disk is already current
function syncRuntimeFromNewestExtension(claudeDir) {
    const dir = newestSelfDir();
    if (!dir) return null;
    const source = path.join(dir, 'runtime');
    if (!fs.existsSync(source)) return null;

    let pkg = null;
    try {
        pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch {
        return null;
    }
    const installed = pkg.version;
    const running = readJson(STAMP_FILE)?.version || null;
    const sameBytes = (a, b) => {
        try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; }
    };
    const written = [];
    try {
        const walk = (from, to) => {
            for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
                const src = path.join(from, entry.name);
                const dst = path.join(to, entry.name);
                let stat = fs.statSync(dst, { throwIfNoEntry: false });
                if (entry.isDirectory()) {
                    if (stat && !stat.isDirectory()) { fs.rmSync(dst, { recursive: true, force: true }); stat = undefined; }
                    if (!stat) fs.mkdirSync(dst, { recursive: true });
                    walk(src, dst); continue;
                }
                if (stat && stat.isDirectory()) fs.rmSync(dst, { recursive: true, force: true });
                else if (stat && sameBytes(src, dst)) continue;
                fs.rmSync(dst, { recursive: true, force: true });
                fs.cpSync(src, dst, { recursive: false, force: true });
                written.push(path.relative(source, src).split(path.sep).join('/'));
            }
        };
        walk(source, DIR);
        if (written.length || installed !== running) {
            writeJson(STAMP_FILE, {
                version: installed,
                verifiedAgainst: Array.isArray(pkg.verifiedAgainst) ? pkg.verifiedAgainst : [],
                extensionPath: claudeDir,
            });
        }
        if (written.length) dlog('runtime sync from newest extension written', { files: written.length, version: installed, filesWritten: written.slice(0, 10) });
    } catch (e) {
        dlog('runtime sync from newest extension failed', { error: String(e && e.message) });
        return null;
    }
    dlog('runtime sync from newest extension', { installed, running, written: written.length });
    return installed;
}

// A Claude Code update installs a new folder beside the running one, and the patch lives inside the
// folder it replaces — so every update throws it away. This window keeps running the old, patched
// bundle until it reloads, and that is the only stretch of time in which anything of Vannevar is
// alive to notice: the window that comes up afterwards loads a clean bundle, which never requires this
// file. Patching the new folder now means the reload VS Code is about to ask for comes up patched, with
// no second reload and nothing to run by hand. The case this cannot reach — an update applied while VS
// Code was closed — is what extension.js covers on the next activation.
//
// process.execPath is Code.exe in the extension host; ELECTRON_RUN_AS_NODE turns it back into node, the
// same way the proxy is spawned.
function repatchAfterUpdate() {
    const tries = (S.repatchTries ||= new Map());
    if (S.repatching || !fs.existsSync(PATCHER)) return;

    let running = null;
    try {
        running = vscode.extensions.getExtension('anthropic.claude-code')?.extensionPath || null;
    } catch {}
    const newest = newestExtensionDir();
    if (!running || !newest || path.resolve(newest) === path.resolve(running)) return;

    // Every write anywhere under ~/.vscode/extensions wakes the watcher, so a folder already settled —
    // patched, or refused because its signatures moved — must not be spawned against again
    const attempt = tries.get(newest) || 0;
    if (attempt >= REPATCH_TRIES) return;
    tries.set(newest, attempt + 1);
    S.repatching = true;

    // Before the frozen copy is sent at the new bundle: if a newer Vannevar Code was installed beside
    // it, that one's runtime replaces this copy, patcher included. See above for why the two updates
    // arrive together.
    syncRuntimeFromNewestExtension(newest);

    let out = '';
    const settle = (code) => {
        S.repatching = false;
        dlog('repatch', { dir: path.basename(newest), code, out: out.trim() });
        if (code === 0) {
            tries.set(newest, REPATCH_TRIES);
            if (out.includes('ccx-result: patched')) offerReload(reloadMessage(out));
            return;
        }
        if (attempt + 1 < REPATCH_TRIES) return void setTimeout(repatchAfterUpdate, 15000);
        // The patcher never writes when a signature no longer matches, so the new bundle is intact and
        // clean: Claude Code works, Vannevar is off until a release with new signatures is installed.
        const version = versionOfDir(newest) || 'as installed';
        showUpdateProblem(
            `Vannevar: the patch does not fit Claude Code ${version} — its signatures moved, so it ` +
                'was not applied. Claude Code itself is untouched and working.',
        );
    };

    try {
        const child = spawn(process.execPath, [PATCHER, '--if-needed', `--dir=${newest}`], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            windowsHide: true,
        });
        child.stdout.on('data', (b) => (out += b));
        child.stderr.on('data', (b) => (out += b));
        child.on('error', (e) => {
            out += `\n${e.message}`;
            settle(1);
        });
        child.on('close', settle);
    } catch (e) {
        out += `\n${e.message}`;
        settle(1);
    }
}

// Installed from attachWebview, not only from attachPanel: the session list is a sidebar webview
// with no panel of its own, and it still has to see bindings.json change to repaint its icons
function ensureWatchers() {
    if (!S.agentRunsWatcher) {
        try {
            fs.mkdirSync(AGENT_RUNS_DIR, { recursive: true });
        } catch {}
        S.agentRunsWatcher = watchDir(AGENT_RUNS_DIR, wakeAgentRuns);
    }
    if (!S.settingsWatcher) S.settingsWatcher = watchFile(SETTINGS_FILE, broadcast);
    if (!S.bindingsWatcher) S.bindingsWatcher = watchFile(BINDINGS_FILE, broadcast);
    if (!S.cliWatcher) S.cliWatcher = watchFile(DEFAULT_CLI_FILE, broadcast);
    if (!S.piBindingsWatcher) S.piBindingsWatcher = watchFile(PI_BINDINGS_FILE, broadcast);
    if (!S.modelWatcher) S.modelWatcher = watchFile(path.join(DIR, 'model-preferences.json'), broadcast);
    if (!S.defaultWatcher) S.defaultWatcher = watchFile(DEFAULT_PROFILE_FILE, broadcast);
    if (!S.profilesWatcher) S.profilesWatcher = watchDir(PROFILES_DIR, broadcast);
    // Written by a different process — the MCP server, from whichever run happens to probe next — so
    // the panel only ever learns a provider went down by watching the file it lands in.
    if (!S.healthWatcher) S.healthWatcher = watchFile(HEALTH_FILE, broadcast);
    if (!S.piHealthWatcher) S.piHealthWatcher = watchFile(PI_HEALTH_FILE, broadcast);
    if (!S.extensionsWatcher) {
        // An extension install writes a whole tree and then renames it into place, so the burst is long
        // — 200 ms would spawn the patcher at a half-written folder
        S.extensionsWatcher = watchDir(extensionsRoot(), repatchAfterUpdate, 3000);
        // The update may already have landed before this tab was opened, and that write is gone
        repatchAfterUpdate();
    }
    // Watch vannevar progress settings
    if (!S.progressSettingsWatcher) {
        try {
            S.progressSettingsWatcher = vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration('vannevar.progress.enabled')) {
                    checkProgressEnabled();
                }
            });
        } catch {}
    }
    // Check emergency disable env var at startup
    checkEmergencyDisable();
}

function checkProgressEnabled() {
    const wasDisabled = progress.disableLatched;
    if (!progressAvailable() || !wasDisabled) return;
    for (const webview of S.webviews) {
        const sessionId = webview.__ccxSessionId;
        if (!sessionId) continue;
        issueSessionCapability(sessionId, webview);
        beginRuntimeTransport(webview, sessionId);
    }
}

function checkEmergencyDisable() {
    progressAvailable();
}

function getChannelsPreference() {
    // vannevar.progress.channels sticky preference
    try {
        const explicitChannels = vscode.workspace.getConfiguration('vannevar').get('progress.channels');
        const channelsExplicit = explicitChannels === false ? false : true;
        return { channelsPreference: explicitChannels, channelsExplicit, explicitChannels };
    } catch (e) { return { channelsPreference: true, channelsExplicit: true, explicitChannels: true }; }
}

function progressDisabled() {
    try { return vscode.workspace.getConfiguration('vannevar').get('progress.enabled', true) === false; }
    catch (e) { return false; }
}

// VS Code flags a panel disposed before it fires onDidDispose, and from that moment every getter on
// ExtHostWebviewPanel throws "Webview is disposed" — including `panel.webview`. Reading the webview
// through this is what keeps one closed tab from taking down every caller that walks the panel list.
function readPanelWebview(panel) {
    try { return panel.webview; } catch { return null; }
}

function panelFor(webview) {
    for (const p of S.panels.keys()) {
        const view = readPanelWebview(p);
        if (!view) {
            dropPanel(p);
            continue;
        }
        if (view === webview) return p;
    }
    return null;
}

// The panel list outlives a copy of this module, so a panel whose dispose handler died partway can
// still be sitting in it. Dropping it also gives back the capabilities issued to its tab: they can
// never be used again, and leaving them registered is what used to silence the window's telemetry.
function dropPanel(panel) {
    const stale = S.panels.get(panel);
    S.panels.delete(panel);
    S.activeSessionByPanel.delete(panel);
    if (stale && stale !== true) {
        for (const [sessionId, entry] of sessionCapabilities) {
            if (entry.webview === stale) revokeSessionCapability(sessionId);
        }
    }
}

// Any property read on a disposed ExtHostWebview throws, so touching one is the only liveness probe
// available on this side of the editor.
function webviewAlive(webview) {
    if (!webview) return false;
    try { void webview.options; return true; } catch { return false; }
}

// `weak` marks an id lifted out of a request envelope rather than out of this tab's own channel.
// Those ids are not reliably the active session, so they may only fill a gap — never overwrite an id
// the channel gave us, and never create a binding. Getting that wrong writes a profile against a
// session the user never switched, and the wrong provider then sticks to it.
function noteSessionId(webview, sessionId, weak = false) {
    if (!sessionId || (webview.__ccxSessionId === sessionId && (weak || !webview.__ccxSessionWeak))) return;
    if (weak && webview.__ccxSessionId) return;
    webview.__ccxSessionId = sessionId;
    // A cache tier belongs to one conversation. The next cached response establishes it again; carrying
    // it across a tab changing sessions would schedule /compact against the wrong transcript.
    delete webview.__ccxPromptCacheTier;
    // Remembered so a later ccx:apply does not bind against an id only a weak source ever confirmed
    webview.__ccxSessionWeak = weak;
    if (!weak) {
        bindTab(webview, sessionId);
        // A sandbox picked before the first turn has no session record to bind to yet; the id the
        // CLI reports is the moment the choice becomes a durable per-session record.
        const liveSbx = sbxController.selection(webview);
        if (liveSbx) saveSbxBinding(sessionId, liveSbx);
    }
    const panel = panelFor(webview);
    if (panel) {
        S.activeSessionByPanel.set(panel, sessionId);
        decorate(panel);
    }
    post(webview, { type: 'ccx:state', ...stateFor(sessionId, webview) });
}

// Where a turn's usage sits depends on the shape the CLI streams. The assistant message carries it in
// full and is the one this channel actually sees; `message_delta` arrives only as a partial-message
// event, and as a bare SDK type it belongs to the SDK's own SSE accumulator *inside* extension.js,
// which never reaches a webview. Reading that bare type was the whole reason the first version of
// auto-compaction never fired once — the branch matched nothing, silently.
function sdkUsage(sdk) {
    if (sdk.type === 'assistant') return (sdk.message && sdk.message.usage) || null;
    if (sdk.type === 'stream_event') return (sdk.event && sdk.event.usage) || null;
    if (sdk.type === 'message_delta') return sdk.usage || null;
    return null;
}

// The lifetime of a non-Anthropic prefix cache, as the profile declares it. No provider puts an
// expiry in a response, so a backend that is not the Anthropic API leaves the page with a hit and no
// deadline; `cache: { ttlMinutes }` is the operator's reading of the provider's documentation, and
// the page is handed it as its own kind of signal so the two can never be confused downstream.
// Read per hit rather than cached: a profile edited mid-session applies on the next turn, which is
// the rule the rest of this file follows, and one small read per assistant turn is not worth a
// watcher of its own.
function declaredCacheTtl(name) {
    if (!name || isPi(name)) return 0;
    const raw = readJson(path.join(PROFILES_DIR, name + '.json'));
    const c = raw && raw.cache;
    const ttl = c && Number(c.ttlMinutes);
    return Number.isFinite(ttl) && ttl > 0 ? ttl : 0;
}

function interceptOutgoing(webview) {
    if (webview.__ccxPatched) return;
    webview.__ccxPatched = true;
    const original = webview.postMessage.bind(webview);
    webview.postMessage = (msg) => {
        try {
            const envelope = msg && msg.type === 'from-extension' ? msg.message : null;
            const sdk = envelope && envelope.type === 'io_message' ? envelope.message : null;
            if (sdk && sdk.type === 'system' && sdk.subtype === 'init' && sdk.session_id)
                noteSessionId(webview, sdk.session_id);
            // A turn's usage carries the cache_creation split the page's own TTL indicator reads, and
            // only a turn that *wrote* cache names a tier: a turn that merely read one reports the
            // split as zeros, which means "no write this time", not "no longer 1h". The stock helper
            // says the same by returning undefined there and falling back to the ttl it already had.
            // So the tier is remembered, and every cached turn — read or write — moves the anchor,
            // since a read renews the lifetime just as a write establishes it.
            const usage = sdk && sdkUsage(sdk);
            if (usage) {
                const cc = usage.cache_creation;
                if (cc) {
                    const before = webview.__ccxPromptCacheTier;
                    if (Number(cc.ephemeral_1h_input_tokens) > 0) webview.__ccxPromptCacheTier = '1h';
                    else if (Number(cc.ephemeral_5m_input_tokens) > 0) webview.__ccxPromptCacheTier = '5m';
                    // Once per session in practice: the tier is established on the first cached turn and
                    // then only repeats itself. A guard that matches nothing is indistinguishable from a
                    // quiet feature, and that is exactly how the first version of this hid for a day.
                    if (webview.__ccxPromptCacheTier !== before)
                        dlog('prompt cache tier', { tier: webview.__ccxPromptCacheTier });
                }
                const cached =
                    Number(usage.cache_read_input_tokens) > 0 || Number(usage.cache_creation_input_tokens) > 0;
                if (cached && webview.__ccxPromptCacheTier === '1h')
                    post(webview, { type: 'ccx:cache', ttl: '1h', anchorAt: Date.now() });
                else if (cached) {
                    // Where the split says nothing, a declared lifetime is all there is. A hit renews
                    // it exactly as it renews the tier, so the anchor moves on every cached turn.
                    // Nothing is sent for a profile that declares none — silence is the honest answer
                    // for a backend whose retention nobody wrote down.
                    const name = effectiveProfile(webview.__ccxSessionId, webview);
                    const ttlMinutes = declaredCacheTtl(name);
                    if (ttlMinutes) {
                        // Logged on change, like the tier above: a lifetime that never reaches the page
                        // is otherwise indistinguishable from a profile that declares nothing at all,
                        // and that is the question this line exists to answer.
                        if (webview.__ccxDeclaredCache !== ttlMinutes) {
                            webview.__ccxDeclaredCache = ttlMinutes;
                            dlog('declared cache ttl', { ttlMinutes, profile: name });
                        }
                        post(webview, {
                            type: 'ccx:cache',
                            ttl: 'declared',
                            ttlMinutes,
                            profile: name,
                            anchorAt: Date.now(),
                        });
                    }
                }
            }
        } catch {}
        return original(msg);
    };
}

function attachWebview(webview) {
    interceptOutgoing(webview);
    ensureWatchers();
    if (S.webviews.has(webview)) return;
    S.webviews.add(webview);

    webview.onDidReceiveMessage(async (m) => {
        if (!m || typeof m.type !== 'string') return;
        // The tab the user is last in is the only notion of "current" this host has, and it is where a
        // message that arrives from outside belongs.
        S.lastActiveWebview = webview;
        if (isPanelWebview(webview)) S.lastActivePanel = webview;
        // The tab's own title, as the page renames it — the only human-readable name a tab has, and
        // the one the Channels picker shows instead of a session id.
        if (m.type === 'request' && m.request && m.request.type === 'rename_tab' && typeof m.request.title === 'string') {
            webview.__ccxTitle = m.request.title;
        }

        if (m.type === 'launch_claude') {
            // Before Claude resumes a transcript that went through the Pi bridge, normalize it:
            // Pi turns must be a valid linear chain with tool results so Claude and the history
            // view continue the whole conversation instead of branching back before Pi.
            if (typeof m.resume === 'string' && m.resume) {
                try {
                    const file = transcriptPathFor(m.resume);
                    if (file) require('./pi-transcript-repair.cjs').repairTranscriptFile(file, {
                        version: readJson(path.join(DIR, 'patch-version.json'))?.version || '2.1.347',
                        sessionId: m.resume, cwd: sbxRoot() || '',
                    });
                } catch {}
            }
            // A tab bound to a sandbox needs that sandbox's own profiles before the launch picks
            // its provider and its profile environment.
            const launchSbx = sbxController.selection(webview);
            if (launchSbx && !sbxProfileStore(launchSbx.name)) await refreshSbxProfiles(launchSbx);
            if (launchSbx && launchSbx.piAvailable === true && !S.sbxPiCatalogs?.has(launchSbx.name)) {
                await refreshSbxPiCatalog(launchSbx);
            }
            // The id this launch will run under is decided here, before the CLI starts. A resume
            // keeps the id it resumes — unless its transcript never came to be, which is a fresh
            // start under a new id rather than a resume of nothing. The CLI is told this id
            // later, so the id the capability is issued for and the id the session reports are
            // one and the same.
            const resume = typeof m.resume === 'string' && m.resume ? m.resume : null;
            const fresh = !(resume && transcriptExists(resume));
            const sessionId = fresh ? require('crypto').randomUUID() : resume;
            // The tab keeps the id it resumes: the session is still that one until the CLI says
            // otherwise, and the profile that goes with it is looked up under that id.
            const repeat = m.channelId && webview.__ccxChannelId === m.channelId && !resume;
            const picked = webview.__ccxApplyModelDefault === true;
            if (!picked && !repeat) {
                S.profileByWebview.delete(webview);
                webview.__ccxSessionModel = null;
            }
            if (resume || !repeat) webview.__ccxSessionId = resume;
            const launchEnv = envNameFor(resume, webview);
            const route = routeFor(resume, webview);
            // Dropping a draft resume must not discard the explicit choice made before the first turn.
            if (fresh && !picked && !isPi(route.profile)) {
                route.model = (repeat && webview.__ccxSessionModel) ||
                    (resume && modelPreferences.getSession(resume, route.profile || 'claude', launchEnv)) || undefined;
            }
            const {profile,model} = route;
            S.profileByWebview.set(webview,profile);
            webview.__ccxSessionModel = model;
            if (resume && !fresh) bindTab(webview, resume);
            S.pendingProfile = null;
            // The channel id was only ever logged before this. It is the key the session manager will
            // hand over with, so it is kept — and the previous one dropped, unless another tab is still
            // pointing at it, because a relaunch is a new channel with a new id.
            if (typeof m.channelId === 'string' && m.channelId) {
                const previous = webview.__ccxChannelId;
                webview.__ccxChannelId = m.channelId;
                setChannel(m.channelId, {});
                if (previous && previous !== m.channelId && ![...S.webviews].some((w) => w !== webview && w.__ccxChannelId === previous)) {
                    (S.channels ||= new Map()).delete(previous);
                    (S.channelManagers ||= new Map()).delete(previous);
                }
                // The launch record is the honest answer to "which tab is this CLI for": the tab
                // that asked to launch, under the id that launch will report.
                launchRecords.set(m.channelId, { sessionId, webview, fresh, route, draftFrom:fresh ? resume : null,
                    applyModelDefault: webview.__ccxApplyModelDefault === true });
                webview.__ccxApplyModelDefault = false;
            }
            if (!isPi(profile) && profile) ensureProxy(profile);
            dlog('launch_claude', {channelId:m.channelId, resume, session:sessionId, profile, model});
            // The capability is issued before the CLI is started and belongs to this tab alone:
            // a new tab gets its own session id and its own capability.
            if (progressAvailable() && sessionId) {
                issueSessionCapability(sessionId, webview);
                beginRuntimeTransport(webview, sessionId);
            }
            return;
        }
        // Launch is not the only moment the adapter has to be up. It is a detached process, so it can
        // outlive nothing in particular: a crash, a kill, or the machine sleeping leaves the port shut
        // while the tab stays open, and every prompt then dies on ConnectionRefused with no path back —
        // the CLI's retries cannot help, and nothing here was listening. `io_message` is the webview
        // handing over a user turn, which is exactly when it matters, and ensureProxy already no-ops
        // unless the profile routes through 127.0.0.1 and that port is actually closed.
        if (m.type === 'io_message') {
            const profile = effectiveProfile(webview.__ccxSessionId, webview);
            if (isPi(profile)) return;
            if (profile && localProxyPort(profile)) ensureProxy(profile);
            return;
        }
        // Only update_session_state is about the tab's own session; delete_session, rename_session and
        // open_in_editor carry the id of whichever history row the user clicked. Even this one is emitted
        // once more for the session that just STOPPED being active, so it counts as a weak source.
        if (m.type === 'request' && m.request && m.request.type === 'update_session_state') {
            const id = m.request.sessionId;
            if (id && typeof id === 'string') noteSessionId(webview, id, true);
        }
        // A pin outlives the session it points at unless the deletion is noticed here — this is the
        // only moment the id passes through, and the row is gone by the time anything else looks.
        if (m.type === 'request' && m.request && m.request.type === 'delete_session') {
            if (forgetPinned(m.request.sessionId)) broadcast();
        }
        if (!m.type.startsWith('ccx:')) return;

        const sessionId = webview.__ccxSessionId || m.sessionId || null;
        if (m.type === 'ccx:relayError') {
            const relay = relayState();
            const bound = loadRelayTarget();
            const messageId = String(m.sessionId || '');
            const text = typeof m.text === 'string' ? m.text.trim() : '';
            if (relay.status !== 'on' || !relay.relay || !relay.chatId || !text || !messageId ||
                webview.__ccxSessionId !== messageId || (bound && bound !== messageId)) return;
            const label = webview.__ccxTitle || 'Session ' + messageId.slice(0, 8);
            const body = '[' + label + '] Request failed:\n' + text.slice(0, 3500);
            relay.relay.send(relay.chatId, body)
                .catch(() => dlog('relay failed to forward a tab error'));
        } else if (m.type === 'ccx:relayControlResult') {
            const pending = relayControls.get(m.requestId);
            if (!pending || pending.target !== webview) return;
            relayControls.delete(m.requestId);
            clearTimeout(pending.timer);
            relayControlReply(pending.message, webview.__ccxSessionId === pending.sessionId ? String(m.text || 'No result') : 'The receiving tab changed.');
        } else if (m.type === 'ccx:get') {
            webview.__ccxProgressEpochs = new Map();
            // The icon set is sent once per webview and then only when it changes — but the first
            // send happens in renderScript(), while the HTML is still being built and no page exists
            // to receive it. That message is dropped, the stamp is not, and every later postIcons()
            // then returns early: a tab that missed the opening send would never see a brand mark
            // again. ccx:get is the page saying it has just started and holds nothing, so the stamp
            // goes with it.
            webview.__ccxIconStamp = null;
            postIcons(webview);
            post(webview, { type: 'ccx:state', ...stateFor(sessionId, webview) });
            // The page has just started and holds no progress state: hand it a fresh epoch and the
            // full projection rather than waiting for the next ordinary delta.
            if (progressAvailable()) beginRuntimeTransport(webview, sessionId);
            // A tab that opens while a run is already going gets its frame filled in rather than
            // waiting for the next line of that agent's transcript.
            S.agentRunsStamp = null;
            wakeAgentRuns();
        } else if (m.type === 'ccx:models') {
            const profile = isPi(m.profile) ? m.profile : effectiveProfile(webview.__ccxSessionId, webview) || null;
            if ((m.profile || null) !== profile) return;
            const env = envNameForWebview(webview);
            if (env !== HOST_ENV && isPi(profile)) {
                // Pi models inside a sandbox come from that guest Pi's own catalog, never from the
                // host's providers.
                const entry = piCatalogForEnv(env).find((r) => 'pi:' + r.provider === profile);
                post(webview, { type: 'ccx:modelsResult', requestId: m.requestId, profile,
                    available: Boolean(entry), models: entry ? entry.models.map((id) => ({ id, name: id })) : [],
                    error: entry ? undefined : 'Pi provider unavailable in this environment.',
                    preferences: modelPreferences.get(profile, env) });
                return;
            }
            catalogFor(profile, m.refresh === true, env).then((result) => {
                if (!isPi(profile) && (effectiveProfile(webview.__ccxSessionId, webview) || null) !== profile) return;
                post(webview, { type: 'ccx:modelsResult', requestId: m.requestId, profile,
                    ...result, preferences: modelPreferences.get(profile || 'claude', env) });
            }).catch(() => post(webview, { type: 'ccx:modelsResult', requestId: m.requestId, profile,
                available: false, models: [], error: 'Model catalog unavailable.' }));
        } else if (m.type === 'ccx:modelSelected') {
            const profile = isPi(m.profile) ? m.profile : effectiveProfile(webview.__ccxSessionId, webview) || null;
            if ((m.profile || null) !== profile) return;
            const sid = typeof m.sessionId === 'string' && m.sessionId ? m.sessionId : webview.__ccxSessionId;
            if (!sid) return;
            try {
                const launch = launchRecords.get(webview.__ccxChannelId);
                if (m.channelId && m.channelId !== webview.__ccxChannelId) return;
                if (launch?.webview === webview && launch.identity?.profile === profile && validModelId(m.model)) launch.identity.model = m.model;
                const target = launch?.webview === webview && launch.draftFrom === sid ? launch.sessionId : sid;
                modelPreferences.setSession(target, profile || 'claude', m.model, envNameForWebview(webview));
                webview.__ccxSessionModel = m.model;
                webview.__ccxApplyModelDefault = false;
                post(webview, { type: 'ccx:state', ...stateFor(webview.__ccxSessionId || sid, webview) });
            } catch {}
        } else if (m.type === 'ccx:modelPreference') {
            const profile = isPi(m.profile) ? m.profile : effectiveProfile(webview.__ccxSessionId, webview) || null;
            if ((m.profile || null) !== profile) return;
            try {
                const env = envNameForWebview(webview);
                const preferences = modelPreferences.update(profile || 'claude', m.action, m.id, env);
                post(webview, { type: 'ccx:modelPreferenceResult', profile, preferences });
                broadcast();
            } catch {
                post(webview, { type: 'ccx:modelPreferenceResult', profile, error: 'Could not save model preferences.' });
            }
        } else if (m.type === 'ccx:cachePill') {
            // Where the page managed to put the declared countdown and what the row actually held.
            // Every class name in the composer carries a per-build hash, so when the pill lands in the
            // wrong place the answer is in the markup the page is looking at, not in the pattern it
            // was looking for — and a log line is cheaper than a session of guessing.
            dlog('cache pill', { stage: m.stage, kids: String(m.kids || '').slice(0, 300) });
        } else if (m.type === 'ccx:session') {
            // The webview tracks the active channel itself, so this id is authoritative
            webview.__ccxSessionId = m.sessionId || null;
            webview.__ccxSessionWeak = false;
            bindTab(webview, webview.__ccxSessionId);
            for (const p of S.panels.keys()) {
                const view = readPanelWebview(p);
                if (!view) { dropPanel(p); continue; }
                if (view === webview) {
                    S.activeSessionByPanel.set(p, webview.__ccxSessionId);
                    decorate(p);
                }
            }
            post(webview, { type: 'ccx:state', ...stateFor(webview.__ccxSessionId, webview) });
            // The session is known now: open the transport with a fresh producer epoch.
            if (progressAvailable()) beginRuntimeTransport(webview, webview.__ccxSessionId);
        } else if (m.type === 'ccx:apply') {
            const name = m.name || null;
            try {
                const env = envNameForWebview(webview);
                const envSelect = sbxSelectionForWebview(webview);
                const clis = envClis(env, envSelect);
                if (isPi(name) && !clis.pi) throw Error('Pi CLI not found in this environment.');
                if (!isPi(name) && name && !profileNamesForEnv(env).includes(name)) throw Error(`Unknown provider profile "${name}" in this environment.`);
                if (isPi(name) && !validModelId(m.model)) throw new Error('Choose a Pi model first.');
                S.profileByWebview.set(webview, name);
                webview.__ccxSessionModel = isPi(name) ? m.model : null;
                webview.__ccxApplyModelDefault = true;
                S.pendingProfile = isPi(name) ? null : name;
                if (env === HOST_ENV && !isPi(name) && name) {
                    ensureProxy(name);
                    warnSettingsOverride(name);
                }
                // m.sessionId comes from the webview's own channel bookkeeping, so it outranks an id
                // only a weak source confirmed. With neither, the binding waits: profileByWebview is
                // already set, so noteSessionId writes it as soon as the channel reports a real id.
                //
                // A weak id is never echoed back either — the webview adopts whatever it receives here
                // as state.sessionId and resumes on it, so handing it a guess would reopen the wrong
                // conversation. Sending null leaves it on its own per-channel record, which is right.
                const known = (webview.__ccxSessionWeak ? null : webview.__ccxSessionId) || m.sessionId || null;
                bindTab(webview, known);
                broadcast();
                dlog('ccx:apply', { name, sessionId: known, bound: Boolean(known) });
                post(webview, { type: 'ccx:applied', sessionId: known, name });
            } catch (e) {
                post(webview,{type:'ccx:applyFailed'});
                vscode.window.showErrorMessage(`Provider switch failed: ${e.message}`);
            }
        } else if (m.type === 'ccx:sbxEnable') {
            sbxController.enable(webview, m.enabled === true)
                .catch((e) => vscode.window.showErrorMessage('Could not change the sbx preference: ' + e.message))
                .finally(broadcast);
        } else if (m.type === 'ccx:sbxList') {
            sbxController.list(webview).then(
                (rows) => post(webview, { type:'ccx:sbxList', rows }),
                (e) => post(webview, { type:'ccx:sbxList', error: e.message }),
            );
        } else if (m.type === 'ccx:sbxSelect') {
            if (m.name !== null && typeof m.name !== 'string') return;
            dlog('sbx select requested', { name: m.name, session: webview.__ccxSessionId || null });
            sbxController.select(webview, m.name).then(
                async () => {
                    // The effective selection, not the requested one: a sandbox with no CLI in it
                    // answers by falling back to the host, and the restart that follows has to say
                    // where the chat actually runs now.
                    const selection = sbxController.selection(webview);
                    // Sandbox profiles live inside the guest; read them before choosing that
                    // environment's default provider.
                    if (selection) {
                        await refreshSbxProfiles(selection);
                        if (selection.piAvailable === true) await refreshSbxPiCatalog(selection);
                    }
                    saveSbxBinding((webview.__ccxSessionWeak ? null : webview.__ccxSessionId) || null, selection);
                    const outcome = applyEnvironmentRoute(webview, selection);
                    // The page needs the new environment's state before it opens a chooser from
                    // the choice hint, so the state push goes out first.
                    broadcast();
                    post(webview, { type:'ccx:sbxApplied', name: selection?.name ?? null, ...outcome });
                },
                (e) => post(webview, { type:'ccx:sbxSelectFailed', error: e.message }),
            );
        } else if (m.type === 'ccx:openResource') {
            openResource(m, webview);
        } else if (m.type === 'ccx:spellcheck') {
            // The request contains a bounded, de-duplicated list of Russian words, not the draft. Do
            // not log it: a prompt can contain names, hostnames or other sensitive project context.
            checkedWords(m.words).then((result) => {
                post(webview, {
                    type: 'ccx:spellcheckResult',
                    seq: typeof m.seq === 'number' ? m.seq : null,
                    unknown: result ? [...result.unknown] : null,
                    suggestions: result ? result.suggestions : null,
                });
            });
        } else if (m.type === 'ccx:recoverRoute') {
            replayPiRoute(webview,m.channelId);
        } else if (m.type === 'ccx:commands' || m.type === 'ccx:invokeCommand') {
            const channel = webview.__ccxChannelId;
            const launch = launchRecords.get(channel);
            const reply = result => post(webview,{type:'ccx:commandsReply',seq:m.seq,...result});
            if (!piAvailable()) return reply({error:'Pi CLI not found.'});
            if (!vscode.workspace.isTrusted || S.channelManagers.get(channel)?.isConfined?.())
                return reply({error:'Pi commands require a trusted workspace.'});
            const child = ensurePiProxy().child;
            if (!child?.connected) return reply({error:'Pi is unavailable.'});
            const invoke=m.type==='ccx:invokeCommand';
            if (invoke && (!launch?.effortKey || launch.effortKey!==m.route || !isPi(launch.route?.profile) || launch.webview!==webview))
                return reply({error:'Pi chat changed.'});
            // Command invocation needs the translator route that carried the old Pi chat flow;
            // bridge sessions run Pi directly and do not support it.
            if (invoke) return reply({error:'Pi slash commands are not supported in bridge sessions.'});
            const key = crypto.randomUUID();
            const timer = setTimeout(()=>done({error:'Pi command discovery timed out.'}),15000);
            function done(result) {
                clearTimeout(timer);
                child.off('message',receive);
                reply(result);
            }
            function receive(event) {
                if (event?.type !== 'commands' || event.key !== key) return;
                if (channel !== webview.__ccxChannelId || launchRecords.get(channel) !== launch)
                    return done({error:'Chat changed. Reopen Slash commands.'});
                done({ok:!event.error,error:event.error,commands:event.commands});
            }
            child.on('message',receive);
            child.send(invoke ? {type:'invoke',key,route:m.route,text:m.text,source:m.source} : {type:'commands',key,hooks:piContext(launch?.piCwd)},err=>{if(err)done({error:'Pi is unavailable.'});});
        } else if (m.type === 'ccx:piFiles') {
            piFilesRequest(webview,m).then(result=>post(webview,{type:'ccx:filesReply',seq:m.seq,ok:true,...result}),
                error=>post(webview,{type:'ccx:filesReply',seq:m.seq,ok:false,error:error instanceof SyntaxError ? 'Invalid Pi configuration' : error.message}));
        } else if (m.type === 'ccx:piHooks' || m.type === 'ccx:piPlugins') {
            piHookRequest(webview,m).then(result=>post(webview,{type:'ccx:hooksReply',seq:m.seq,ok:true,...result}),
                error=>post(webview,{type:'ccx:hooksReply',seq:m.seq,ok:false,error:error instanceof SyntaxError ? 'Invalid Pi configuration' : error.message}));
        } else if (m.type === 'ccx:piMcp') {
            piMcpRequest(webview,m).then(result=>post(webview,{type:'ccx:mcpReply',seq:m.seq,ok:true,...result}),
                error=>post(webview,{type:'ccx:mcpReply',seq:m.seq,ok:false,error:error instanceof SyntaxError ? 'Invalid Pi MCP JSON' : error.message}));
        } else if (m.type === 'ccx:agentTranscript') {
            post(webview, { type: 'ccx:agentReply', seq: m.seq, ...agentTranscript(m.session) });
        } else if (m.type === 'ccx:stopAgent') {
            post(webview, { type: 'ccx:agentReply', seq: m.seq, ...requestAgentStop(m.session, m.attemptId, webview.__ccxSessionId || null) });
        } else if (m.type === 'ccx:debug') {
            dlog('ccx:debug indicator', m);
        } else if (m.type === 'ccx:pinSession') {
            // The row's own id, not the tab's: the pin is toggled from whichever history row was
            // clicked, exactly like delete_session and rename_session above.
            if (m.sessionId && typeof m.sessionId === 'string') {
                setPinned(m.sessionId, Boolean(m.pinned));
                // Every tab draws the same history list, so all of them have to be told.
                broadcast();
            }
        } else if (m.type === 'ccx:historyBeforeCompaction') {
            setHistoryBeforeCompaction(m.enabled);
            dlog('history before compaction', { enabled: Boolean(m.enabled) });
            // One switch for every tab: each of them draws it in its own menu.
            broadcast();
        } else if (m.type === 'ccx:setDefault') {
            const name = m.name || null;
            const env = envNameForWebview(webview);
            if (isPi(name)) {
                if (envClis(env, sbxSelectionForWebview(webview)).pi && validModelId(m.model)) saveDefaultCli({provider:name.slice(3),model:m.model}, env);
                broadcast();
                return;
            }
            saveDefaultProfile(name, env);
            if (name && env === HOST_ENV) warnSettingsOverride(name);
            // Every tab's picker draws the same default marker, so all of them have to be told.
            broadcast();
        } else if (m.type === 'ccx:setDefaultCli') {
            try {
                const env = envNameForWebview(webview);
                if (m.cli==='pi' && !envClis(env, sbxSelectionForWebview(webview)).pi) throw Error('Pi CLI not found in this environment.');
                const change = {cli:m.cli === 'pi' ? 'pi' : 'claude'};
                if (typeof m.provider === 'string' && m.provider && validModelId(m.model)) {
                    change.provider = m.provider;
                    change.model = m.model;
                    if (m.setModel) modelPreferences.update('pi:' + m.provider, 'default', m.model, env);
                }
                saveDefaultCli(change, env);
                broadcast();
            } catch (e) { vscode.window.showErrorMessage('Could not save CLI defaults: ' + e.message); }
        } else if (m.type === 'ccx:effort') {
            const launch = launchRecords.get(webview.__ccxChannelId);
            dlog('ccx:effort request', { channel: webview.__ccxChannelId, key: m.effortKey, level: m.level, child: Boolean(launch?.piBridgeChild?.connected), pending: Boolean(launch?.piBridgePending), launchKey: launch?.effortKey, routeProfile: launch?.route?.profile });
            if (launch?.webview !== webview || !launch.effortKey || launch.effortKey !== m.effortKey || !isPi(launch.route?.profile)) return;
            if (!['off','minimal','low','medium','high','xhigh','max'].includes(m.level)) return;
            if (launch.piBridgeChild?.connected) {
                try {
                    launch.piBridgeChild.send({ type: 'effort', key: launch.effortKey, seq: m.seq, level: m.level });
                    return;
                } catch {}
            }
            if (launch.piBridgePending) {
                (launch.pendingEfforts ||= []).push({ type: 'effort', key: launch.effortKey, seq: m.seq, level: m.level });
                return;
            }
            // No bridge process means no live Pi session to confirm anything: answer the tab instead
            // of leaving the send blocked on a confirmation that can never arrive.
            post(webview, {type:'ccx:effort',effortKey:launch.effortKey,seq:m.seq,level:null,error:'Pi session is not running.'});
        } else if (m.type === 'ccx:piHealth') {
            refreshPiHealth(m.refresh === true);
        } else if (m.type === 'ccx:openProfile') {
            const env = envNameForWebview(webview);
            openProfileFile(m.name, env, webview).catch((e) => {
                dlog('open profile failed', e.message);
                vscode.window.showErrorMessage('Could not open the profile: ' + e.message);
            });
        } else if (m.type === 'ccx:addProvider') {
            addProviderFlow(webview, m.cli).catch((e) => {
                dlog('add provider failed', e.message);
                vscode.window.showErrorMessage('Could not create the provider profile: ' + e.message);
            });
        } else if (m.type === 'ccx:chatgptLogin') {
            startChatgptLogin();
        } else if (m.type === 'ccx:relay') {
            // The relay is this window's own client of a channel plugin, and it is what makes a
            // permission question answerable away from the editor. One at a time, for the same reason a
            // bot may be polled once.
            const server = typeof m.server === 'string' ? m.server : '';
            const result = m.on ? startChannelRelay(server) : stopChannelRelay();
            if (!result.ok) {
                // The row is where a refusal belongs: the page draws it from the same state the rest of
                // the list comes from, so an error here is visible without a second surface.
                Object.assign(relayState(), { status: 'error', error: result.error });
                dlog('relay refused', result.error);
            }
            broadcast();
        } else if (m.type === 'ccx:relayBusy') {
            // The addressed tab reports whether it is working; the relay refreshes Telegram's
            // "typing…" while it is. Only transitions matter — the page checks on every pass.
            const state = relayState();
            const bound = loadRelayTarget();
            const targets = relayTargets();
            const owner = bound || (targets.length === 1 ? targets[0].sessionId : null);
            if (owner && webview.__ccxSessionId === owner && state.relay && state.chatId) {
                if (m.busy) state.relay.startTyping(state.chatId);
                else state.relay.stopTyping();
            }
        } else if (m.type === 'ccx:relayTarget') {
            // The answer to "who is this conversation with": a session id, or nothing to go back to the
            // fallback. Kept on disk because a reload must not silently change who is being talked to.
            const sessionId = typeof m.sessionId === 'string' && m.sessionId ? m.sessionId : null;
            saveRelayTarget(sessionId);
            dlog('relay target', sessionId || 'last active tab');
            broadcast();
        } else if (m.type === 'ccx:channelStart') {
            // The list is the only way in, and a click can land in three situations that are not the
            // same thing: a build where the hook never ran, a channel that is launched but has not
            // reported in yet, and one that is ready. startChannel answers each of them.
            const channelId = (typeof m.channelId === 'string' && m.channelId) || webview.__ccxChannelId;
            const server = typeof m.server === 'string' ? m.server : '';
            if (channelId && server) {
                if (!S.channelHookSeen) {
                    // The hook never ran: a build below the verified range, or a stale bundle. Said out
                    // loud rather than left spinning behind a click that can never land.
                    setChannel(channelId, { supported: false });
                    Object.assign(channelStateOf(channelId, server), {
                        status: 'unsupported',
                        error: 'channel support is not patched into this build',
                    });
                } else {
                    startChannel(channelId, server);
                }
                post(webview, { type: 'ccx:state', ...stateFor(sessionId, webview) });
            }
        } else if (m.type === 'ccx:hideMessages') {
            const id = m.sessionId || sessionId;
            if (id) {
                addHidden(id, m.uuids);
                // Echo the authoritative list back so the page's in-memory set converges on the file.
                post(webview, { type: 'ccx:state', ...stateFor(id, webview) });
            }
        } else if (m.type === 'ccx:progressRuntime') {
            // The page's monotonic runtime projection for its session. Stale epochs and old/equal
            // runtimeRevisions are rejected here, before the broker ever sees them.
            applyRuntimeProgress(webview, m);
        } else if (m.type === 'ccx:requestProgressSnapshot') {
            // Semantic gap recovery: the page missed a delta and wants the full projection back.
            answerProgressSnapshotRequest(webview, m);
        } else if (m.type === 'ccx:rootTaskObserved') {
            // The page saw a new root task for its session; the broker learns about it so the
            // snapshot and subsequent deltas carry the root.
            const target = webview.__ccxSessionId || (typeof m.sessionId === 'string' ? m.sessionId : null);
            if (progressAvailable() && target && runtimeEpochs.get(target) === m.runtimeEpoch) {
                ensureProgressBrokerSubscription();
                if (m.root && m.root.rootId) {
                    try {
                        getProgressBroker().observeRoot({
                            sessionId: target, rootId: m.root.rootId, state: m.root.state,
                            startedAt: m.root.startedAt, generation: m.root.rootId,
                        });
                    } catch (e) {
                        dlog('root task observe failed', { sessionId: target, error: e && e.message });
                    }
                }
            }
        }
    });

    postIcons(webview);
    post(webview, { type: 'ccx:state', ...stateFor(webview.__ccxSessionId, webview) });
}

function renderScript(webview, nonce) {
    let code;
    try {
        code = fs.readFileSync(path.join(DIR, 'webview.js'), 'utf8');
    } catch {
        return '';
    }
    attachWebview(webview);
    return `<script nonce="${nonce}">\n${code.replace(/<\/script>/gi, '<\\/script>')}\n</script>`;
}

// --- A channel answering for the tabs ----------------------------------------------------------
//
// A channel plugin is transport and can be spoken to by anybody who can start it — the session is one
// client, not the only one. This host is another: it starts the same plugin the Channels list offers,
// speaks MCP to it, and can then ask the question a tab is already waiting on. The question is here
// because the CLI asks the host for permission decisions (that is what `--permission-prompt-tool
// stdio` means, and why the IDE draws the dialog at all); nothing needs to be reimplemented, only
// mirrored, and the first answer wins.
//
// What this is not: a way for a message to give itself permission. The sender is whoever the plugin
// already accepted (its own allowlist gate runs before a notification is ever emitted), the answer is
// matched to one outstanding request by its own id, and an unanswered question falls through to the
// dialog exactly as before. Nothing here approves anything by itself.
//
// One plugin may poll its network once, so this is a singleton by construction: starting a second one
// takes the channel away from whoever holds it — which is what the relay's marker on the command line
// settles between this host and the tabs.
const RELAY_MODULE = path.join(DIR, 'channel-relay.js');

function relayModule() {
    try {
        // Runtime files may be updated while this host is alive. A restarted relay must use the
        // current launch configuration rather than the constructor cached by its previous start.
        delete require.cache[require.resolve(RELAY_MODULE)];
        return require(RELAY_MODULE);
    } catch (e) {
        dlog('channel relay module missing', (e && e.message) || String(e));
        return null;
    }
}

function relayCommandFor(dir) {
    const mcp = readJson(path.join(dir, '.mcp.json'));
    const servers = mcp && mcp.mcpServers;
    if (!servers || typeof servers !== 'object') return null;
    for (const spec of Object.values(servers)) {
        if (spec && typeof spec.command === 'string') {
            return { command: spec.command, args: Array.isArray(spec.args) ? spec.args : [], env: spec.env };
        }
    }
    return null;
}

// Sending a message is the one thing a session cannot do by itself once the plugin is no longer
// loaded there: the bot belongs to this window. So the sessions ask the window. The request is a file
// because both ends are processes that can disappear, and a file is either there or not — the tool
// writes it whole, this side reads it, sends, and answers with a result file the tool is waiting for.
// Nothing about a bot token crosses this boundary: a session names a chat and some text.
const OUTBOX_DIR = path.join(DIR, 'outbox');
const RELAY_PING = path.join(DIR, 'relay.ping');

function relayOutboxDir() {
    fs.mkdirSync(OUTBOX_DIR, { recursive: true });
    return OUTBOX_DIR;
}

function relayTouchPing() {
    try {
        fs.mkdirSync(DIR, { recursive: true });
        const now = new Date();
        try {
            fs.utimesSync(RELAY_PING, now, now);
        } catch {
            fs.writeFileSync(RELAY_PING, String(process.pid));
        }
    } catch (e) {
        dlog('relay ping failed', (e && e.message) || String(e));
    }
}

function relayDropPing() {
    try {
        fs.rmSync(RELAY_PING, { force: true });
    } catch {}
}

// Which tab a conversation belongs to. The channel is owned by the window, and a window has several
// sessions, so "the last one the user typed in" is a guess — this is the answer instead: a chosen
// session, remembered by its id (which survives a reload) rather than by the channel id (which does
// not, because a relaunch is a new channel).
const RELAY_TARGET_FILE = path.join(DIR, 'relay-target.json');

function loadRelayTarget() {
    const saved = readJson(RELAY_TARGET_FILE);
    return saved && typeof saved.sessionId === 'string' ? saved.sessionId : null;
}

function saveRelayTarget(sessionId) {
    try {
        if (sessionId) fs.writeFileSync(RELAY_TARGET_FILE, JSON.stringify({ sessionId }, null, 2));
        else fs.rmSync(RELAY_TARGET_FILE, { force: true });
    } catch (e) {
        dlog('relay target save failed', (e && e.message) || String(e));
    }
}

// Every tab this window currently has, as the page needs them: the id to bind by, and the channel
// that is live right now for delivery.
function relayTargets() {
    const list = [];
    for (const webview of S.webviews || []) {
        const sessionId = webview.__ccxSessionId;
        if (!sessionId) continue;
        list.push({ sessionId, channelId: webview.__ccxChannelId || null, title: webview.__ccxTitle || null });
    }
    return list;
}

// The heartbeat is how the tool tells "the window is here" from "the window is gone": a stale file is
// the only signal a session can get, and a message written into a queue nobody reads is worse than a
// refusal the model can report.
function relayHeartbeatFresh() {
    try {
        return Date.now() - fs.statSync(RELAY_PING).mtimeMs < 3000;
    } catch {
        return false;
    }
}

const relayOutboxPending = new Set();

function relayDrainOutbox() {
    const state = relayState();
    let files;
    try {
        files = fs
            .readdirSync(relayOutboxDir())
            // A result file is the answer to a request, not one: reading it as a request would send the
            // same message twice.
            .filter((name) => name.endsWith('.json') && !name.endsWith('.result.json'));
    } catch {
        return;
    }
    for (const name of files) {
        const file = path.join(OUTBOX_DIR, name);
        if (relayOutboxPending.has(file)) continue;
        let request;
        try {
            request = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch {
            try {
                fs.rmSync(file, { force: true });
            } catch {}
            continue;
        }
        relayOutboxPending.add(file);
        const answer = (payload) => {
            relayOutboxPending.delete(file);
            try {
                const resultFile = file.replace(/\.json$/, '.result.json');
                const tmp = resultFile + '.' + process.pid + '.tmp';
                fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
                fs.renameSync(tmp, resultFile);
            } catch (e) {
                dlog('relay result write failed', (e && e.message) || String(e));
            }
            try {
                fs.rmSync(file, { force: true });
            } catch {}
        };
        if (!state.relay || state.status !== 'on') {
            answer({ ok: false, error: 'the channel is not up in this window' });
            continue;
        }
        if (request.operation) {
            const work = request.operation === 'tools'
                ? state.relay.listTools()
                : request.operation === 'call' && typeof request.name === 'string' && request.arguments && typeof request.arguments === 'object' && !Array.isArray(request.arguments)
                    ? state.relay.invokeTool(request.name, request.arguments)
                    : Promise.reject(new Error('invalid channel operation'));
            work.then((result) => answer({ ok: true, result }))
                .catch((e) => answer({ ok: false, error: (e && e.message) || String(e) }));
            continue;
        }
        const chatId = String(request.chatId || state.chatId || '');
        if (!chatId) {
            answer({ ok: false, error: 'no conversation yet: message the bot once and I will know where to reply' });
            continue;
        }
        const extra = {};
        if (request.replyTo) extra.reply_to = String(request.replyTo);
        if (request.format) extra.format = request.format;
        if (request.files) extra.files = request.files;
        state.relay
            .send(chatId, request.text, extra)
            .then((result) => answer({ ok: true, text: result && result.text ? result.text : 'sent' }))
            .catch((e) => answer({ ok: false, error: (e && e.message) || String(e) }));
    }
}

let relayTimersStarted = false;

function ensureRelayTimers() {
    if (relayTimersStarted) return;
    relayTimersStarted = true;
    setInterval(() => {
        const state = relayState();
        if (state.relay && state.status === 'on') {
            relayTouchPing();
            relayDrainOutbox();
        }
    }, 2000).unref?.();
}

function relayState() {
    return (S.relay ||= { relay: null, server: null, chatId: null, status: 'off', error: null });
}

// The conversation a question is sent to is remembered across reloads: it is a fact about the machine
// the user already settled when they paired the bot, and asking for it again after every window reload
// would mean the first question of every session goes nowhere.
const RELAY_CHAT_FILE = path.join(DIR, 'relay-chat.json');

function loadRelayChat(server) {
    const saved = readJson(RELAY_CHAT_FILE);
    if (saved && saved.server === server && saved.chatId) return String(saved.chatId);
    return null;
}

function saveRelayChat(server, chatId) {
    try {
        fs.writeFileSync(RELAY_CHAT_FILE, JSON.stringify({ server, chatId }, null, 2));
    } catch (e) {
        dlog('relay chat save failed', (e && e.message) || String(e));
    }
}

// The conversation to answer in: whichever chat last wrote to the bot. It is learned rather than
// configured because the plugin's allowlist is the plugin's business — a message that reached this
// handler already passed it.
function relayRememberChat(message) {
    const state = relayState();
    if (message && message.chatId && state.chatId !== String(message.chatId)) {
        state.chatId = String(message.chatId);
        saveRelayChat(state.server, state.chatId);
        dlog('relay chat learned', state.chatId);
    }
}

// The webview a bound session id points at, or none: a session that has closed its tab no longer
// has a webview, and the message then falls to the last active one.
function findWebviewByChannel(channelId) {
    if (!channelId) return null;
    for (const webview of S.webviews || []) if (webview.__ccxChannelId === channelId) return webview;
    return null;
}

function findWebviewBySession(sessionId) {
    for (const webview of S.webviews || []) if (webview.__ccxSessionId === sessionId) return webview;
    return null;
}

// The tab a message belongs to is the one the user last typed in — the host has no other notion of
// "current", and guessing by session id would need a choice nobody made.
function deliverToTabs(message) {
    dlog('relay inbound', String(message && message.text || '').slice(0, 60));
    // A chosen session wins; without one the last tab the user typed in is still better than dropping
    // the message, but it is a fallback and the menu says so.
    const bound = loadRelayTarget();
    let target = bound ? findWebviewBySession(bound) : null;
    if (!target) target = S.lastActiveWebview;
    if (!target || !message || !String(message.text || '').trim()) return;
    try {
        target.postMessage({
            type: 'ccx:channelMessage',
            text: message.text,
            chatId: message.chatId,
            messageId: message.messageId,
            user: message.user,
            userId: message.userId,
            imagePath: message.imagePath,
            attachmentId: message.attachmentId,
            attachmentKind: message.attachmentKind,
            attachmentSize: message.attachmentSize,
            attachmentMime: message.attachmentMime,
            attachmentName: message.attachmentName,
            server: relayState().mcpServer || relayState().server,
        });
        dlog('relay deliver target', bound ? 'bound' : 'last-active', target ? 'found' : 'missing');
    } catch (e) {
        dlog('relay deliver failed', (e && e.message) || String(e));
    }
}

const RELAY_YES = /^(y|yes|да|\+)$/i;
const RELAY_NO = /^(n|no|нет|-)$/i;

// Host hooks reload this module while webview listeners from an earlier load remain attached.
// Requests and replies must share the same maps across those loads.
const relayCommandTabs = (S.relayCommandTabs ||= new Map());
const relayControls = (S.relayControls ||= new Map());

function relayControlReply(message, text) {
    const relay = relayState().relay;
    if (relay && message.chatId) relay.send(String(message.chatId), text, message.messageId ? { reply_to: String(message.messageId) } : {})
        .catch((e) => dlog('relay control reply failed', e.message));
}

async function relayControl(message, command, value) {
    const bound = loadRelayTarget();
    const target = bound ? findWebviewBySession(bound) : S.lastActiveWebview;
    if (!target) return relayControlReply(message, 'No receiving tab. Run /tabs first.');
    const sessionId = target.__ccxSessionId;
    if (command === 'mode' && value && !['ask', 'default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'].includes(value))
        return relayControlReply(message, 'Unknown permission mode.');
    if (!S.webviews.has(target) || target.__ccxSessionId !== sessionId) return relayControlReply(message, 'The receiving tab changed or closed.');
    const requestId = require('crypto').randomUUID();
    const timer = setTimeout(() => {
        relayControls.delete(requestId);
        relayControlReply(message, 'No confirmation from the tab within 15s; the change is not confirmed.');
    }, 15000);
    timer.unref?.();
    relayControls.set(requestId, { target, sessionId, message, timer });
    const profile = effectiveProfile(sessionId,target);
    const models = isPi(profile) && (command === 'models' || command === 'model')
        ? (await catalogFor(profile)).models : undefined;
    post(target, {type:'ccx:relayControl', requestId, command, value, sessionId, profile, models});
}

// The sessions a tab may see delegated work for: its own runs plus everything reachable through
// the `parent` chain. Shared by the run reader and the projection below.
function ownerScopedSessions(runs, ownerSession) {
    const included = new Set(runs.filter((run) => run.owner === ownerSession).map((run) => run.session));
    for (let changed = true; changed; ) {
        changed = false;
        for (const run of runs) {
            if (run.parent && included.has(run.parent) && !included.has(run.session)) {
                included.add(run.session);
                changed = true;
            }
        }
    }
    return included;
}

function activeAgentRunsForOwner(owner) {
    if (!owner) return [];
    const runs = readAgentRuns();
    const included = ownerScopedSessions(runs, owner);
    return runs.filter((run) => included.has(run.session) && (run.state || 'running') === 'running');
}

// --- Session progress projection ---------------------------------------------------------------
//
// One pure join of the progress sources this host holds: the session's runtime projection posted
// by its page (`ccx:progressRuntime`), the broker's semantic snapshot, and the delegated runs of
// the receiving tab. Enriched Channels and host diagnostics read this shape and nothing else —
// it never renders a command string (PLAN-001 task 27).
//
// The rules are enforced here so no caller can bypass them: retained terminal runs are dropped
// and a resumed run is never merged with the terminal one it continues; childCount is computed
// from unique attempts across native and delegated rows, never from a wire field; a served model
// without evidence of the current provider generation is hidden; a delegated scope's semantic
// progress attaches by run identity (`scopeId`), never by session id; and elapsed time derives
// from timestamps at formatting time, so nothing on the wire ever carries an age.

// Identity evidence an observer cannot vouch for is `unknown`, and a served model from another
// provider generation is stale by definition (PLAN-001 "Execution identity"): hide it rather
// than inherit it by inference.
function enforcedExecutionIdentity(execution) {
    const identity = execution && typeof execution === 'object' ? execution : {};
    const text = (v) => (typeof v === 'string' && v ? v : null);
    const generation = (v) => (Number.isFinite(v) ? v : null);
    const providerGeneration = generation(identity.providerGeneration);
    const servedGeneration = generation(identity.servedModelGeneration);
    const servedModel = text(identity.servedModel);
    const stale =
        servedModel !== null && servedGeneration !== null && providerGeneration !== null && servedGeneration !== providerGeneration;
    return {
        providerProfile: text(identity.providerProfile),
        requestedModel: text(identity.requestedModel),
        servedModel: stale ? null : servedModel,
        effort: text(identity.effort),
        providerGeneration,
        servedModelGeneration: servedGeneration,
        providerEvidence: text(identity.providerEvidence) || 'unknown',
        requestedModelEvidence: text(identity.requestedModelEvidence) || 'unknown',
        servedModelEvidence: stale || servedModel === null ? 'unknown' : text(identity.servedModelEvidence) || 'unknown',
    };
}

// A read of the clock at formatting time, not a stored field: a recorded age goes stale the
// moment someone reads it.
function elapsedFrom(startedAt, now) {
    return Number.isFinite(startedAt) && Number.isFinite(now) && now >= startedAt ? now - startedAt : null;
}

// Pure: same inputs, same projection. `runtime` is the page's normalized runtime snapshot,
// `brokerSnapshot` the broker's `snapshot(sessionId)`, `delegatedRuns` the run rows (normally
// `activeAgentRunsForOwner(ownerSession)` output), `now` the formatting-time clock.
function SessionProgressProjection({ sessionId, runtime, brokerSnapshot, delegatedRuns, ownerSession, now, enabled } = {}) {
    // Disabled progress hands over nothing at all: an absent projection is the one shape that
    // cannot leak enriched state to Channels.
    if (enabled === false) return null;
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const at = Number.isFinite(now) ? now : Date.now();
    const snapshot = runtime && typeof runtime === 'object' ? runtime : null;
    const broker = brokerSnapshot && typeof brokerSnapshot === 'object' ? brokerSnapshot : null;

    const rootRuntime = snapshot && snapshot.root && typeof snapshot.root === 'object' ? snapshot.root : null;
    const root = rootRuntime
        ? {
              rootId: typeof rootRuntime.rootId === 'string' ? rootRuntime.rootId : null,
              sessionId,
              title: typeof rootRuntime.title === 'string' ? rootRuntime.title : null,
              state: typeof rootRuntime.state === 'string' ? rootRuntime.state : 'unknown',
              activityHealth: typeof rootRuntime.activityHealth === 'string' ? rootRuntime.activityHealth : 'unknown',
              startedAt: Number.isFinite(rootRuntime.startedAt) ? rootRuntime.startedAt : null,
              lastActivityAt: Number.isFinite(rootRuntime.lastActivityAt) ? rootRuntime.lastActivityAt : null,
              elapsedMs: elapsedFrom(rootRuntime.startedAt, at),
              currentTool: typeof rootRuntime.currentTool === 'string' ? rootRuntime.currentTool : null,
              runtimeRevision: Number.isFinite(rootRuntime.runtimeRevision) ? rootRuntime.runtimeRevision : null,
              execution: enforcedExecutionIdentity(rootRuntime.execution || snapshot.execution),
          }
        : null;

    // Root semantic lives broker-side; scope semantics are keyed by scope id, which is a run
    // identity, not a session id.
    const semanticByScope = broker && broker.semanticByScope && typeof broker.semanticByScope === 'object' ? broker.semanticByScope : {};
    const semantic = broker && broker.root && broker.root.semantic ? { ...broker.root.semantic } : null;

    // Native rows exist only when the page's runtime carried them: a build without the
    // `subagentTasks` capability has no native rows to project.
    const nativeCapability = Array.isArray(snapshot && snapshot.nativeAgents);
    const native = (nativeCapability ? snapshot.nativeAgents : [])
        .filter((row) => row && typeof row === 'object' && (row.state || 'running') === 'running')
        .map((row) => ({
            kind: 'native',
            id: typeof row.id === 'string' ? row.id : null,
            title: typeof row.title === 'string' && row.title ? row.title : 'Agent',
            state: typeof row.state === 'string' ? row.state : 'running',
            startedAt: Number.isFinite(row.startedAt) ? row.startedAt : null,
            lastActivityAt: Number.isFinite(row.lastActivityAt) ? row.lastActivityAt : null,
            elapsedMs: elapsedFrom(row.startedAt, at),
            currentTool: typeof row.currentTool === 'string' ? row.currentTool : null,
            tokens: Number.isFinite(row.tokens) ? row.tokens : 0,
            toolCalls: Number.isFinite(row.toolCalls) ? row.toolCalls : 0,
            execution: enforcedExecutionIdentity(row.execution),
            semantic: broker?.nativeScopes?.[row.id]?.scopeId
                ? semanticByScope[broker.nativeScopes[row.id].scopeId] || null : null,
        }));

    const runs = Array.isArray(delegatedRuns) ? delegatedRuns : [];
    // The caller normally passes owner-scoped rows; the owner rule is repeated here so a
    // mis-scoped list cannot widen the projection (owner = the receiving tab session plus every
    // descendant through `parent` — the same closure `activeAgentRunsForOwner` draws).
    const allowed = ownerSession ? ownerScopedSessions(runs, ownerSession) : null;
    const seenAttempts = new Set();
    const delegated = [];
    for (const run of runs) {
        if (!run || typeof run !== 'object') continue;
        if (allowed && !allowed.has(run.session)) continue;
        // Only active rows are projected: a retained terminal manifest must not sneak back in,
        // and a resumed run stays its own row — rows key on attempt, so spans never merge.
        if ((run.state || 'running') !== 'running') continue;
        const attemptKey = (typeof run.attemptId === 'string' && run.attemptId) || `session:${run.session}`;
        if (seenAttempts.has(attemptKey)) continue;
        seenAttempts.add(attemptKey);
        const scopeSemantic = (typeof run.scopeId === 'string' && run.scopeId && semanticByScope[run.scopeId]) || null;
        delegated.push({
            kind: 'delegated',
            session: typeof run.session === 'string' ? run.session : null,
            attemptId: typeof run.attemptId === 'string' ? run.attemptId : null,
            scopeId: typeof run.scopeId === 'string' ? run.scopeId : null,
            title:
                typeof run.description === 'string' && run.description
                    ? run.description
                    : 'Agent ' + String(run.session || '').slice(0, 8),
            state: 'running',
            startedAt: Number.isFinite(run.startedAt) ? run.startedAt : null,
            elapsedMs: elapsedFrom(run.startedAt, at),
            contextTokens: Number.isFinite(run.contextTokens) ? run.contextTokens : null,
            toolUses: Number.isFinite(run.toolUses) ? run.toolUses : 0,
            execution: enforcedExecutionIdentity({
                providerProfile: run.profile,
                requestedModel: run.model,
                servedModel: run.servedModel,
                providerEvidence: run.profile ? 'delegated-manifest' : 'unknown',
                requestedModelEvidence: run.model ? 'delegated-manifest' : 'unknown',
                servedModelEvidence: run.servedModel ? 'child-assistant-message' : 'unknown',
            }),
            semantic: scopeSemantic ? { ...scopeSemantic } : null,
        });
    }

    // One child is one attempt, whatever is showing it: the rows are counted, not any wire
    // `childCount` and not the same attempt twice.
    const childCount = native.length + delegated.length;

    const health = (broker && broker.health) || {};
    return {
        sessionId,
        generatedAt: at,
        root,
        semantic,
        semanticByScope,
        agents: { childCount, native, delegated },
        capabilities: {
            brokerAvailable: health.available === true,
            brokerCircuitOpen: health.circuitOpen === true,
            nativeSubagentTasks: nativeCapability,
        },
    };
}

// --- Channels command enrichment ---------------------------------------------------------------
// `/session`, `/tabs` and `/agents` answer from the projection above while progress and its
// channels preference are both on; with either off they keep their pre-feature replies exactly —
// no half-enriched output (PLAN-001 task 29). Pull-only: nothing here sends a message nobody
// asked for, and a reply never carries raw prompts or notes beyond the bounded fields the
// broker and the projection already cap.

// The projection a tab answers from: the page's latest runtime snapshot, the broker's semantic
// snapshot and that tab's own delegated runs. A missing source degrades to the others; the
// projection itself decides what an absent input hides. The broker is touched only while
// progress is available, so a disabled run never spins one up just to answer a command.
function sessionProgressProjectionFor(sessionId) {
    let brokerSnapshot = null;
    if (progressAvailable()) {
        try { brokerSnapshot = getProgressBroker().snapshot(sessionId); } catch (e) { brokerSnapshot = null; }
    }
    return SessionProgressProjection({
        sessionId,
        runtime: sessionProjections.get(sessionId) || null,
        brokerSnapshot,
        delegatedRuns: activeAgentRunsForOwner(sessionId),
        ownerSession: sessionId,
        enabled: true,
    });
}

// Enrichment is progress AND its channels preference: either switch off returns the commands to
// their pre-feature replies.
function channelsEnrichmentEnabled() {
    if (!isProgressEnabled()) return false;
    return getChannelsPreference().channelsPreference !== false;
}

// Reply budget for one channel reply, read at formatting time: a stored number would go stale
// behind a settings change. parseInt over booleans and objects is NaN by design; NaN, 0 and
// negatives fall to the default, everything else clamps to the manifest's 500..16000.
function channelsResponseBudget() {
    const DEFAULT = 3500, MIN = 500, MAX = 16000;
    let raw;
    try { raw = vscode.workspace.getConfiguration('vannevar').get('channels.responseBudget'); } catch (e) { return DEFAULT; }
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? Math.min(MAX, Math.max(MIN, n)) : DEFAULT;
}

// V1 renders basic Unicode marks; a channel (or an environment, via VANNEVAR_CHANNELS_ASCII=1)
// that cannot show them gets the ASCII fallback — same words, bracketed marks.
function channelsMarks() {
    if (process.env.VANNEVAR_CHANNELS_ASCII === '1') {
        return { active: '[Working]', done: '[Done]', idle: '[Idle]', bullet: '-', more: '... +' };
    }
    return { active: '●', done: '✓', idle: '○', bullet: '•', more: '… +' };
}

// Labels and notes shown to a channel are bounded here as well: the broker bounds semantic notes,
// but a title or tool name comes from the page and is capped at the border, not trusted.
function channelsBounded(text, max, marks) {
    const s = typeof text === 'string' ? text : '';
    return s.length > max ? s.slice(0, max - 1) + (marks.more === '... +' ? '...' : '…') : s;
}

function channelsElapsed(ms) {
    if (!Number.isFinite(ms) || ms < 0) return null;
    const total = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(total / 60);
    return minutes > 0 ? minutes + 'm' + String(total % 60).padStart(2, '0') + 's' : total + 's';
}

// `provider/model` with a served model shown as `requested → served` when both exist and differ.
// The projection already hides a served model from another provider generation.
function channelsProviderModel(execution) {
    const identity = execution && typeof execution === 'object' ? execution : {};
    const provider = typeof identity.providerProfile === 'string' && identity.providerProfile ? identity.providerProfile : 'unknown';
    const requested = typeof identity.requestedModel === 'string' && identity.requestedModel ? identity.requestedModel : null;
    const served = typeof identity.servedModel === 'string' && identity.servedModel ? identity.servedModel : null;
    const model = served && requested && served !== requested ? requested + ' → ' + served : served || requested || '?';
    return provider + '/' + model;
}

function channelsStatusLine(semantic, root, marks) {
    if (!root) return marks.idle + ' No progress data yet.';
    if (semantic && Number.isFinite(semantic.total) && semantic.total > 0) {
        const parts = [marks.active + ' ' + semantic.done + '/' + semantic.total];
        if (typeof semantic.note === 'string' && semantic.note) parts.push(channelsBounded(semantic.note, 80, marks));
        return parts.join(' · ');
    }
    const state = typeof root.state === 'string' && root.state ? root.state : 'unknown';
    if (/done|complete/i.test(state)) return marks.done + ' Done';
    if (state === 'running') {
        const tool = typeof root.currentTool === 'string' && root.currentTool;
        return marks.active + ' Working' + (tool ? ' · ' + channelsBounded(tool, 40, marks) : '');
    }
    return marks.idle + ' ' + channelsBounded(state, 40, marks);
}

// The budget caps characters, not lines: whole textual lines drop from the tail until the reply
// fits, and one closing line counts what was dropped. The head — titles, numbering — never
// changes, so numbers already shown keep their meaning (`/tab N` reads the full stored mapping).
function fitChannelsBudget(lines, budget, marks) {
    const text = lines.join('\n');
    if (text.length <= budget) return text;
    const suffix = '\n' + marks.more;
    let end = lines.length;
    while (end > 1 && lines.slice(0, end).join('\n').length + suffix.length + 8 > budget) end--;
    return lines.slice(0, end).join('\n') + suffix + (lines.length - end) + ' more';
}

function relaySessionReply(tabs, title) {
    const bound = loadRelayTarget();
    const tab = bound
        ? tabs.find((item) => item.sessionId === bound)
        : tabs.find((item) => S.lastActiveWebview && item.sessionId === S.lastActiveWebview.__ccxSessionId);
    if (!tab) return 'No active receiving tab. Use /tab <number> to select.';
    const marks = channelsMarks();
    const proj = sessionProgressProjectionFor(tab.sessionId);
    const root = proj && proj.root;
    const lines = [title(tab), channelsStatusLine(proj && proj.semantic, root, marks)];
    const meta = [channelsProviderModel(root && root.execution)];
    if (proj) meta.push(proj.agents.childCount + ' agents');
    const elapsed = channelsElapsed(root && root.elapsedMs);
    if (elapsed) meta.push(elapsed);
    lines.push(meta.join(' · '));
    return fitChannelsBudget(lines, channelsResponseBudget(), marks);
}

// Selection mapping is stored by the caller before this builds any text: truncation drops only a
// textual tail, so `/tab N` keeps mapping onto the full, current list.
function relayTabsReply(tabs, title) {
    const marks = channelsMarks();
    const lines = tabs.map((tab, index) => {
        const parts = [(index + 1) + '. ' + title(tab)];
        const proj = sessionProgressProjectionFor(tab.sessionId);
        if (proj) {
            const meta = [channelsStatusLine(proj.semantic, proj.root, marks), channelsProviderModel(proj.root && proj.root.execution)];
            if (proj.agents.childCount > 0) meta.push(proj.agents.childCount + ' agents');
            parts.push(meta.join(' · '));
        }
        return parts.join('   ');
    });
    return fitChannelsBudget(lines, channelsResponseBudget(), marks);
}

// Native rows answer from runtime activity only (V1 native semantic stays off); delegated rows
// show semantic progress where a scope identity carried one. A build without the `subagentTasks`
// capability says so once, in a bounded note, instead of silently showing half the picture.
function relayAgentsReply(target, tabTitle) {
    const marks = channelsMarks();
    const proj = sessionProgressProjectionFor(target.sessionId);
    const native = proj ? proj.agents.native : [];
    const delegated = proj ? proj.agents.delegated : [];
    const capabilityNote = proj && proj.capabilities && proj.capabilities.nativeSubagentTasks === false
        ? '(Note: native agent status unavailable for this Claude Code version)'
        : null;
    if (!native.length && !delegated.length) {
        return capabilityNote ? 'No active agents for ' + tabTitle + '.\n' + capabilityNote : 'No active agents for ' + tabTitle + '.';
    }
    const rootProvider = proj && proj.root && proj.root.execution && typeof proj.root.execution.providerProfile === 'string'
        ? proj.root.execution.providerProfile
        : null;
    const lines = ['Agents for ' + tabTitle + ':', ''];
    for (const row of [...native, ...delegated]) {
        const identity = row.execution && typeof row.execution === 'object' ? row.execution : {};
        if (row.kind === 'native') {
            const provider = typeof identity.providerProfile === 'string' && identity.providerProfile ? identity.providerProfile : rootProvider || 'unknown';
            const model = typeof identity.servedModel === 'string' && identity.servedModel ? identity.servedModel : '?';
            const activity = [marks.active + ' Working'];
            if (typeof row.currentTool === 'string' && row.currentTool) activity.push(channelsBounded(row.currentTool, 40, marks));
            const elapsed = channelsElapsed(row.elapsedMs);
            if (elapsed) activity.push(elapsed);
            lines.push(marks.bullet + ' native · ' + channelsBounded(row.title, 80, marks), '  ' + provider + ' · model ' + model, '  ' + activity.join(' · '));
        } else {
            const provider = typeof identity.providerProfile === 'string' && identity.providerProfile ? identity.providerProfile : 'unknown';
            const requested = typeof identity.requestedModel === 'string' && identity.requestedModel ? identity.requestedModel : null;
            const served = typeof identity.servedModel === 'string' && identity.servedModel ? identity.servedModel : null;
            const model = served && requested && served !== requested ? requested + ' → ' + served : served || requested || '?';
            const semantic = row.semantic && Number.isFinite(row.semantic.total) && row.semantic.total > 0 ? row.semantic : null;
            const activity = semantic
                ? [semantic.done + '/' + semantic.total].concat(typeof semantic.note === 'string' && semantic.note ? [channelsBounded(semantic.note, 80, marks)] : [])
                : [marks.active + ' Working'].concat((elapsed => (elapsed ? [elapsed] : []))(channelsElapsed(row.elapsedMs)));
            lines.push(marks.bullet + ' delegated · ' + channelsBounded(row.title, 80, marks), '  ' + provider + ' · ' + model, '  ' + activity.join(' · '));
        }
    }
    if (capabilityNote) lines.push(capabilityNote);
    return fitChannelsBudget(lines, channelsResponseBudget(), marks);
}

function relayCommand(message, text) {
    const match = /^\/(commands|tabs|tab|session|agents|models|model|effort|mode|providers|provider)(?:\s+(.*))?$/i.exec(text);
    if (!match) return false;
    const command = match[1].toLowerCase();
    const chatId = String(message.chatId || '');
    const tabs = relayTargets();
    const title = (tab) => tab.title || 'Session ' + tab.sessionId.slice(0, 8);
    let reply;
    if (command === 'agents') {
        const bound = loadRelayTarget();
        const target = bound
            ? tabs.find((tab) => tab.sessionId === bound)
            : tabs.find((tab) => S.lastActiveWebview && tab.sessionId === S.lastActiveWebview.__ccxSessionId);
        if (!target) reply = 'No receiving tab. Run /tabs, then /tab <number>.';
        else if (channelsEnrichmentEnabled()) reply = relayAgentsReply(target, title(target));
        else {
            const runs = activeAgentRunsForOwner(target.sessionId);
            reply = runs.length
                ? 'Active delegated agents for ' + title(target) + ':\n' + runs.map((run) => {
                    const label = run.description || 'Agent ' + run.session.slice(0, 8);
                    const profile = ' [' + channelsProviderModel({providerProfile:run.profile,requestedModel:run.model,servedModel:run.servedModel}) + ']';
                    const elapsed = run.startedAt ? ' — ' + Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000)) + 's' : '';
                    return '• ' + label + profile + elapsed;
                }).join('\n')
                : 'No active delegated agents for ' + title(target) + '.';
        }
    } else if (command === 'session' && channelsEnrichmentEnabled()) {
        reply = relaySessionReply(tabs, title);
    } else if (['session', 'models', 'model', 'effort', 'mode', 'provider'].includes(command)) {
        relayControl(message, command, (match[2] || '').trim()).catch((e) => relayControlReply(message, 'Control failed: ' + e.message));
        return true;
    }
    if (command !== 'agents') {
        if (command === 'providers') {
            reply = listProfiles().concat(piCatalog().map(p => 'pi:' + p.provider)).join('\n') || 'No provider profiles.';
        } else if (command === 'commands') {
            reply = 'Vannevar commands:\n/commands — show this list\n/tabs — list open tabs\n/tab <number> — select a tab from the latest /tabs list\n/session — show the receiving tab\n/agents — list active delegated agents for this tab\n/models — list models\n/model <value> — change model\n/effort <level> — change effort\n/mode <mode> — change permission mode (elevated modes require IDE confirmation)\n/providers — list provider profiles\n/provider <name> — switch provider and restart the tab\n\n/agents shows Vannevar delegated runs only, not native Claude Code subagents. Other messages go to the selected tab. Omit a setting value to read it.';
        } else if (command === 'tabs') {
            relayCommandTabs.set(chatId, tabs.map((tab) => tab.sessionId));
            if (!tabs.length) reply = channelsEnrichmentEnabled() ? 'No open tabs.' : 'No open session tabs.';
            else reply = channelsEnrichmentEnabled() ? relayTabsReply(tabs, title) : tabs.map((tab, index) => (index + 1) + '. ' + title(tab)).join('\n');
        } else if (command === 'tab') {
            const ids = relayCommandTabs.get(chatId);
            const arg = match[2] || '';
            const index = /^\d+$/.test(arg) ? Number(arg) - 1 : -1;
            const tab = ids && tabs.find((tab) => tab.sessionId === ids[index]);
            if (!tab) reply = 'Invalid or closed tab. Run /tabs, then /tab <number>.';
            else {
                saveRelayTarget(tab.sessionId);
                broadcast();
                reply = 'Receiving tab: ' + title(tab);
            }
        } else if (command === 'session') {
            // enriched reply already built above; do not overwrite with generic fallback
        } else {
            const bound = loadRelayTarget();
            const tab = bound ? tabs.find((tab) => tab.sessionId === bound) : tabs.find((tab) => S.lastActiveWebview && tab.sessionId === S.lastActiveWebview.__ccxSessionId);
            reply = tab ? 'Receiving tab: ' + title(tab) : 'No receiving tab available. Run /tabs, then /tab <number>.';
        }
    }
    const state = relayState();
    if (state.relay && chatId) {
        state.relay.send(chatId, reply, message.messageId ? { reply_to: String(message.messageId) } : {})
            .catch((e) => dlog('relay command reply failed', (e && e.message) || String(e)));
    }
    return true;
}

function relayInbound(message) {
    relayRememberChat(message);
    const state = relayState();
    const text = String((message && message.text) || '').trim();
    if (relayCommand(message, text)) return;
    // A `y` or `n` with a question outstanding is an answer, and nothing else. Anything else is a
    // message for the session: it is handed to the open tab exactly as the CLI would have delivered
    // it had the session's own plugin been the one polling — which, while this relay runs, it is not.
    if (!state.pending || state.pending.size === 0 || (!RELAY_YES.test(text) && !RELAY_NO.test(text))) {
        deliverToTabs(message);
        return;
    }
    const allow = RELAY_YES.test(text);
    const deny = RELAY_NO.test(text);
    if (!allow && !deny) return;
    // One outstanding question is answered by one message: the oldest, so a burst of answers cannot
    // silently approve something that was asked afterwards.
    const [key, entry] = state.pending.entries().next().value;
    state.pending.delete(key);
    dlog('relay answer', key, allow ? 'allow' : 'deny');
    entry.settle({ behavior: allow ? 'allow' : 'deny', viaChannel: true });
}

// Whether the relay was on the last time this window ran — and in *which* window. The key is the
// workspace folder, because the alternative (a global flag) had two windows both auto-resuming the
// channel after a reload, each spawning a poller and each convinced the messages were its own. With
// the key, a reload brings the channel back in the window that had it; another window only gets it
// by an explicit toggle there, and the toggle moves the key with it.
const RELAY_ON_FILE = path.join(DIR, 'relay-on.json');

function relayWindowKey() {
    try {
        const folders = vscode.workspace.workspaceFolders;
        return (folders && folders[0] && folders[0].uri.fsPath) || process.cwd();
    } catch {
        return process.cwd();
    }
}

function rememberRelayOn(server) {
    try {
        fs.writeFileSync(RELAY_ON_FILE, JSON.stringify({ server, windowKey: relayWindowKey() }, null, 2));
    } catch (e) {
        dlog('relay state save failed', (e && e.message) || String(e));
    }
}

function forgetRelayOn() {
    try {
        fs.rmSync(RELAY_ON_FILE, { force: true });
    } catch {}
}

function resumeRelayIfNeeded() {
    const state = relayState();
    if (state.relay) return;
    if (!S.lastActiveWebview) return;
    const saved = readJson(RELAY_ON_FILE);
    if (!saved || typeof saved.server !== 'string') return;
    // A flag from another window is not this window's job: that window is the channel's home until
    // the user moves it, and two homes is what the round of dead pollers was about.
    if (saved.windowKey && saved.windowKey !== relayWindowKey()) {
        dlog('relay belongs to another window', saved.windowKey);
        return;
    }
    dlog('relay resuming', saved.server);
    startChannelRelay(saved.server);
}

function startChannelRelay(server) {
    const state = relayState();
    const module_ = relayModule();
    if (!module_) return { ok: false, error: 'the relay runtime is missing' };
    if (state.relay) return { ok: false, error: 'a channel is already answering for this window' };
    const candidate = channelCandidates().find((item) => item.server === server && item.dir);
    if (!candidate) return { ok: false, error: 'no installed plugin declares ' + server };
    const command = relayCommandFor(candidate.dir);
    if (!command) return { ok: false, error: 'the plugin declares no command to start' };
    // The editor's own env plus `claudeCode.environmentVariables` (see editorEnv): a corporate proxy
    // lives in the setting, and a relay posting to a chat API without it posts into a network that
    // eats the packets.
    const relayEnv = editorEnv();
    const relay = new module_.ChannelRelay({
        command: command.command,
        args: command.args,
        cwd: candidate.dir,
        env: relayEnv,
        // The channel family keeps its state (token `.env`, inbox) beside the plugin, under the
        // server's own name — the same directory the plugin itself defaults to.
        stateDir: path.join(HOME, '.claude', 'channels', candidate.server),
        log: (...parts) => dlog('relay', ...parts),
    });
    relay.on('inbound', relayInbound);
    // The button answer from the plugin's own card: matched to the question by its id, exactly like
    // the text answer.
    relay.on('permission', ({ requestId, behavior }) => {
        const live = relayState();
        const id = String(requestId);
        const entry = live.pending && live.pending.get(id);
        if (!entry) {
            dlog('relay button answer has no waiting question', id, behavior,
                'waiting:', live.pending ? Array.from(live.pending.keys()).join(',') : 'none');
            return;
        }
        live.pending.delete(id);
        dlog('relay permission answer', id, behavior);
        entry.settle({ behavior: behavior === 'allow' ? 'allow' : 'deny', viaChannel: true });
    });
    const startedAt = Date.now();
    relay.on('exit', () => {
        const live = relayState();
        if (live.relay !== relay) return;
        live.relay = null;
        live.pending = new Map();
        // A plugin that dies while the switch says on is brought back, because the channel is meant
        // to outlive any single plugin process — and the sweep at start clears whatever it left. A
        // plugin that keeps dying quickly is not brought back for ever: five fast deaths in a row
        // stop the loop and say so, rather than quietly restarting every few seconds.
        const saved = readJson(RELAY_ON_FILE);
        // Ownership is re-read on every death: if the toggle has moved to another window since, this
        // one stands down instead of shooting the new owner's poller in rounds.
        if (!saved || saved.server !== server || saved.windowKey !== relayWindowKey()) {
            live.status = 'off';
            live.error = null;
            broadcast();
            return;
        }
        if (saved && saved.server === server) {
            live.restartStreak = Date.now() - startedAt < 60000 ? (live.restartStreak || 0) + 1 : 0;
            if (live.restartStreak >= 5) {
                live.status = 'error';
                live.error = 'the channel plugin keeps crashing; restarts stopped';
                broadcast();
                return;
            }
            live.status = 'starting';
            broadcast();
            setTimeout(() => {
                if (relayState().relay) return;
                startChannelRelay(server);
            }, 3000);
            return;
        }
        live.status = 'stopped';
        broadcast();
    });
    ensureRelayTimers();
    relayTouchPing();
    state.relay = relay;
    state.server = server;
    // The qualified name is what the CLI uses for the same server, and the model reads it in the tag.
    state.mcpServer = candidate.mcpServer;
    // A chat learned in an earlier window is the same chat: reloads must not deafen the first question.
    state.chatId = loadRelayChat(server);
    state.status = 'starting';
    state.error = null;
    rememberRelayOn(server);
    state.pending = new Map();
    relay
        .start()
        .then(() => {
            const live = relayState();
            if (live.relay !== relay) return;
            live.status = 'on';
            broadcast();
        })
        .catch((e) => {
            const live = relayState();
            if (live.relay !== relay) return;
            live.relay = null;
            live.status = 'error';
            live.error = (e && e.message) || String(e);
            dlog('relay start failed', live.error);
            broadcast();
        });
    return { ok: true };
}

function stopChannelRelay() {
    const state = relayState();
    if (!state.relay) return { ok: false, error: 'no relay is running' };
    const relay = state.relay;
    state.relay = null;
    state.status = 'off';
    state.error = null;
    forgetRelayOn();
    if (state.pending) {
        for (const entry of state.pending.values()) entry.settle(null);
        state.pending.clear();
    }
    relay.stop();
    relayDropPing();
    broadcast();
    return { ok: true };
}

// What the patched bundle wraps the host's permission callback with. The inner callback is the one
// that draws the dialog; this only adds a second place the same question can be answered from, and
// resolves with whichever answers first.
function wrapCanUseTool(inner, context) {
    const channelId = context && typeof context.channelId === 'string' ? context.channelId : null;
    return async function (toolName, input, options) {
        const state = relayState();
        const chat = state.chatId;
        if (!state.relay || state.status !== 'on' || !chat || typeof inner !== 'function') {
            // Why a question was not mirrored is a fact about this window, and the only place it can be
            // said is here: the dialog is the fallback either way, so nothing else would look wrong.
            dlog('canUseTool not mirrored', {
                tool: toolName,
                relay: Boolean(state.relay),
                status: state.status,
                chat: chat ? 'known' : 'unknown',
                inner: typeof inner,
            });
            return inner(toolName, input, options);
        }
        dlog('canUseTool mirrored', toolName);
        // The plugins' contract caps a request id at five letters (a-k, m-z — no 'l', for phone
        // autocorrect), because the answer rides a Telegram button whose callback data is capped at
        // 64 bytes. So the question gets a short id of its own; the toolUseID stays with the dialog.
        const shortId = Array.from(crypto.randomBytes(5))
            .map((b) => 'abcdefghijkmnopqrstuvwxyz'[b % 25])
            .join('');
        let settle;
        const fromChannel = new Promise((resolve) => {
            settle = resolve;
        });
        state.pending.set(shortId, { settle });
        // The question goes in the channel plugins' own contract: the plugin renders the card itself —
        // with Allow/Deny buttons, to the chats its allowlist admits — and answers with a
        // `notifications/claude/channel/permission` carrying this short id, which the relay's
        // permission event settles below. The text reply (y/n) keeps working beside the buttons
        // through the inbound path, so either shape of answer lands in the same queue.
        // The card the plugin draws has room for one line and an expansion, and both should read like
        // the action, not like its JSON: Bash reads as "$ <command>", everything else as "field: value"
        // lines. The full object stays in the debug log for when the difference matters.
        const human = readableInput(toolName, input);
        dlog('canUseTool input', toolName, human);
        // The card names the tab the question came from — with several tabs asking, "Bash" alone
        // does not say which conversation is waiting.
        const askedIn = findWebviewByChannel(channelId);
        const tabName = askedIn && askedIn.__ccxTitle ? askedIn.__ccxTitle : null;
        state.relay.sendPermissionRequest(
            shortId,
            tabName ? `${toolName} · ${tabName}` : toolName,
            human,
            human,
        );
        // Race the answers, not the lifetime of the IDE prompt. sendRequest removes its outstanding
        // request and sends cancel_request when this signal aborts. The CLI's original signal must
        // remain untouched: cancelling the losing dialog is not cancelling the tool execution.
        const dialogController = new AbortController();
        const signal = options && options.signal;
        const cancelDialog = () => dialogController.abort(signal && signal.reason);
        if (signal) {
            if (signal.aborted) cancelDialog();
            else signal.addEventListener('abort', cancelDialog, { once: true });
        }
        // The dialog's promise is kept rather than discarded: a channel that drops out of the race
        // settles it with nothing, and that is not an answer. When it happens the question stays
        // with the dialog, which is the fallback this wrapper promises. Waiting on the same promise
        // is what makes that work; calling `inner` again would open a second dialog.
        const fromDialog = inner(toolName, input, Object.assign({}, options, { signal: dialogController.signal }));
        let answer;
        try {
            answer = await Promise.race([fromDialog, fromChannel]);
            if (answer === null || answer === undefined) answer = await fromDialog;
            if (answer && answer.viaChannel) dialogController.abort('Answered via channel');
        } finally {
            state.pending.delete(shortId);
            if (signal) signal.removeEventListener('abort', cancelDialog);
        }
        // A deny needs words of its own — the SDK rejects a bare one, and "invalid permission result"
        // reaching the model is the failure mode that costs a whole round trip to notice.
        if (answer && answer.viaChannel) {
            return answer.behavior === 'allow'
                ? { behavior: 'allow' }
                : { behavior: 'deny', message: 'Denied via channel' };
        }
        // The dialog answered first: the channel message is left as it is, with one line saying so, so
        // that an answer nobody is waiting for any more is not mistaken for a live question.
        state.relay
            .send(chat, '↩︎ ' + toolName + ': decided in the IDE')
            .catch(() => {});
        return answer;
    };
}

// The input as a person would say it: the shell command as a command line, other tools as
// "field: value" over the meaningful fields. Flags and bookkeeping (timeouts, background switches)
// carry no vote in an approval and are left to the debug log.
function readableInput(toolName, input) {
    const obj = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    if (toolName === 'Bash' && typeof obj.command === 'string') {
        const lines = ['$ ' + obj.command];
        if (typeof obj.description === 'string' && obj.description) lines.push(obj.description);
        return lines.join('\n');
    }
    const lines = [];
    for (const [field, value] of Object.entries(obj)) {
        if (value == null || value === '' || value === false) continue;
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        lines.push(field + ': ' + (text.length > 200 ? text.slice(0, 200) + '…' : text));
    }
    return lines.join('\n') || toolName;
}

function describeForChannel(toolName, input) {
    let text = '';
    try {
        text = typeof input === 'string' ? input : JSON.stringify(input);
    } catch {
        text = String(input);
    }
    text = text.replace(/\s+/g, ' ').trim();
    return text.length > 300 ? toolName + ': ' + text.slice(0, 300) + '…' : text;
}

function attachPanel(panel) {
    // A panel is the first thing this window does with a session, which makes it the moment a channel
    // that was on before the reload is put back.
    setTimeout(() => {
        try {
            resumeRelayIfNeeded();
        } catch (e) {
            dlog('relay resume failed', (e && e.message) || String(e));
        }
    }, 3000);
    // Read once, before the dispose handler exists: the handler runs after VS Code has already
    // flagged the panel disposed, and by then every read of panel.webview throws — which used to
    // kill the handler before its cleanup and leave the dead panel in the list for good.
    const webview = readPanelWebview(panel);
    if (webview && !S.panels.has(panel)) {
        S.panels.set(panel, webview);
        try {
            panel.onDidDispose(() => {
                // A panel can launch multiple sessions before it closes.
                for (const [sessionId, entry] of sessionCapabilities) {
                    if (entry.webview === webview) revokeSessionCapability(sessionId);
                }
                S.panels.delete(panel);
                S.activeSessionByPanel.delete(panel);
            });
        } catch {}
    }
    ensureWatchers();
    decorate(panel);
}

module.exports = {
    renderScript,
    attachPanel,
    envFor,
    bindNativeProducer,
    observeNativeFrame,
    editorEnv,
    onChannelReady,
    wrapCanUseTool,
    startChannelRelay,
    stopChannelRelay,
    profileIcons,
    agentRunsPayload,
    agentTranscript,
    requestAgentStop,
    historyBeforeCompaction,
    stitchCompactions,
    replaceProgressBroker,
    closeProgressBroker,
    SessionProgressProjection,
};
