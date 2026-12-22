import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import hooks from '../runtime/pi-hooks.cjs';
const root=mkdtempSync(join(tmpdir(),'pi-hooks-'));
const agent=join(root,'agent'),cwd=join(root,'project'),file=join(root,'enabled.json');
const context={agent,cwd,trusted:true,file};
try {
    for(const base of [agent,join(cwd,'.pi')]) {
        mkdirSync(join(base,'extensions'),{recursive:true});
        writeFileSync(join(base,'extensions','demo.ts'),`throw Error('must not execute'); export default function(pi: ExtensionAPI){pi.on('session_start',()=>{}); /* pi.on('fake',fn) */}`);
    }
    assert.equal(hooks.list(context).length,1);
    assert(!existsSync(file));
    writeFileSync(join(agent,'trust.json'),JSON.stringify({[cwd]:true}));
    const rows=hooks.list(context);assert.equal(rows.length,2);
    assert.deepEqual(rows[0].events,['session_start']);
    assert.equal(hooks.enabled(context).length,0);
    hooks.toggle(context,rows[0].id,true);
    assert.deepEqual(hooks.enabled(context).map(r=>r.path),[rows[0].path]);
    assert.deepEqual(hooks.enabled({...context,trusted:false}),[]);
    writeFileSync(rows[0].path,`export default pi=>pi.on('input',fn)`);
    assert.deepEqual(hooks.enabled(context),[]);
    assert.throws(()=>hooks.toggle(context,rows[0].id,true));
    hooks.toggle(context,rows[1].id,true);
    assert.deepEqual(hooks.enabled(context).map(r=>r.path),[rows[1].path]);
    hooks.toggle(context,rows[1].id,false);assert.deepEqual(hooks.enabled(context),[]);
} finally {rmSync(root,{recursive:true,force:true});}
