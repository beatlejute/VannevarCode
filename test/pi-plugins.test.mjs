import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import plugins from '../runtime/pi-plugins.cjs';
import hooks from '../runtime/pi-hooks.cjs';
const gallery=plugins.parseGallery(`<a href="/packages/@scope/demo?q=demo" class="package_rows_name">demo</a><p class="package_rows_description">A &amp; B</p>
<a href="/packages/../bad" class="package_rows_name">bad</a><a href="/packages?page=2">Next</a>`,1);
assert.deepEqual(gallery.items,[{name:'@scope/demo',description:'A & B'}]);assert(gallery.next);
assert.throws(()=>plugins.packageUrl('https://example.org'));
assert.equal(plugins.packageUrl('@scope/demo'),'https://pi.dev/packages/@scope/demo');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-plugins-'));
const agent=path.join(root,'agent'),cwd=path.join(root,'workspace'),file=path.join(root,'consent.json');
const ctx={agent,cwd,file,trusted:true};
try {
    for(const dir of [agent,path.join(cwd,'.pi')]) {
        const pkg=path.join(dir,'npm','node_modules','@test','demo');
        fs.mkdirSync(path.join(pkg,'src'),{recursive:true});
        fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({packages:['npm:@test/demo@1.2.3','npm:missing','https://secret@example.org/org/pkg']}));
        fs.writeFileSync(path.join(pkg,'package.json'),JSON.stringify({pi:{extensions:['./src/demo.ts']}}));
        fs.writeFileSync(path.join(pkg,'src/demo.ts'),`throw Error('do not execute'); export default pi=>pi.registerCommand('memory',{})`);
    }
    assert.deepEqual(plugins.list({...ctx,trusted:false}),[]);
    assert.equal(plugins.list(ctx).length,3);
    assert(!JSON.stringify(plugins.list(ctx)).includes('secret'));
    assert.equal(hooks.list(ctx).length,1);
    const row=hooks.list(ctx)[0];assert(!row.enabled);
    hooks.toggle(ctx,row.id,true);assert.equal(hooks.enabled(ctx).length,1);
    fs.writeFileSync(path.join(agent,'trust.json'),JSON.stringify({[cwd]:true}));
    assert.equal(hooks.list(ctx).length,2);
    assert.deepEqual(plugins.args(ctx,'remove','Project','npm:@test/demo@1.2.3'),['remove','npm:@test/demo@1.2.3','--local']);
    for(const source of ['--help','npm:../oops','npm:a;foo','npm:a@1 --local','npm:a@latest\n']) assert.throws(()=>plugins.args(ctx,'install','User',source));
    assert.throws(()=>plugins.args(ctx,'remove','User','npm:other'));
    assert.throws(()=>plugins.args(ctx,'update','Project','npm:@test/demo@1.2.3'));
    assert.deepEqual(plugins.args(ctx,'update','User','npm:@test/demo@1.2.3'),['update','npm:@test/demo@1.2.3']);
    fs.writeFileSync(path.join(agent,'settings.json'),JSON.stringify({packages:[{source:'npm:@test/demo',extensions:[]}]}));
    assert.equal(hooks.enabled(ctx).length,0);
    fs.writeFileSync(path.join(agent,'trust.json'),JSON.stringify({[cwd]:false}));
    assert.throws(()=>plugins.args(ctx,'install','Project','npm:demo'));
    assert.equal(hooks.list(ctx).length,0);
} finally {fs.rmSync(root,{recursive:true});}
