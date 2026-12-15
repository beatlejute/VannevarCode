import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
class El {
    constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.dataset = {}; this.value = ''; }
    appendChild(n) { n.parentElement = this; this.children.push(n); return n; }
    append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(n => n !== this); }
    replaceChildren() { this.children = []; }
    focus() {} setAttribute() {} addEventListener() {} removeEventListener() {}
    querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; }
    contains(n) { return n === this || this.children.some(c => c.contains(n)); }
}
function page() {
    const document = { body: new El('body'), head: new El('head'), activeElement: new El('input'),
        createElement: t => new El(t), querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, removeEventListener() {}, createTreeWalker: () => ({ nextNode: () => null }) };
    const listeners = {}, posts = [], calls = [];
    const window = { document, addEventListener: (key, fn) => { listeners[key] = fn; }, removeEventListener() {}, getSelection: () => null };
    const context = { window, document, console, setTimeout: () => 1, clearTimeout() {}, navigator: {},
        MutationObserver: class { observe() {} }, NodeFilter: { SHOW_TEXT: 4 },
        acquireVsCodeApi: () => ({ postMessage: m => posts.push(m), getState: () => ({}), setState() {} }) };
    vm.runInNewContext(readFileSync(new URL('../runtime/webview.js', import.meta.url), 'utf8'), context);
    const registry = { sections: new Map([['Model', [{ id: 'model', label: 'Switch model' }]]]),
        commandActions: new Map([['model', () => {}]]), registerAction(row, section, handler) {
            const rows = this.sections.get(section) || [];
            const i = rows.findIndex(r => r.id === row.id); if (i < 0) rows.push(row); else rows[i] = row;
            this.sections.set(section, rows); this.commandActions.set(row.id, handler);
        }, subscribe() {} };
    const session = { send() {}, busy: { value: false }, messages: { value: [] }, modelSelection: { value: 'alpha' },
        claudeConfig: { value: { models: [] } }, async setModel(row) { calls.push(row.value); return true; } };
    window.__ccx.onRegistry({ commandRegistry: registry }, (tag, props) => ({ tag, props }), session);
    const push = d => listeners.message({ data: d });
    push({ type: 'ccx:state', active: 'provider', sessionId: 's1', models: { opus: 'alpha' }, modelPreferences: { pinned: ['beta'], defaultModel: 'alpha' } });
    const all = () => { const out = []; const walk = e => { out.push(e); e.children.forEach(walk); }; walk(document.body); return out; };
    return { push, posts, calls, session, all, open: () => registry.commandActions.get('model')(),
        reregister: () => registry.registerAction({ id: 'model', label: 'Switch model' }, 'Model', () => {}) };
}
function answer(p) {
    const req = p.posts.findLast(m => m.type === 'ccx:models');
    assert.ok(req, 'Switch model must request the provider catalog');
    p.push({ type: 'ccx:modelsResult', requestId: req.requestId, profile: 'provider', available: true,
        preferences: { pinned: ['beta'], defaultModel: 'alpha' }, models: [
            { id: 'alpha', name: 'Alpha', pricing: { input: 1, output: 2, currency: 'USD', unit: '1M tokens' } },
            { id: 'beta', name: '<script>Beta</script>' },
        ] });
    return req;
}
test('native model re-registration cannot replace the catalog handler', () => {
    const p = page(); p.reregister(); p.open(); answer(p);
    assert.ok(p.all().some(e => e.dataset.modelId === 'beta'));
});
test('native Anthropic profile keeps its stock model action', () => {
    const p = page();
    p.push({ type: 'ccx:state', active: 'claude', sessionId: 's1', models: null, modelPreferences: { pinned: [], defaultModel: null } });
    p.posts.length = 0;
    p.open();
    assert.equal(p.posts.some(m => m.type === 'ccx:models'), false);
    assert.equal(p.all().some(e => e.className === 'ccx-box ccx-model-box'), false);
});
test('picker requests catalog, pins first and displays trustworthy price units', () => {
    const p = page(); p.open(); answer(p);
    const choices = p.all().filter(e => e.dataset.modelId);
    assert.deepEqual(choices.map(e => e.dataset.modelId), ['beta', 'alpha']);
    assert.ok(p.all().some(e => String(e.textContent).includes('USD')));
    assert.ok(p.all().some(e => String(e.textContent).includes('1M tokens')));
    assert.ok(p.all().some(e => e.textContent === '<script>Beta</script>'));
    assert.ok(!p.all().some(e => String(e.textContent).includes('Price unknown')), 'unknown price is omitted');
});
test('selection sends exact ID, while pin and default do not select a model', async () => {
    const p = page(); p.open(); answer(p);
    await p.all().find(e => e.dataset.modelId === 'beta').onclick();
    assert.deepEqual(p.calls, ['beta']);
    assert.ok(p.posts.some(m => m.type === 'ccx:modelSelected' && m.model === 'beta' && m.profile === 'provider'));
    p.open(); answer(p);
    p.all().find(e => e.title === 'Unpin beta').onclick();
    p.all().find(e => e.title === 'Set beta as default').onclick();
    assert.deepEqual(p.calls, ['beta']);
    assert.ok(p.posts.some(m => m.type === 'ccx:modelPreference' && m.action === 'unpin' && m.id === 'beta'));
    assert.ok(p.posts.some(m => m.type === 'ccx:modelPreference' && m.action === 'default' && m.id === 'beta'));
});
test('stale catalog is ignored and a running tab can switch model', async () => {
    const p = page(); p.open(); const req = answer(p);
    p.push({ type: 'ccx:modelsResult', requestId: req.requestId - 1, profile: 'provider', available: true, models: [{ id: 'stale', name: 'stale' }] });
    assert.equal(p.all().some(e => e.dataset.modelId === 'stale'), false);
    p.session.busy.value = true;
    await p.all().find(e => e.dataset.modelId === 'beta').onclick();
    assert.deepEqual(p.calls, ['beta']);
});
test('search filters by exact ID and manual entry works when discovery fails', async () => {
    const p = page(); p.open(); const req = answer(p);
    const input = p.all().find(e => e.tagName === 'input');
    input.value = 'beta'; input.oninput();
    assert.deepEqual(p.all().filter(e => e.dataset.modelId).map(e => e.dataset.modelId), ['beta']);
    p.push({ type: 'ccx:modelsResult', requestId: req.requestId, profile: 'provider', available: false, models: [] });
    input.value = 'custom/any-model';
    await p.all().find(e => e.textContent === 'Use exact model ID').onclick();
    assert.deepEqual(p.calls, ['custom/any-model']);
});
test('negative confirmation keeps picker open and session replacement invalidates old controls', async () => {
    const p = page(); p.open(); answer(p);
    p.session.setModel = async () => false;
    await p.all().find(e => e.dataset.modelId === 'beta').onclick();
    assert.ok(p.all().some(e => e.textContent === 'Model change was not confirmed.'));
    const oldChoice = p.all().find(e => e.dataset.modelId === 'beta');
    p.session.setModel = async row => { p.calls.push(row.value); return true; };
    p.push({ type: 'ccx:state', active: 'provider', sessionId: 's2', models: { opus: 'alpha' } });
    await oldChoice.onclick();
    assert.deepEqual(p.calls, []);
});
test('an old pending selection cannot close a newly opened picker', async () => {
    const p = page(); p.open(); answer(p);
    let confirm;
    p.session.setModel = () => new Promise(resolve => { confirm = resolve; });
    const selection = p.all().find(e => e.dataset.modelId === 'beta').onclick();
    p.open(); answer(p);
    confirm(true); await selection;
    assert.ok(p.all().some(e => e.className === 'ccx-box ccx-model-box'));
});
