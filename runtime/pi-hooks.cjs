'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {projectAllowed} = require('./pi-mcp.cjs');

// Never import extensions to build the menu: their module bodies can execute arbitrary code.
function inspect(file, seen = new Set()) {
    if (seen.size >= 5 || seen.has(file) || fs.statSync(file).size > 2*1024*1024) throw Error('Cannot inspect extension');
    seen.add(file);
    const source = fs.readFileSync(file,'utf8');
    const hash = createHash('sha256').update(file).update('\0').update(source);
    const events = new Set();
    const ast = require('@babel/parser').parse(source,{sourceType:'unambiguous',plugins:['typescript','jsx']});
    const visit = node => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'CallExpression' && node.callee?.property?.name === 'on' && node.arguments[0]?.type === 'StringLiteral')
            events.add(node.arguments[0].value);
        if (node.type === 'ExportNamedDeclaration' && node.source && node.specifiers.some(s=>s.exported?.name==='default')) {
            const target = path.resolve(path.dirname(file),node.source.value);
            if (!/\.[cm]?[jt]s$/.test(target) || !fs.statSync(target).isFile()) throw Error('Unsupported re-export');
            const nested=inspect(target,seen);
            hash.update(nested.id);
            for (const event of nested.events) events.add(event);
        }
        for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value);
    };
    visit(ast.program);
    return {id:hash.digest('hex'),events:[...events].sort()};
}
function approvals(file) {
    if (!fs.existsSync(file)) return {};
    const raw=JSON.parse(fs.readFileSync(file,'utf8'));
    if (!raw || Array.isArray(raw) || typeof raw!=='object') throw Error('Invalid Pi hook preferences');
    return raw;
}
function list({trusted,agent,cwd,file}) {
    if (!trusted) return [];
    const saved=approvals(file), rows=[];
    const roots=[['User',agent]];
    if (cwd && fs.existsSync(path.join(cwd,'.pi','extensions')) && projectAllowed(agent,cwd)) roots.push(['Project',path.join(cwd,'.pi')]);
    for (const [scope,base] of roots) {
        const root=path.join(base,'extensions');
        if (!fs.existsSync(root) || fs.lstatSync(root).isSymbolicLink()) continue;
        for (const entry of fs.readdirSync(root,{withFileTypes:true})) {
            if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
            const names=entry.isDirectory() ? ['index.ts','index.js','index.mjs'].map(n=>path.join(entry.name,n)) : [entry.name];
            const name=names.find(n=>/\.[cm]?[jt]s$/.test(n) && fs.lstatSync(path.join(root,n),{throwIfNoEntry:false})?.isFile());
            if (!name) continue;
            const full=path.join(root,name);
            try {
                const info=inspect(full);
                rows.push({...info,scope,name,path:full,enabled:saved[full]===info.id,changed:!!saved[full] && saved[full]!==info.id});
            } catch { rows.push({scope,name,path:full,id:createHash('sha256').update(full).digest('hex'),events:[],invalid:true,enabled:false}); }
        }
    }
    const seen=new Set(rows.map(row=>row.path));
    let entries=[];
    try { entries=require('./pi-plugins.cjs').entries({trusted,agent,cwd}); } catch { /* Only load verified package paths. */ }
    for (const entry of entries) {
        if (seen.has(entry.path)) continue;
        seen.add(entry.path);
        try {
            const info=inspect(entry.path);
            rows.push({...entry,...info,enabled:saved[entry.path]===info.id,changed:!!saved[entry.path] && saved[entry.path]!==info.id});
        } catch { rows.push({...entry,id:createHash('sha256').update(entry.path).digest('hex'),events:[],invalid:true,enabled:false}); }
    }
    return rows;
}
function toggle(context,id,enable) {
    const row=list(context).find(r=>r.id===id);
    if (!row || row.invalid || typeof enable!=='boolean') throw Error('Extension changed. Refresh the list.');
    const saved=approvals(context.file);
    if (enable) saved[row.path]=id; else delete saved[row.path];
    const tmp=context.file+'.'+randomUUID()+'.tmp';
    try {
        fs.writeFileSync(tmp,JSON.stringify(saved,null,2)+'\n',{flag:'wx',mode:0o600});
        fs.renameSync(tmp,context.file);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
function enabled(context) {
    if (!context?.trusted || !fs.existsSync(context.file)) return [];
    return list(context).filter(r=>r.enabled);
}
module.exports={list,toggle,enabled};
