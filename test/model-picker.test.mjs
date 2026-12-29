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
function page(schedule = () => 1) {
    const document = { body: new El('body'), head: new El('head'), activeElement: new El('input'),
        createElement: t => new El(t), querySelector: () => null, querySelectorAll: () => [],
        addEventListener() {}, removeEventListener() {}, createTreeWalker: () => ({ nextNode: () => null }) };
    const listeners = {}, posts = [], calls = [];
    const window = { document, addEventListener: (key, fn) => { listeners[key] = fn; }, removeEventListener() {}, getSelection: () => null };
    const context = { window, document, console, setTimeout: schedule, clearTimeout() {}, navigator: {},
        MutationObserver: class { observe() {} }, NodeFilter: { SHOW_TEXT: 4 },
        acquireVsCodeApi: () => ({ postMessage: m => posts.push(m), getState: () => ({}), setState() {} }) };
    vm.runInNewContext(readFileSync(new URL('../runtime/webview.js', import.meta.url), 'utf8'), context);
    const registry = { sections: new Map([['Model', [{ id: 'model', label: 'Switch model' }]]]),
        commandActions: new Map([['model', () => {}]]), registerAction(row, section, handler) {
            const rows = this.sections.get(section) || [];
            const i = rows.findIndex(r => r.id === row.id); if (i < 0) rows.push(row); else rows[i] = row;
            this.sections.set(section, rows); this.commandActions.set(row.id, handler);
        }, unregisterAction(id,section) {
            this.sections.set(section,this.sections.get(section).filter(row=>row.id!==id));this.commandActions.delete(id);
        }, subscribe() {} };
    const session = { send() {}, busy: { value: false }, messages: { value: [] }, modelSelection: { value: 'alpha' },
        claudeConfig: { value: { models: [] } }, async setModel(row) { calls.push(row.value); return true; } };
    window.__ccx.onRegistry({ commandRegistry: registry }, (tag, props) => ({ tag, props }), session);
    const push = d => listeners.message({ data: d });
    push({ type: 'ccx:state', active: 'provider', sessionId: 's1', models: { opus: 'alpha' }, modelPreferences: { pinned: ['beta'], defaultModel: 'alpha' } });
    const all = () => { const out = []; const walk = e => { out.push(e); e.children.forEach(walk); }; walk(document.body); return out; };
    return { registry, push, posts, calls, session, all, api:window.__ccx, effort:()=>window.__ccx.effortControls(session), post:window.acquireVsCodeApi().postMessage, pill: () => window.__ccx.modelPillLabel('alpha',session), cli: () => registry.commandActions.get('ccx-cli')(), open: () => registry.commandActions.get('model')(),
        reregister: (handler = () => {}) => registry.registerAction({ id: 'model', label: 'Switch model' }, 'Model', handler) };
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

test('Pi star configures new chats without switching the current chat', async () => {
    const p = page();
    p.push({type:'ccx:state',active:'provider',profiles:[{name:'pi:example',model:'x'}],sessionId:'s1'});
    p.cli();
    p.all().filter(e => e.className === 'ccx-star')[1].onclick({ stopPropagation() {} });
    p.all().find(e => e.className === 'ccx-row').onclick();
    const req = p.posts.findLast(m => m.type === 'ccx:models');
    assert.equal(req.profile,'pi:example');
    p.push({type:'ccx:modelsResult', profile:req.profile, requestId:req.requestId, available:true, models:[{id:'x',name:'x'}]});
    await p.all().find(e => e.dataset.modelId === 'x').onclick();
    assert.equal(p.posts.at(-1).type, 'ccx:setDefaultCli');
    assert.equal(p.posts.at(-1).model, 'x');
    assert.ok(!p.posts.some(m => m.type === 'ccx:apply'));
});

test('choosing another CLI uses its default provider and model when set', () => {
    const p=page();
    const make=(active,defaultCli,defaultProfile='claude-profile')=>({type:'ccx:state',active,sessionId:'s1',sessionModel:'glm',piAvailable:true,defaultCli,defaultProfile,profiles:[{name:'claude-profile',model:'sonnet'},{name:'pi:zai',model:'glm'},{name:'pi:other',model:'flash'}]});
    p.push(make('claude-profile',{cli:'claude',provider:'zai',model:'glm'}));
    p.posts.length=0;p.cli();
    let rows=p.all().filter(e=>e.className==='ccx-row');assert.equal(rows.length,2);
    rows[1].onclick();
    assert.equal(p.posts.at(-1).type,'ccx:apply');assert.equal(p.posts.at(-1).name,'pi:zai');assert.equal(p.posts.at(-1).model,'glm');
    assert(!p.all().some(e=>e.textContent==='API provider'),'saved Pi route must not open a provider picker');
    p.push(make('pi:zai',{cli:'pi',provider:'zai',model:'glm'}));
    p.posts.length=0;p.cli();
    rows=p.all().filter(e=>e.className==='ccx-row');rows[0].onclick();
    assert.equal(p.posts.at(-1).type,'ccx:apply');assert.equal(p.posts.at(-1).name,'claude-profile');
    assert(!p.all().some(e=>e.textContent==='API provider'),'Claude must use its default provider without another picker');
    p.push(make('claude-profile',{cli:'claude',provider:'zai'}));
    p.posts.length=0;p.cli();
    rows=p.all().filter(e=>e.className==='ccx-row');rows[1].onclick();
    assert.equal(p.posts.at(-1).type,'ccx:models');assert.equal(p.posts.at(-1).profile,'pi:zai');
    assert(!p.all().some(e=>e.textContent==='API provider'),'a known default provider opens its model picker');
    p.push(make('claude-profile',{cli:'claude'},null));
    p.posts.length=0;p.cli();
    rows=p.all().filter(e=>e.className==='ccx-row');rows[1].onclick();
    assert.equal(p.posts.length,0,'no default Pi provider must not apply implicitly');
    assert(p.all().some(e=>e.textContent==='API provider'),'a missing Pi provider still asks for one');
    p.push(make('claude-profile',{cli:'claude',provider:'zai',model:'glm'},null));
    p.posts.length=0;p.cli();
    rows=p.all().filter(e=>e.className==='ccx-row');rows[0].onclick();
    assert.equal(p.posts.length,0,'no default Claude provider must not apply implicitly');
    assert(p.all().some(e=>e.textContent==='API provider'),'a missing Claude provider still asks for one');
    p.push(make('claude-profile',{cli:'claude',provider:'zai',model:'glm'}));
    p.posts.length=0;p.cli();
    rows=p.all().filter(e=>e.className==='ccx-row');rows[0].onclick();
    assert.equal(p.posts.length,0,'the active CLI keeps its existing provider picker behavior');
    assert(p.all().some(e=>e.textContent==='API provider'));
});

test('Pi model menu does not replace the native Claude action', () => {
    const p = page();
    let calls = 0;
    p.reregister(() => calls++);
    p.push({type:'ccx:state', active:'pi:one',sessionModel:'x',models:{opus:'x'}, sessionId:'s1'});
    p.push({type:'ccx:state', active:'claude', sessionId:'s1'});
    p.open();
    assert.equal(calls, 1);
});

test('composer renders the new exact ID during the native synchronous change, before host acknowledgement', async () => {
    const p = page();
    p.push({type:'ccx:state',active:'opencode',sessionId:'s1',models:{opus:'deepseek'},modelPreferences:{defaultModel:'deepseek'}});
    const drawn = [];
    p.session.setModel = async row => {
        p.session.modelSelection.value = row.value;
        drawn.push(p.pill());
        return true;
    };
    for (const value of ['other-model','custom/exact']) {
        p.open();
        const input = p.all().find(e => e.tagName === 'input');
        input.value = value;
        await p.all().find(e => e.textContent === 'Use exact model ID').onclick();
        assert.equal(drawn.at(-1), 'Claude · opencode · ' + value);
        assert.equal(p.pill(),drawn.at(-1));
    }
    p.push({type:'ccx:state',active:'another',sessionId:'s1',models:{opus:'new-default'}});
    assert.equal(p.pill(),'Claude · another · new-default');
});

test('wrong channel, pending selection and contradictory root reply cannot dispatch a user message',async()=>{
    const p=page();
    const user={type:'io_message',channelId:'main',message:{type:'user',message:{role:'user',content:'hello'}}};
    const sent=()=>p.posts.filter(m=>m===user).length;
    p.post({type:'launch_claude',channelId:'main'});
    p.push({type:'ccx:route',channelId:'other',profile:'provider',model:'alpha'});
    p.post(user); assert.equal(sent(),0);
    p.push({type:'ccx:route',channelId:'main',profile:'provider',model:'alpha'});
    await p.post(user);assert.equal(sent(),0);
    p.session.connection={value:{getAppliedSettings:async()=>({model:'alpha'})}};
    await p.post(user);assert.equal(sent(),1);
    const reply=parent=>p.push({type:'from-extension',message:{type:'io_message',channelId:'main',message:{type:'assistant',parent_tool_use_id:parent,message:{model:'wrong'}}}});
    reply('child');await p.post(user);assert.equal(sent(),2);
    reply(null);await p.post(user);assert.equal(sent(),2);
    assert.match(p.pill(),/wrong/);
});

test('applied settings must match before the message leaves the webview',async()=>{
    const p=page();
    const user={type:'io_message',channelId:'main',message:{type:'user'}};
    p.post({type:'launch_claude',channelId:'main'});
    p.push({type:'ccx:route',channelId:'main',profile:'provider',model:'alpha'});
    let applied;
    p.session.connection={value:{getAppliedSettings:async()=>applied}};
    await p.post(user);
    applied={model:'wrong'};await p.post(user);
    assert(!p.posts.includes(user));
    applied={model:'alpha'};await p.post(user);
    assert.equal(p.posts.filter(m=>m===user).length,1);
    const cancelled=p.post(user);
    p.post({type:'interrupt_claude',channelId:'main'});
    await cancelled;
    assert.equal(p.posts.filter(m=>m===user).length,1);
    const late=p.post(user);
    p.post({type:'launch_claude',channelId:'main'});
    await late;
    assert.equal(p.posts.filter(m=>m===user).length,1);
});

test('a stalled model check does not block sending and a late mismatch cannot unsend it',async()=>{
    let expire, resolve;
    const p=page((fn,ms)=>{ if(ms===4000) expire=fn; return 1; });
    const user={type:'io_message',channelId:'main',message:{type:'user'}};
    p.post({type:'launch_claude',channelId:'main'});
    p.push({type:'ccx:route',channelId:'main',profile:'provider',model:'alpha'});
    p.session.connection={value:{getAppliedSettings:()=>new Promise(r=>{resolve=r;})}};
    p.session.busy.value=true;
    let reason;
    p.session.noteUnsent=msg=>{reason=msg;p.session.busy.value=false;};
    const pending=p.post(user);
    assert.equal(typeof expire,'function');expire();await pending;
    assert.equal(reason,undefined,'a verification timeout must not mark the message unsent');
    assert.equal(p.posts.filter(m=>m===user).length,1,'the message is sent after the verification deadline');
    resolve({model:'wrong'});await Promise.resolve();
    assert.equal(p.posts.filter(m=>m===user).length,1,'late settings cannot resend or unsend it');
});

test('Beam survives draft ID replacement during setModel and a delayed launch default',async()=>{
    const p=page();
    const push=id=>p.push({type:'ccx:state',active:'opencode',sessionId:id,models:{opus:'deepseek'}});
    const start=()=>p.push({type:'ccx:route',channelId:'next',profile:'opencode',model:'deepseek',draftFrom:'draft',sessionId:'real'});
    push('draft');p.post({type:'launch_claude',channelId:'first'});
    p.session.connection={value:{getAppliedSettings:async()=>({model:'beam-contributor'})}};
    p.session.setModel=async row=>{
        p.session.modelSelection.value=row.value;
        p.post({type:'launch_claude',channelId:'next',resume:'draft'});
        start();push('real');return true;
    };
    p.open();const input=p.all().find(e=>e.tagName==='input');input.value='beam-contributor';
    await p.all().find(e=>e.textContent==='Use exact model ID').onclick();
    start();
    assert.equal(p.pill(),'Claude · opencode · beam-contributor');
    const user={type:'io_message',channelId:'next',message:{type:'user'}};
    await p.post(user);assert.equal(p.posts.filter(m=>m===user).length,1);
    assert.equal(p.posts.findLast(m=>m.type==='ccx:modelSelected').sessionId,'real');
});

test('confirmed draft pick survives a new launch only for its matching draft',async()=>{
    const p=page();
    p.post({type:'launch_claude',channelId:'old',resume:'s1'});
    p.push({type:'ccx:route',channelId:'old',profile:'provider',model:'alpha',sessionId:'s1'});
    p.session.connection={value:{getAppliedSettings:async()=>({model:'beta'})}};
    p.open();answer(p);await p.all().find(e=>e.dataset.modelId==='beta').onclick();
    p.post({type:'launch_claude',channelId:'next',resume:'s1'});
    p.push({type:'ccx:route',channelId:'next',profile:'provider',model:'alpha',draftFrom:'s1',sessionId:'real'});
    const user={type:'io_message',channelId:'next',message:{type:'user'}};
    await p.post(user);assert.equal(p.posts.filter(m=>m===user).length,1);
    p.post({type:'launch_claude',channelId:'new'});
    p.push({type:'ccx:route',channelId:'new',profile:'provider',model:'alpha',sessionId:'different'});
    assert.equal(p.pill(),'Claude · provider · alpha');
});

test('Pi effort uses only confirmed levels and restores stock Claude controls',async()=>{
    const p=page();
    p.session.effortLevel={value:'xhigh'};
    p.session.ultracodeAvailable={value:true};
    p.session.ultracodeActive={value:true};
    p.post({type:'launch_claude',channelId:'pi'});
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',sessionModel:'glm',models:{opus:'glm'}});
    p.push({type:'ccx:route',channelId:'pi',profile:'pi:zai',model:'glm',sessionId:'s1',effortKey:'k'});
    const probe=p.posts.findLast(m=>m.type==='ccx:effort');
    assert.equal(probe.level,'xhigh');
    assert.equal(p.effort().ultracodeAvailable.value,false);
    assert.equal(p.effort().info.supportsEffort,false);
    const reply={...probe,levels:['low','high','max'],level:'max'};
    p.push(reply);
    assert.equal(p.effort().effortLevel.value,'max');
    assert.deepEqual(Array.from(p.effort().info.supportedEffortLevels),reply.levels);
    p.effort().setEffortLevel('high');
    const change=p.posts.at(-1);assert.equal(change.level,'high');
    p.push({...reply,seq:change.seq,level:'high'});p.push(reply);
    assert.equal(p.effort().effortLevel.value,'high');
    p.push({type:'ccx:state',active:'claude',sessionId:'s1'});
    assert.equal(p.effort(),p.session);
    assert.equal(p.session.effortLevel.value,'xhigh');
});

test('third-party Claude uses exact model levels and CLI readback, not the requested level',async()=>{
    const p=page();
    p.session.claudeConfig.value.models=[{value:'alpha',supportsEffort:true,supportedEffortLevels:['low','high','max']}];
    p.session.effortLevel={value:'max'};
    p.session.setEffortLevel=async level=>{p.session.effortLevel.value=level;};
    let applied={model:'alpha',effort:'low',ultracodeAvailable:true,ultracode:false};
    p.session.connection={value:{getAppliedSettings:async()=>applied}};
    p.post({type:'launch_claude',channelId:'main'});
    p.push({type:'ccx:route',channelId:'main',profile:'provider',model:'alpha',thirdParty:true});
    p.push({type:'ccx:appliedEffort',channelId:'main',profile:'provider',model:'alpha',applied});
    p.open();const req=p.posts.findLast(m=>m.type==='ccx:models');
    p.push({type:'ccx:modelsResult',requestId:req.requestId,profile:'provider',available:true,models:[{id:'alpha',effortLevels:['low','high']}]});
    assert.deepEqual(Array.from(p.effort().info.supportedEffortLevels),['low','high']);
    assert.equal(p.effort().effortLevel.value,'low');
    assert.equal(p.effort().ultracodeAvailable.value,true);
    await p.effort().setEffortLevel('high');
    assert.equal(p.effort().effortLevel.value,'low');
    applied={model:'alpha',effort:'high',ultracodeAvailable:false};
    await p.effort().setEffortLevel('high');
    assert.equal(p.effort().effortLevel.value,'high');
    assert.equal(p.effort().ultracodeAvailable.value,false);
    p.push({type:'ccx:state',active:'claude',sessionId:'s1'});
    assert.equal(p.effort(),p.session);
});

test('a pending Claude effort confirmation does not block sending',async()=>{
    const timers=[];
    const p=page((fn,ms)=>{ timers.push({fn,ms}); return timers.length; });
    p.session.claudeConfig.value.models=[{value:'alpha',supportsEffort:true,supportedEffortLevels:['low','high']}];
    p.session.effortLevel={value:'low'};
    p.session.setEffortLevel=async level=>{p.session.effortLevel.value=level;};
    let resolveSettings,calls=0;
    p.session.connection={value:{getAppliedSettings:()=>{calls+=1;return calls===1?new Promise(r=>{resolveSettings=r;}):Promise.resolve({model:'alpha',effort:'high',ultracode:false});}}};
    p.post({type:'launch_claude',channelId:'main'});
    p.push({type:'ccx:route',channelId:'main',profile:'provider',model:'alpha',thirdParty:true});
    p.push({type:'ccx:appliedEffort',channelId:'main',profile:'provider',model:'alpha',applied:{model:'alpha',effort:'low',ultracode:false}});
    p.open();const req=p.posts.findLast(m=>m.type==='ccx:models');
    p.push({type:'ccx:modelsResult',requestId:req.requestId,profile:'provider',available:true,models:[{id:'alpha',effortLevels:['low','high']}]});
    const changing=p.effort().setEffortLevel('high');
    const user={type:'io_message',channelId:'main',message:{type:'user'}};
    const sending=p.post(user);
    const wait=timer=>{const i=timers.findIndex(t=>t.ms===timer);assert.ok(i>=0,'missing '+timer+'ms timer');timers.splice(i,1)[0].fn();};
    await new Promise(r=>setImmediate(r));
    wait(4000);
    await sending;
    assert.equal(p.posts.filter(m=>m===user).length,1,'a pending effort check must not discard the message');
    resolveSettings({model:'alpha',effort:'high',ultracode:false});
    await changing;
});

test('MCP tabs keep CLI operations, detail links and duplicate display names separate',async()=>{
    const p=page();
    p.push({type:'ccx:state',active:'pi:zai',piServerNames:['pi_workflow']});
    assert.equal(p.api.mcpTab(),'pi');
    assert.equal(p.api.mcpInitial('pi_workflow','pi'),'workflow');
    const native={getMcpServers:async()=>({mcpServers:[{name:'workflow'},{name:'pi_workflow'}]})};
    assert.deepEqual((await p.api.mcpOperations('claude',native).getMcpServers()).mcpServers,[{name:'workflow'}]);
    const pi=p.api.mcpOperations('pi',native);
    const request=pi.getMcpServers();const msg=p.posts.at(-1);
    assert.equal(msg.type,'ccx:piMcp');assert.equal(msg.action,'list');
    p.push({type:'ccx:mcpReply',seq:msg.seq,ok:true,mcpServers:[{name:'workflow',scope:'user'}]});
    assert.equal((await request).mcpServers[0].scope,'user');
    let selected;
    const buttons=p.api.mcpTabs((tag,props)=>props,'pi',id=>selected=id).children;
    assert.equal(buttons[1]['aria-selected'],true);buttons[0].onClick();assert.equal(selected,'claude');
});

test('Hooks uses the active CLI and refreshes Pi rows without changing the chat', async()=>{
    const p=page();p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1'});
    let data={busy:true,rows:[]},init;
    const render=p.api.piHooksView((tag,props)=>props,{},()=>[data,v=>{data=v;}],fn=>{init=fn;});
    render();init();
    const req=p.posts.at(-1);assert.equal(req.type,'ccx:piHooks');assert.equal(req.action,'list');
    p.push({type:'ccx:hooksReply',seq:req.seq,ok:true,rows:[{scope:'User',id:'id',name:'fixture.ts',events:['input'],enabled:false}]});
    await new Promise(resolve=>setImmediate(resolve));
    const row=render().children.find(x=>Array.isArray(x.children)&&x.children[2]?.children==='Enable');
    assert.equal(row.children[1].children,'input');
    row.children[2].onClick();assert.equal(p.posts.at(-1).action,'toggle');
    assert.equal(p.api.mcpTab(),'pi');assert(!p.posts.some(m=>m.type==='ccx:apply'));
});

test('plugin rows keep filename, state and long event names together beside the action',()=>{
    const p=page();
    const data={rows:[{scope:'User',name:'workflow-rails.ts',events:['before_provider_headers','session_start'],enabled:false}]};
    const view=p.api.piHooksView((tag,props)=>({tag,...props}),{pluginItem:'item',pluginInfo:'info',actionButton:'action'},()=>[data,()=>{}],()=>{},true);
    const row=view().children.find(node=>node.className?.split(' ').includes('item'));
    assert.equal(row.children.length,2);
    const [info,action]=row.children;
    assert.equal(info.tag,'div');assert.equal(action.children[0].children,'Enable');
    assert.equal(info.children[0].children,'workflow-rails.ts');
    assert.equal(info.children[1].children,'Disabled');
    assert.equal(info.children[2].children,'before_provider_headers · session_start');
});

test('Pi plugin tab works in a Claude session without switching the route',async()=>{
    const p=page();p.post({type:'launch_claude',channelId:'main'});
    p.push({type:'ccx:route',channelId:'main',profile:'provider',model:'alpha'});
    let data={busy:true,rows:[]},init,selected;
    const paint=p.api.piHooksView((tag,props)=>props,{},()=>[data,v=>data=v],fn=>{init=fn;},true);
    const panel=paint({section:'plugins'});init();const req=p.posts.at(-1);
    assert.equal(req.route,'claude:main');assert.equal(req.type,'ccx:piPlugins');
    assert.notEqual(panel.role,'dialog');assert(Array.isArray(panel.children));
    assert(!p.posts.some(m=>m.type==='ccx:apply'));
    p.push({type:'ccx:hooksReply',seq:req.seq,ok:true,rows:[],packages:[],scopes:['User']});
    await new Promise(r=>setImmediate(r));
    assert(!paint().children.some(n=>n.children==='Marketplace'));
    paint({section:'marketplaces'});init();assert.equal(p.posts.at(-1).action,'gallery');
});

test('plugin operation stays visible across marketplace remount and blocks duplicate installs',()=>{
    const p=page();p.post({type:'launch_claude',channelId:'main'});
    const data={busy:false,rows:[],scopes:['User'],packages:[],gallery:{items:[{name:'demo'}],page:1}};
    const paint=()=>p.api.piHooksView((tag,props)=>({tag,...props}),{},()=>[data,()=>{}],()=>{},true)({section:'marketplaces'}).children;
    const update=phase=>p.push({type:'ccx:packageProgress',operation:{phase,source:'npm:demo',scope:'User',action:'install'}});
    update('running');assert.match(paint().find(n=>n.role==='status').children,/Installing.*npm:demo/);
    const btn=paint().find(n=>Array.isArray(n.children)&&n.children[1]?.children?.[0]?.tag==='button').children[1].children[0];
    assert.equal(btn.disabled,true);assert.match(btn.children,/Installing/);
    update('done');assert.match(paint().find(n=>n.role==='status').children,/Installed/);
});

test('plugin management follows the launch and does not call Claude plugin operations',async()=>{
    const p=page();assert.equal(p.api.piPluginKey(),null);
    p.post({type:'launch_claude',channelId:'pi'});
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',sessionModel:'glm'});
    p.push({type:'ccx:route',channelId:'pi',profile:'pi:zai',model:'glm',effortKey:'route'});
    assert.equal(p.api.piPluginKey(),'route');
    let data={busy:true,rows:[]},init;
    const paint=p.api.piHooksView((tag,props)=>props,{},()=>[data,v=>data=v],fn=>{init=fn;},true);
    paint();init();const req=p.posts.at(-1);
    assert.equal(req.type,'ccx:piPlugins');assert.equal(req.route,'route');
    p.push({type:'ccx:hooksReply',seq:req.seq,ok:true,rows:[],packages:[{scope:'User',source:'npm:demo',manageable:true}]});
    await new Promise(r=>setImmediate(r));
    const remove=paint().children.flatMap(x=>Array.isArray(x.children)?x.children:[]).find(x=>x?.children?.some?.(b=>b?.children==='Remove'));
    assert(remove);p.push({type:'ccx:state',active:'claude'});
    const count=p.posts.length;remove.children.find(b=>b.children==='Remove').onClick();assert.equal(p.posts.length,count);
});

test('slash commands follow the active CLI without shadowing shared actions',async()=>{
    const p=page(); const stock=[{name:'compact',builtin:true},{name:'mine',builtin:false},{name:'doctor',builtin:true}];
    assert.equal(p.api.slashCommands(stock),stock);
    p.post({type:'launch_claude',channelId:'pi'});
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',sessionModel:'glm',models:{opus:'glm'}});
    p.push({type:'ccx:route',channelId:'pi',profile:'pi:zai',model:'glm',sessionId:'s1',effortKey:'k'});
    const req=p.posts.findLast(m=>m.type==='ccx:commands');
    p.push({type:'ccx:commandsReply',seq:req.seq,ok:true,commands:[{name:'demo',source:'prompt'},{name:'compact',source:'extension'}]});
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(Array.from(p.api.slashCommands(stock),c=>c.name),['compact','model','thinking','session','reload','demo','pi:compact']);
    assert.equal(p.api.slashInput('/compact'),'/compact');
    assert.equal(p.api.slashInput('/demo value'),'[Pi command] /demo value');
    assert.equal(p.api.slashInput('/pi:compact'),'[Pi command] /compact');
    p.push({type:'ccx:state',active:'claude',sessionId:'s1'});
    assert.equal(p.api.slashInput('/demo value'),'/demo value');
    assert.equal(p.api.slashCommands(stock),stock);
});

test('Memory and Instructions use the current chat and never open stale Pi rows',async()=>{
    const p=page();
    assert.equal(p.api.piFiles('memory'),undefined);
    p.post({type:'launch_claude',channelId:'pi'});
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',sessionModel:'glm'});
    p.push({type:'ccx:route',channelId:'pi',profile:'pi:zai',model:'glm',sessionId:'s1',effortKey:'route1'});
    const props=p.api.piFiles('instructions');
    const pending=props.load();const msg=p.posts.at(-1);
    assert.equal(msg.type,'ccx:piFiles');assert.equal(msg.kind,'instructions');
    p.push({type:'ccx:filesReply',seq:msg.seq,ok:true,files:[{id:'project'}]});
    assert.equal((await pending).files[0].id,'project');
    const memory=p.api.piFiles('memory');
    const load=memory.load();const req=p.posts.findLast(m=>m.type==='ccx:commands');
    p.push({type:'ccx:commandsReply',seq:req.seq,ok:true,commands:[{source:'prompt',name:'memory'},{source:'skill',name:'skill:memory'}]});
    assert.match((await load).notice,/unavailable/i);
    const reload=memory.load();const check=p.posts.at(-1);
    p.push({type:'ccx:commandsReply',seq:check.seq,ok:true,commands:[{source:'extension',name:'memory'}]});
    const row=(await reload).files[0];assert.equal(row.label,'/memory');
    let sent;p.session.send=text=>{sent=text;};
    await memory.onOpenFile(row);assert.equal(sent,'[Pi command] /memory');
    p.push({type:'ccx:state',active:'claude',sessionId:'s1'});
    assert.equal(p.api.piFiles('memory'),undefined);
    const n=p.posts.length;await props.onOpenFile({id:'project'});assert.equal(p.posts.length,n);
});

test('Pi recovers missing launch evidence without replaying text or clearing a mismatch',async()=>{
    const p=page();p.post({type:'launch_claude',channelId:'pi'});
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',sessionModel:'glm',models:{opus:'glm'}});
    p.session.connection={value:{getAppliedSettings:async()=>({model:'glm'})}};
    const user={type:'io_message',channelId:'pi',message:{type:'user',message:{role:'user',content:'hello'}}};
    await p.post(user);assert.equal(p.posts.at(-1).type,'ccx:recoverRoute');
    const launch={type:'ccx:route',channelId:'pi',profile:'pi:zai',model:'glm',effortKey:'key'};
    p.push({...launch});const req=p.posts.findLast(m=>m.type==='ccx:effort');
    p.push({type:'ccx:effort',effortKey:'key',seq:req.seq,levels:['low'],level:'low'});
    assert(!p.posts.includes(user));await p.post(user);assert(p.posts.includes(user));
    p.push({type:'from-extension',message:{type:'io_message',channelId:'pi',message:{type:'assistant',message:{model:'wrong'}}}});
    p.push({...launch});await p.post(user);assert.equal(p.posts.filter(m=>m===user).length,1);
});

test('third-party Claude profiles expose Auto mode and restore the stock signal for Anthropic and Pi',()=>{
    const p = page();
    assert.equal(p.session.autoModeAvailability.value, 'available', 'provider profile starts with Auto available');
    p.push({type:'ccx:state',active:'claude',sessionId:'s1',models:null,piAvailable:true});
    assert.equal(p.session.autoModeAvailability, undefined, 'stock Claude signal is restored unchanged');
    const original = { value: 'unknown' };
    p.session.autoModeAvailability = original;
    p.push({type:'ccx:state',active:'opencode',sessionId:'s1',models:{opus:'deepseek-v4.1-flash'},piAvailable:true});
    assert.equal(p.session.autoModeAvailability.value, 'available', 'third-party Claude profile shows Auto');
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',models:{opus:'glm-5.3'},sessionModel:'glm-5.3',piAvailable:true});
    assert.equal(p.session.autoModeAvailability, original, 'Pi keeps its own stock signal');
});

test('CLI switch notifies the stock model-pill signal so the label repaints immediately',()=>{
    class Sig {
        constructor(value) { this._value = value; this.sets = []; }
        get value() { return this._value; }
        set value(v) { this.sets.push(v); this._value = v; }
    }
    const p = page();
    const sig = new Sig('old-model');
    p.session.lastServedModel = sig;
    p.push({type:'ccx:state',active:'pi:zai',piAvailable:true,sessionId:'s1',sessionModel:'glm-5.3',models:{opus:'glm-5.3'},profiles:[{name:'pi:zai',model:'glm-5.3'}]});
    assert.equal(p.pill(),'Pi · zai · glm-5.3');
    assert.ok(sig.sets.length >= 2,'the stock served-model signal receives a notification on a profile switch');
});

test('the first Pi message waits for a pending effort confirmation instead of failing',async()=>{
    const p=page();
    p.session.effortLevel={value:'xhigh'};
    p.post({type:'launch_claude',channelId:'pi'});
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',sessionModel:'glm',models:{opus:'glm'}});
    p.session.connection={value:{getAppliedSettings:async()=>({model:'glm'})}};
    p.push({type:'ccx:route',channelId:'pi',profile:'pi:zai',model:'glm',sessionId:'s1',effortKey:'key'});
    const req=p.posts.findLast(m=>m.type==='ccx:effort');
    assert.equal(req.level,'xhigh');
    const user={type:'io_message',channelId:'pi',message:{type:'user',message:{role:'user',content:'hello'}}};
    const sending=p.post(user);
    await new Promise(r=>setImmediate(r));
    assert.equal(p.posts.includes(user),false);
    p.push({type:'ccx:effort',effortKey:'key',seq:req.seq,levels:['low','xhigh'],level:'xhigh'});
    await sending;
    assert.equal(p.posts.includes(user),true);
    assert.equal(p.effort().effortLevel.value,'xhigh');
});

test('Claude-only mode restores the original model label, provider menu and native dialogs',()=>{
    const p=page();
    const state={type:'ccx:state',active:'provider',models:{opus:'alpha'},profiles:[{name:'provider',model:'alpha'}]};
    p.push({...state,piAvailable:true});assert(p.registry.commandActions.has('ccx-cli'));
    p.push({...state,piAvailable:false});
    assert(!p.registry.commandActions.has('ccx-cli'));assert(!p.registry.sections.get('Model').some(r=>r.id==='ccx-cli'));
    assert.equal(p.pill(),'alpha');assert.equal(p.api.mcpTabs(()=>assert.fail(),'claude',()=>{}),null);
    const ops={};assert.equal(p.api.mcpOperations('claude',ops),ops);
    p.registry.commandActions.get('ccx-health')();assert(!p.all().some(el=>el.className==='ccx-prov-tabs'));
    p.registry.commandActions.get('ccx-provider')();assert(p.all().some(el=>el.textContent==='provider'));
    p.push({...state,piAvailable:true});assert.equal(p.pill(),'Claude · provider · alpha');
    assert.equal(p.registry.sections.get('Model').filter(r=>r.id==='ccx-cli').length,1);
});

test('missing Pi blocks bound sends without probing or switching to Claude',async()=>{
    const p=page();p.post({type:'launch_claude',channelId:'pi'});
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',sessionModel:'glm',piAvailable:false});
    p.push({type:'ccx:route',channelId:'pi',profile:'pi:zai',model:'glm',sessionId:'s1',effortKey:'k'});
    await p.post({type:'io_message',channelId:'pi',message:{type:'user',message:{role:'user',content:'private'}}});
    assert(!p.posts.some(m=>['ccx:commands','ccx:effort','ccx:apply','io_message'].includes(m.type)));
    assert.equal(p.api.piFiles('memory'),undefined);
    p.registry.commandActions.get('ccx-provider')();
    assert(p.all().some(el=>el.textContent==='Use Claude Code settings'));
    assert(!p.posts.some(m=>m.type==='ccx:apply'));
    assert.equal(p.api.mcpTab(),'claude');
});

test('Pi browser shows shared actions with an empty Pi catalog and filters collisions',()=>{
    const p=page();
    const commands=[{name:'compact',builtin:true},{name:'mine',builtin:false},{name:'doctor',builtin:true}];
    p.api.slashCommands(commands);
    let ran=0;
    p.registry.registerAction({id:'slash-command-compact',label:'/compact'},'Slash Commands',()=>ran++);
    p.registry.registerAction({id:'slash-command-mine',label:'/mine'},'Slash Commands',()=>assert.fail());
    p.registry.registerAction({id:'slash-command-doctor',label:'/doctor'},'Slash Commands',()=>assert.fail());
    p.registry.registerAction({id:'login',label:'/login'},'Slash Commands',()=>assert.fail());
    p.registry.registerAction({id:'plan',label:'/plan'},'Slash Commands',()=>{});
    let query='', rows=[];
    const view=p.api.slashView((tag,props)=>props,'dialog','input','list',v=>[typeof v==='string'?query:{rows},()=>{}],()=>{},(items,q)=>items.filter(x=>x.label.includes(q)));
    assert.equal(p.api.usesPi(),false);
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1'});
    assert.equal(p.api.usesPi(),true);
    const paint=()=>{
        const dialog=view({onClose(){}});
        assert.equal(dialog.children[0].placeholder,'Filter commands…');
        return dialog.children.find(c=>c?.commands);
    };
    assert.deepEqual(Array.from(paint().commands,c=>c.label),['/compact','/model','/plan','/reload','/session','/thinking']);
    paint().onSelect(paint().commands[0]);assert.equal(ran,1);
    rows=[{name:'compact',source:'prompt'}];query='pi:compact';
    assert.deepEqual(Array.from(paint().commands,c=>c.label),['/pi:compact']);
    query='missing';assert.equal(paint().commands.length,0);
});

test('Pi filters IDE-only autocomplete entries and handles local commands without sending a model prompt',()=>{
    const p=page();const stock={'Slash Commands':[{label:'/login'},{label:'/plan'},{label:'/thinking'},{label:'/plugin'}],Model:[{label:'Switch model'}]};
    assert.equal(p.api.slashSections(stock),stock);
    p.push({type:'ccx:state',active:'pi:zai',sessionId:'s1',sessionModel:'glm',models:{opus:'glm'},profiles:[{name:'pi:openrouter'}]});
    const filtered=p.api.slashSections(stock);
    assert.deepEqual(filtered['Slash Commands'].map(c=>c.label),['/plan','/thinking']);
    assert.equal(filtered.Model,stock.Model);
    assert(p.api.runPiAction('/session'));assert(p.api.runPiAction('/thinking'));
    assert(p.api.runPiAction('/model openrouter/vendor/name'));
    assert.equal(p.posts.at(-1).name,'pi:openrouter');assert.equal(p.posts.at(-1).model,'vendor/name');
    assert(!p.posts.some(m=>m.type==='io_message'));
    p.push({type:'ccx:state',active:'claude',sessionId:'s1'});
    assert.equal(p.api.runPiAction('/model'),false);
});
