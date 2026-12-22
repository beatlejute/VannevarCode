// The "Switch model… → <model>" indicator after a page load. A hold only lives in the page that made
// the switch; a window the user reloaded (or closed and reopened) has none, and the first state push
// finds the replayed transcript already naming whatever the previous provider answered with — a label
// that then sits there for as long as the tab stays idle. The page cannot know a switch happened, but
// it can know the one thing that matters: the model the replay wrote is one the active profile never
// offered. That load is the tail end of a switch, and the indicator is held until the active backend
// answers for itself.   node test/model-indicator.test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

class El {
    constructor(tag) {
        this.tagName = tag;
        this.children = [];
        this.className = '';
        this.textContent = '';
        this.style = {};
        this.dataset = {};
        this.parentElement = null;
        this.onclick = null;
        this.offsetParent = {};
    }
    append(...nodes) { nodes.forEach((n) => this.appendChild(n)); }
    appendChild(n) { n.parentElement = this; this.children.push(n); return n; }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this); this.parentElement = null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains(n) { return n === this || this.children.some((c) => c.contains(n)); }
    addEventListener() {}
    removeEventListener() {}
    closest() { return null; }
    setAttribute() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0 }; }
}

const source = readFileSync(new URL('../runtime/webview.js', import.meta.url), 'utf8');

