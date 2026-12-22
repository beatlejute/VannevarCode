import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import cli from '../runtime/pi-cli.cjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi cli тест '));
const bin=path.join(root,'bin');
function put(name,text='') {
    const file=path.join(bin,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,text,{mode:0o755});
    return file;
}
try {
    const env={PATH:bin,VANNEVAR_NODE_BIN:process.execPath};
    const args=['a b','a&b','$HOME','--model','é'];
    const command=(file,platform=process.platform)=>cli.piCommand(args,{...env,VANNEVAR_PI_BIN:file},platform);
    const js=put('cli.mjs','console.log(JSON.stringify(process.argv.slice(2)))');
    const start=command(js);
    assert.deepEqual(JSON.parse(execFileSync(start.file,start.args,{env:start.env})),args);
    assert.throws(()=>command('relative.js'));
    assert.throws(()=>command(path.join(bin,'absent')));
    assert.throws(()=>command(bin));
    const exe=put('pi.exe');assert.equal(command(exe,'win32').file,exe);
    const shim=put('pi.cmd','@"%~dp0\\node.exe" "%~dp0\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*');
    assert.throws(()=>command(shim,'win32'));
    const entry=put('node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
    assert.deepEqual(command(shim,'win32').args,[entry,...args]);
    const shell=put('pi',`#!/bin/sh\nprintf '%s\\n' "$@"\n`);
    for (const platform of ['darwin','linux']) {
        const dirs=cli.searchDirs({HOME:root,PATH:'/test/bin',PNPM_HOME:root},platform);
        assert.equal(dirs[0],'/test/bin');assert(dirs.includes(root));
        if(platform==='darwin') assert(dirs.includes(path.normalize('/opt/homebrew/bin')));
        assert.equal(command(shell,platform).file,shell);
    }
    assert(!cli.searchDirs({PATH:'.'},process.platform).includes('.'));
    if (process.platform!=='win32') {
        const wrapper=command(shell);assert.deepEqual(execFileSync(wrapper.file,wrapper.args,{env:wrapper.env,encoding:'utf8'}).trim().split('\n'),args);
        const link=path.join(bin,'linked');fs.symlinkSync(js,link);
        assert.equal(command(link).file,process.execPath);
        fs.chmodSync(shell,0o644);assert.throws(()=>command(shell));
    }
    const nvm=path.join(root,'.nvm');
    for (const version of ['v9.1.1','v24.0.0']) fs.mkdirSync(path.join(nvm,'versions','node',version,'bin'),{recursive:true});
    const dirs=cli.searchDirs({HOME:root,NVM_DIR:nvm,PATH:''},'linux');
    assert(dirs.indexOf(path.join(nvm,'versions','node','v24.0.0','bin'))>=0);
    assert(dirs.indexOf(path.join(nvm,'versions','node','v24.0.0','bin'))<dirs.indexOf(path.join(nvm,'versions','node','v9.1.1','bin')));
} finally {fs.rmSync(root,{recursive:true,force:true});}
