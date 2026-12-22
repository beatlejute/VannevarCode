'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {projectAllowed} = require('./pi-mcp.cjs');

const names = ['AGENTS.override.md','AGENTS.md','AGENTS.MD','CLAUDE.md','CLAUDE.MD'];
function available(file) {
    const stat = fs.lstatSync(file,{throwIfNoEntry:false});
    if (stat?.isSymbolicLink()) throw Error('Linked Pi instruction files are not supported.');
    return !!stat?.isFile();
}
// Keep discovery and prompt arguments identical. Only the trusted workspace root
// is eligible for project prompts; do not implicitly import parent directories.
function sources(context) {
    if (!context?.trusted) return [];
    const {agent,cwd} = context;
    const project = cwd && projectAllowed(agent,cwd) ? cwd : null;
    const rows = [];
    function add(dir,scope,name) {
        const file = path.join(dir,name);
        const exists = available(file);
        rows.push({id:scope+':'+name,path:file,scope,name,exists});
    }
    for (const name of ['SYSTEM.md','APPEND_SYSTEM.md']) {
        const dir = project && path.join(project,'.pi');
        if (dir && fs.lstatSync(dir,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('Linked Pi project settings are not supported.');
        if (dir && available(path.join(dir,name))) add(dir,'Project',name);
        else if (available(path.join(agent,name))) add(agent,'User',name);
    }
    for (const [dir,scope] of [[agent,'User'],[project,'Project']]) {
        if (!dir) continue;
        const name = names.find(n=>available(path.join(dir,n))) || 'AGENTS.md';
        add(dir,scope,name);
    }
    return rows;
}
function promptArgs(context) {
    return sources(context).filter(row=>row.exists).flatMap(row=>[
        row.name==='SYSTEM.md' ? '--system-prompt' : '--append-system-prompt',row.path,
    ]);
}
module.exports={sources,promptArgs};
