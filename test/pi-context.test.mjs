import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {sources, promptArgs} from '../runtime/pi-context.cjs';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-context-'));
const agent=path.join(root,'agent'),cwd=path.join(root,'project'),project=path.join(cwd,'.pi');
const ctx={agent,cwd,trusted:true};
try {
    for (const dir of [agent,project]) fs.mkdirSync(dir,{recursive:true});
    assert.deepEqual(sources({...ctx,trusted:false}),[]);
    assert.deepEqual(promptArgs(),[]);
    assert.equal(sources(ctx)[0].exists,false);
    const put=(dir,name,text='rule')=>fs.writeFileSync(path.join(dir,name),text);
    put(agent,'CLAUDE.md');put(agent,'APPEND_SYSTEM.md');put(cwd,'AGENTS.md');put(cwd,'AGENTS.override.md');put(project,'SYSTEM.md');
    assert.deepEqual(promptArgs(ctx),['--append-system-prompt',path.join(agent,'APPEND_SYSTEM.md'),'--append-system-prompt',path.join(agent,'CLAUDE.md')]);
    put(agent,'trust.json',JSON.stringify({[cwd]:true}));put(project,'APPEND_SYSTEM.md');
    assert.deepEqual(promptArgs(ctx),['--system-prompt',path.join(project,'SYSTEM.md'),'--append-system-prompt',path.join(project,'APPEND_SYSTEM.md'),'--append-system-prompt',path.join(agent,'CLAUDE.md'),'--append-system-prompt',path.join(cwd,'AGENTS.override.md')]);
    assert.equal(sources(ctx).length,4);
    assert(!sources(ctx).some(r=>r.path===path.join(cwd,'AGENTS.md')));
    put(agent,'AGENTS.md');assert(promptArgs(ctx).includes(path.join(agent,'AGENTS.md')));
    assert(!promptArgs(ctx).includes(path.join(agent,'CLAUDE.md')));
    assert.deepEqual(promptArgs({...ctx,trusted:false}),[]);
} finally {fs.rmSync(root,{recursive:true});}
