import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createSandboxController } = require('../runtime/sbx-controller.cjs');
let installed = false, generation = 0, gate;
const calls = [], notices = [], changes = [];
const controller = createSandboxController({
    backend: () => ({ resolveSbx: () => installed ? '/bin/sbx' : null,
        listEnvironments: async cwd => [{name:'one',enabled:cwd==='/project',path:'/mounted'}],
        probeEnvironment: async (name,cwd) => {calls.push([name,cwd]); if (name==='slow') await gate;
            if (name==='lost') throw Error('unreachable');
            return {name,path:'/mounted',claudeAvailable:name!=='empty',piAvailable:false};} }),
    settings: { get: () => generation > 0, set: value => {generation = Number(value);} },
    cwd: view => view.cwd, trusted: () => true,
    preflight: async () => {}, changed: (v, routeChanged) => changes.push([v,routeChanged]), warn: m => notices.push(m)
});
const a={cwd:'/project'}, b={cwd:'/other'};
assert.deepEqual(controller.state(a),{available:false,enabled:false,selected:null});
await assert.rejects(controller.enable(a,true),/sbx/i);
installed=true;
assert.deepEqual(await controller.list(a),[]);
await controller.enable(a,true);
assert.equal(controller.state(b).enabled,true);
assert.equal((await controller.list(a))[0].enabled,true);
await controller.select(a,'one');
assert.equal(controller.state(a).selected,'one');
assert.equal(controller.state(b).selected,null);
assert.equal(controller.selection(a).path,'/mounted');
await assert.rejects(controller.select(a,'lost'),/unreachable/);
assert.equal(controller.state(a).selected,'one','unreachable is not an empty sandbox');
let finish; gate=new Promise(resolve=>{finish=resolve;});
const slow=controller.select(a,'slow'); await Promise.resolve();
await controller.select(a,null); finish(); await slow;
assert.equal(controller.state(a).selected,null,'host wins over a stale sandbox probe');
await controller.select(a,'one');
await controller.select(a,'empty');
assert.equal(controller.state(a).selected,null);
assert.match(notices.at(-1),/Claude Code.*Pi/);
await controller.select(a,'one');
installed=false;
assert.equal(controller.state(a).enabled,false);
assert.equal(controller.selection(a).name,'one','loss of sbx cannot silently reroute a bound chat');
assert.ok(calls.every(([,cwd])=>cwd==='/project'));
// A second controller instance in the same process (how patched hooks load the runtime) sees the
// same per-tab selection when both are given the shared runtime object.
{
    const shared = { selections: new WeakMap(), epochs: new WeakMap(), revision: 0 };
    const opts = { backend: () => ({ resolveSbx: () => '/bin/sbx', probeEnvironment: async (n) => ({ name: n, path: '/mounted', claudeAvailable: true, piAvailable: false }) }),
        settings: { get: () => true, set: async () => {} }, cwd: () => '/project', trusted: () => true,
        preflight: async () => {}, changed: () => {}, warn: () => {}, runtime: shared };
    const first = createSandboxController(opts), second = createSandboxController(opts);
    await first.select(a, 'one');
    assert.equal(first.selection(a)?.name, 'one');
    assert.equal(second.selection(a)?.name, 'one');
}
console.log('PASS — per-tab sandbox selection, availability, stale probes, and shared runtime');
