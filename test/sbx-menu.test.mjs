import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { PATCHES } from '../runtime/apply-patch.mjs';

const source = readFileSync(new URL('../runtime/webview.js', import.meta.url), 'utf8');
const available = { available: true, enabled: true, selected: null };
const jsx = (tag, props) => ({ tag, props });
class Element {
    constructor(tag) { Object.assign(this, {tag, children:[], attrs:{}, dataset:{}, style:{}, value:'', textContent:''}); }
    appendChild(el) { this.children.push(el); el.parentElement = this; return el; }
    append(...els) { els.forEach(el => this.appendChild(el)); }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(e => e !== this); }
    replaceChildren(...els) { this.children = []; this.append(...els); }
    get nextElementSibling() { const els = this.parentElement.children; return els[els.indexOf(this) + 1]; }
    all() { return [this, ...this.children.flatMap(el => el.all())]; }
    contains(el) { return this.all().includes(el); }
    setAttribute(k,v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    querySelectorAll(sel) {
        return this.all().slice(1).filter(el => sel === '[role="dialog"][aria-labelledby]' ? el.attrs.role === 'dialog' && el.attrs['aria-labelledby'] :
            sel.startsWith('.') ? el.className === sel.slice(1) : el.tag === sel);
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    focus() {} closest() { return null; } addEventListener() {} removeEventListener() {}
}
function page() {
    const body = new Element('body'), listeners = {}, posts = [];
    const document = {body, head:new Element('head'), createElement:tag => new Element(tag),
        getElementById:id => body.all().find(el => el.id === id), querySelectorAll:s => body.querySelectorAll(s),
        querySelector:s => body.querySelector(s), createTreeWalker:() => ({nextNode:() => null}), addEventListener(){}, removeEventListener(){}};
    const window = {document, addEventListener:(k,fn) => { listeners[k] = fn; }, removeEventListener(){}, getSelection:() => null};
    vm.runInNewContext(source, {window, document, console, navigator:{}, NodeFilter:{SHOW_TEXT:4}, MutationObserver:class {observe(){}},
        setTimeout:() => 1, clearTimeout(){}, acquireVsCodeApi:() => ({postMessage:m => posts.push({...m}), getState(){}, setState(){}})});
    const api = window.__ccx, registry = {sections:new Map(), commandActions:new Map(),
        registerAction(row,section,fn) { this.unregisterAction(row.id,section); this.sections.get(section).push(row); this.commandActions.set(row.id,fn); },
        unregisterAction(id,section) { this.sections.set(section,(this.sections.get(section) || []).filter(r => r.id !== id)); this.commandActions.delete(id); }};
    registry.registerAction({id:'model',label:'Switch model'},'Model',()=>{});
    api.onRegistry({commandRegistry:registry},jsx,{busy:{value:false},messages:{value:[]}});
    const push = data => listeners.message({data});
    return {api, body, posts, push, state:d => push({type:'ccx:state',sessionId:'chat',...d}),
        row:id => registry.sections.get('Model').find(r => r.id === id), open:id => registry.commandActions.get(id)(),
        buttons:() => body.querySelectorAll('button')};
}
const text = el => el.all().map(e => e.textContent).join(' ');
function nativeDialog(body, title) {
    const dialog = body.appendChild(new Element('div'));
    const heading = dialog.appendChild(new Element('div')).appendChild(new Element('h3'));
    heading.textContent = title; heading.id = title + '-title';
    dialog.setAttribute('role','dialog'); dialog.setAttribute('aria-labelledby',heading.id);
    return dialog.appendChild(new Element('div'));
}
test('Sandbox opt-in is host-confirmed, scoped to the native dialog and leaves its controls intact', () => {
    const p = page(), other = nativeDialog(p.body,'Permissions'), sandbox = nativeDialog(p.body,'Sandbox');
    const mode = sandbox.appendChild(new Element('button'));
    p.state({});
    const unavailable = sandbox.querySelector('input');
    assert.ok(unavailable?.disabled); assert.match(text(sandbox),/sbx is unavailable/i);
    unavailable.onchange(); assert.ok(!p.posts.some(m => m.type === 'ccx:sbxEnable'));
    const off = {...available,enabled:false};
    p.state({sbx:off}); p.state({sbx:off});
    assert.equal(sandbox.querySelectorAll('input').length,1); assert.equal(other.children.length,0);
    const checkbox = sandbox.querySelector('input'); assert.equal(checkbox.type,'checkbox'); assert.equal(checkbox.checked,false);
    assert.match(text(sandbox),/sbx/i); assert.equal(p.row('ccx-environment'),undefined);
    checkbox.checked = true; checkbox.onchange(); assert.deepEqual(p.posts.at(-1),{type:'ccx:sbxEnable',enabled:true});
    assert.equal(p.row('ccx-environment'),undefined);
    p.state({sbx:available}); assert.equal(checkbox.checked,true);
    checkbox.checked = false; checkbox.onchange(); assert.deepEqual(p.posts.at(-1),{type:'ccx:sbxEnable',enabled:false});
    p.state({sbx:{available:false,enabled:false,selected:null,reason:'Executable not found'}});
    assert.equal(sandbox.children[0],mode); assert.equal(sandbox.querySelector('input'),checkbox);
    assert.equal(checkbox.disabled,true); assert.match(text(sandbox),/Executable not found/); assert.equal(p.row('ccx-environment'),undefined);
});
test('Environment precedes the CLI, preserving native model and effort order', () => {
    const patch = PATCHES.find(p => p.id === 'PATCH-WEBVIEW-ACTION-ORDER');
    const stock = '["model","effort-level","ultracode","toggle-thinking","account-usage"]';
    const ids = vm.runInNewContext(stock.replace(patch.find,patch.replace));
    assert.equal(ids[0],'ccx-environment'); assert.equal(ids[1],'ccx-cli');
    assert.deepEqual(Array.from(ids.filter(id => !id.startsWith('ccx-'))),JSON.parse(stock));
});
test('Environment lists host first, separates inaccessible rows and never changes selection on click', () => {
    const p = page(); p.state({sbx:available}); p.open('ccx-environment');
    assert.equal(p.posts.at(-1).type,'ccx:sbxList');
    const reply = {type:'ccx:sbxList',rows:[{name:'locked',enabled:false,path:'/locked',reason:'Not mounted'},
        {name:'<lab>',enabled:true,path:'/lab'},{name:'offline',enabled:false}]};
    p.push(reply);
    const choices = p.buttons(); assert.equal(choices.length,4);
    const [host,lab,locked,offline] = choices;
    assert.match(text(host),/Host/i); assert.match(text(lab),/<lab>/);
    assert.equal(lab.children.at(-1)?.textContent,'/lab');
    assert.equal(locked.children.at(-1)?.textContent,'/locked · Inaccessible: Not mounted');
    assert.equal(locked.disabled,true); assert.match(text(locked),/Not mounted/); assert.equal(offline.disabled,true); assert.match(text(offline),/inaccessible/i);
    assert.equal(p.posts.some(m => m.type === 'ccx:sbxSelect'),false);
    lab.onclick(); assert.deepEqual(p.posts.at(-1),{type:'ccx:sbxSelect',name:'<lab>'});
    assert.equal(p.row('ccx-environment').trailingComponent.props.children,'Host');
    p.state({sbx:{...available,selected:'<lab>'}}); assert.equal(p.row('ccx-environment').trailingComponent.props.children,'<lab>');
    p.open('ccx-environment'); p.push({type:'ccx:sbxList',error:'List unavailable'});
    assert.match(text(p.body),/List unavailable/); p.buttons().find(el => /Host/i.test(text(el))).onclick();
    assert.deepEqual(p.posts.at(-1),{type:'ccx:sbxSelect',name:null});
    p.open('ccx-environment'); p.state({sbx:{...available,enabled:false}}); p.push(reply);
    assert.equal(p.row('ccx-environment'),undefined); assert.equal(p.buttons().length,0);
});
test('Pi-only and Claude-only hide the CLI choice and nested tabs, not providers or models', () => {
    const p = page(), profiles = [{name:'native'},{name:'pi:example'}];
    for (const pi of [true,false]) {
        const cli = pi ? 'pi' : 'claude', active = pi ? 'pi:example' : 'native';
        p.state({piAvailable:pi,claudeAvailable:!pi,active,profiles,sessionModel:'alpha',models:{opus:'alpha'},piServerNames:['pi_test']});
        assert.equal(p.row('ccx-cli'),undefined); assert.ok(p.row('model'));
        assert.equal(p.api.mcpTab(pi?'native':'pi_test'),cli);
        assert.equal(p.api.mcpInitial(pi?'native':'pi_test',cli),undefined);
        assert.equal(p.api.mcpTabs(jsx,cli,()=>{}),null);
        p.open('ccx-health'); assert.equal(p.body.querySelector('.ccx-prov-tabs'),null); assert.match(text(p.body),pi?/example/:/native/);
        p.open('ccx-provider'); assert.ok(p.body.all().some(e => e.textContent === (pi?'example':'native')));
        p.open('model'); assert.equal(p.posts.at(-1).type,'ccx:models'); assert.equal(p.posts.at(-1).profile,active);
    }
    p.state({piAvailable:true}); assert.ok(p.row('ccx-cli')); assert.ok(p.api.mcpTabs(jsx,'claude',()=>{}));
});
test('a sandbox chat may expose bypass permissions without enabling them on the host', () => {
    const p = page();
    const config = { value: { allowDangerouslySkipPermissions: false } };
    const session = { send() {}, connection: { value: { config } }, busy: { value: false }, messages: { value: [] } };
    p.api.onRegistry({ commandRegistry: p.registry }, jsx, session);
    p.state({ sbx: available });
    assert.equal(p.api.sandboxBypassAllowed(), false);
    assert.equal(config.value.allowDangerouslySkipPermissions, false);
    p.state({ sbx: { ...available, selected: 'lab' } });
    assert.equal(p.api.sandboxBypassAllowed(), true);
    assert.equal(config.value.allowDangerouslySkipPermissions, true);
    p.state({ sbx: available });
    assert.equal(p.api.sandboxBypassAllowed(), false);
    assert.equal(config.value.allowDangerouslySkipPermissions, false);
});