// Each test runs against its own freshly loaded page: the rule is about the FIRST state push a page
// ever sees, and a page sees exactly one of those.
function makePage(session) {
    const body = new El('body');
    const document = {
        body, head: new El('head'),
        createElement: (t) => new El(t),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {}, removeEventListener() {},
        createTreeWalker: () => ({ nextNode: () => null }),
        execCommand: () => true,
    };
    const timers = [];
    const window = {
        document,
        addEventListener() {}, removeEventListener() {},
        getSelection: () => null,
        innerWidth: 1000, innerHeight: 800,
        setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
        clearTimeout: (t) => { if (t) t.cleared = true; },
    };
    window.window = window;
    let listener = null;
    window.addEventListener = (type, fn) => { if (type === 'message') listener = fn; };
    const context = {
        window, document, console,
        setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
        navigator: { clipboard: { writeText: () => Promise.resolve() } },
        MutationObserver: class { observe() {} },
        Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
        NodeFilter: { SHOW_TEXT: 4 },
        acquireVsCodeApi: () => ({ postMessage() {}, getState: () => ({}), setState() {} }),
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(source, context);
    const ccx = context.window.__ccx;
    assert.ok(typeof ccx.onRegistry === 'function', 'page did not install window.__ccx');
    const handler = () => {};
    const modelRow = { id: 'model', label: 'Switch model…', trailingComponent: { props: { className: 'stock-model', children: 'stale' } } };
    const registry = {
        sections: new Map([['Model', [modelRow]]]),
        commandActions: new Map([['model', handler]]),
        registerAction(row, section, action) {
            const rows = this.sections.get(section) || [];
            const index = rows.findIndex((r) => r.id === row.id);
            if (index < 0) rows.push(row);
            else rows[index] = row;
            this.sections.set(section, rows);
            this.commandActions.set(row.id, action);
        },
        subscribe() {}, executeCommand() {},
    };
    const host = {
        commandRegistry: registry,
        comms: { connection: { value: {} } },
    };
    ccx.onRegistry(host, (type, props) => ({ type, props }), session);
    return {
        pushState: (d) => listener({ data: { type: 'ccx:state', ...d } }),
        modelLabel: (stock) => ccx.modelLabel(stock, session),
        modelRow: () => registry.sections.get('Model').find((r) => r.id === 'model'),
        modelHandler: () => registry.commandActions.get('model'),
        originalHandler: handler,
        ioMessage: () => listener({ data: { type: 'from-extension', message: { type: 'io_message', channelId: 'ch1', message: { type: 'assistant' } } } }),
    };
}

const GLM_MODELS = { opus: 'GLM-5.3-Flash[1m]', sonnet: 'GLM-5.3-Flash[1m]', haiku: 'GLM-5.3-Flash', fable: 'glm-5.3[1m]' };
const CODEX_MODELS = { opus: 'gpt-6.1-sol', sonnet: 'gpt-6-luna', haiku: 'gpt-6-luna', fable: 'gpt-6.1-sol' };

// 1. A load replaying a transcript the active profile never served: the indicator is held.
{
    const session = {
        messages: { value: [{ type: 'user', uuid: 'u1' }, { type: 'assistant', uuid: 'a1' }] },
        busy: { value: false },
        lastServedModel: { value: 'gpt-6.1-sol' },
        send: () => {},
    };
    const page = makePage(session);
    page.pushState({ active: 'glm', profiles: [], models: GLM_MODELS });
    assert.equal(session.lastServedModel.value, undefined, 'a foreign model on the first push must hold the indicator');
    // The active backend answers — a uuid the transcript did not hold — and the label reads its model.
    session.messages.value.push({ type: 'assistant', uuid: 'a2' });
    session.lastServedModel.value = 'GLM-5.3-Flash';
    page.ioMessage();
    assert.equal(session.lastServedModel.value, 'GLM-5.3-Flash', 'the active backend answer must end the hold');
}

// 2. The same load against the profile that did serve the transcript: the honest label stays.
{
    const session = {
        messages: { value: [{ type: 'user', uuid: 'u1' }, { type: 'assistant', uuid: 'a1' }] },
        busy: { value: false },
        lastServedModel: { value: 'gpt-6.1-sol' },
        send: () => {},
    };
    const page = makePage(session);
    page.pushState({ active: 'codex', profiles: [], models: CODEX_MODELS });
    assert.equal(session.lastServedModel.value, 'gpt-6.1-sol', 'a model of the active profile must stay readable on a load');
}

// 3. The transcript records what the backend answered; the profile names what is requested. The [1m]
//    window suffix and the case are the same model and must not read as foreign.
{
    const session = {
        messages: { value: [{ type: 'user', uuid: 'u1' }, { type: 'assistant', uuid: 'a1' }] },
        busy: { value: false },
        lastServedModel: { value: 'GLM-5.3-Flash' },
        send: () => {},
    };
    const page = makePage(session);
    page.pushState({ active: 'glm', profiles: [], models: GLM_MODELS });
    assert.equal(session.lastServedModel.value, 'GLM-5.3-Flash', 'a served name and its [1m] spelling are the same model');
}

// 4. No model list from the host — the stock claude profile sends none — means no verdict, and a
//    label the stock itself filled is never held on a guess.
{
    const session = {
        messages: { value: [{ type: 'user', uuid: 'u1' }, { type: 'assistant', uuid: 'a1' }] },
        busy: { value: false },
        lastServedModel: { value: 'claude-opus-5-5' },
        send: () => {},
    };
    const page = makePage(session);
    page.pushState({ active: 'claude', profiles: [], models: null });
    assert.equal(session.lastServedModel.value, 'claude-opus-5-5', 'without a profile model list the label is left alone');
}

// 5. A tier alias resolves against whichever profile is active, and a synthetic notice is no model:
//    neither can be foreign.
{
    for (const served of ['opus', '<synthetic>']) {
        const session = {
            messages: { value: [{ type: 'user', uuid: 'u1' }, { type: 'assistant', uuid: 'a1' }] },
            busy: { value: false },
            lastServedModel: { value: served },
            send: () => {},
        };
        const page = makePage(session);
        page.pushState({ active: 'glm', profiles: [], models: GLM_MODELS });
        assert.equal(session.lastServedModel.value, served, `"${served}" must not be held as a foreign model`);
    }
}

// A stale config label must not survive a profile switch, even with an empty served slot.
{
    const session = {
        messages: { value: [] }, busy: { value: false },
        modelSelection: { value: 'sonnet' }, lastServedModel: { value: undefined }, send() {},
    };
    const page = makePage(session);
    page.pushState({ active: 'codex', models: CODEX_MODELS });
    assert.equal(page.modelLabel('GLM-5.3-Flash[1m]'), 'gpt-6-luna');
    assert.equal(page.modelRow().trailingComponent.props.children, 'gpt-6-luna');
    assert.equal(page.modelRow().trailingComponent.props.className, 'stock-model');
    assert.notEqual(page.modelHandler(), page.originalHandler, 'Switch model must open the provider catalog');
    session.modelSelection.value = 'fable';
    assert.equal(page.modelLabel('GLM-5.3-Flash[1m]'), 'gpt-6.1-sol');
    page.pushState({ active: 'glm', models: GLM_MODELS });
    assert.equal(page.modelLabel('gpt-6.1-sol'), 'glm-5.3[1m]');
    session.modelSelection.value = 'custom-model';
    page.pushState({ active: 'glm', models: GLM_MODELS, sessionModel: 'custom-model' });
    assert.equal(page.modelLabel('old-model'), 'custom-model');
    session.modelSelection.value = 'foreign-model';
    page.pushState({ active: 'glm', models: GLM_MODELS, sessionModel: null, modelPreferences: { pinned: [], defaultModel: 'glm-default' } });
    assert.equal(page.modelLabel('Other model'), 'glm-default');
    page.pushState({ active: 'glm', models: GLM_MODELS, sessionModel: null, modelPreferences: { pinned: [], defaultModel: null } });
    assert.equal(page.modelLabel('deepseek-v4.1-flash'), GLM_MODELS.opus);
    page.pushState({ active: 'claude', models: null });
    assert.equal(page.modelLabel('Claude Opus'), 'Claude Opus');
}

// Execute the product patch against the shared props used by both composer placements.
{
    const patcher = readFileSync(new URL('../runtime/apply-patch.mjs', import.meta.url), 'utf8');
    const patches = vm.runInNewContext(patcher.slice(patcher.indexOf('const PATCHES = ['), patcher.indexOf('\n];', patcher.indexOf('const PATCHES = [')) + 3) + '\nPATCHES;', { HOST_REQUIRE: '', CHANNEL_INITIALIZED: /channelInitialized\(([\w$]+)\)\{/ });
    const patch = patches.find((p) => p.id === 'PATCH-WEBVIEW-MODEL-PILL');
    assert.ok(patch, 'the composer model pill must have its own patch');
    const session = { modelSelection: { value: 'fable' }, messages: { value: [] }, busy: { value: false }, send() {} };
    const page = makePage(session);
    const deepseek = { opus: 'deepseek-flash[1m]', sonnet: 'deepseek-flash[1m]', haiku: 'deepseek-flash', fable: 'deepseek-flash[1m]' };
    page.pushState({ active: 'deepseek', models: deepseek });
    for (const [s, props] of [['s', 'pill'], ['$', 'H0']]) {
        const code = `function render(${s},ownRow){let stale="gpt-6.1-sol[1m]",effort="Extra high",menu={isOpen:false};let ${props}={label:stale,address:false,effort:effort,ultracode:false,...{fastMode:false,...drawn({label:stale,effort:effort})},isOpen:menu.isOpen,onToggle:()=>{${s}.logEvent("model_pill_clicked",{})}};return ownRow?{...${props},ownRow:true}:${props}}`;
        const drawn = ({ label, effort }) => ({ label, effort });
        const matches = [...code.matchAll(new RegExp(patch.find.source, 'g'))];
        assert.equal(matches.length, 1, 'one shared props object covers both badge placements');
        const patched = code.replace(patch.find, patch.replace);
        assert.notEqual(patched, code);
        const stockRender = vm.runInNewContext(patched + ';render', { drawn });
        assert.equal(stockRender(session, false).label, 'gpt-6.1-sol[1m]', 'without the runtime the stock label remains available');
        let catalogOpens = 0;
        const render = vm.runInNewContext(patched + ';render', { drawn, __ccx: { openModelPicker: () => { catalogOpens++; }, modelPillLabel: (stock, currentSession) => {
            assert.equal(currentSession, session, 'the composer passes its own session');
            return page.modelLabel(stock);
        } } });
        for (const ownRow of [false, true]) {
            render(session, ownRow).onToggle();
            assert.equal(catalogOpens, ownRow ? 2 : 1, 'both composer placements open the provider catalog');
            assert.equal(render(session, ownRow).label, 'deepseek-flash[1m]');
            assert.equal(render(session, ownRow).effort, 'Extra high');
            session.modelSelection.value = 'haiku';
            assert.equal(render(session, ownRow).label, 'deepseek-flash');
            page.pushState({ active: 'codex', models: CODEX_MODELS });
            assert.equal(render(session, ownRow).label, 'gpt-6-luna');
            page.pushState({ active: 'claude', models: null });
            assert.equal(render(session, ownRow).label, 'gpt-6.1-sol[1m]');
            session.modelSelection.value = 'fable';
            page.pushState({ active: 'deepseek', models: deepseek });
        }
        let nativeLogs = 0;
        session.logEvent = () => { nativeLogs++; };
        const nativeRender = vm.runInNewContext(patched + ';render', { drawn, __ccx: { openModelPicker: () => false, modelLabel: () => 'ignored' } });
        nativeRender(session, false).onToggle();
        assert.equal(nativeLogs, 1, 'the native picker keeps its stock toggle when the catalog picker declines');
        assert.equal(code.replace(patch.find, patch.replace).replace(patch.find, patch.replace), patched, 'the patch must not wrap twice');
    }
}

console.log('\nOK — the model indicator resolves aliases against the active profile');
