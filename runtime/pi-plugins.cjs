'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {projectAllowed}=require('./pi-mcp.cjs');
const {resolveNode,resolvePiCli}=require('./pi-cli.cjs');
const npm=/^npm:((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/;
function safe(file) {
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if (stat?.isSymbolicLink()) throw Error('Linked Pi package paths are not supported.');
    return stat;
}
function config(dir) {
    const file=path.join(dir,'settings.json');
    if (!safe(file)) return {};
    return JSON.parse(fs.readFileSync(file,'utf8').replace(/^﻿/,''));
}
function scopes(ctx) {
    if (!ctx.trusted) return [];
    const result=[['User',ctx.agent]];
    if (ctx.cwd && projectAllowed(ctx.agent,ctx.cwd)) result.push(['Project',path.join(ctx.cwd,'.pi')]);
    return result;
}
function packages(ctx) {
    const rows=[];
    for (const [scope,dir] of scopes(ctx)) {
        safe(dir);
        const items=config(dir).packages ?? [];
        if (!Array.isArray(items)) throw Error('Invalid Pi package configuration.');
        for (const item of items) {
            const source=typeof item==='string'?item:item?.source;
            const name=typeof source==='string' && npm.exec(source)?.[1];
            if (!name) { rows.push({scope,source:'Other source · manage in Pi CLI',manageable:false});continue; }
            let root=dir;
            for (const part of ['npm','node_modules',...name.split('/')]) {root=path.join(root,part);safe(root);}
            const installed=!!safe(root)?.isDirectory();
            rows.push({scope,source,manageable:true,installed,root,filtered:typeof item==='object' && item.extensions!==undefined});
        }
    }
    return rows;
}
function list(ctx) {return packages(ctx).map(({root,...row})=>row);}
function entries(ctx) {
    const files=[];
    for (const row of packages(ctx)) {
        if (!row.installed || row.filtered) continue;
        try {
            const manifest=path.join(row.root,'package.json');
            const pi=safe(manifest) && JSON.parse(fs.readFileSync(manifest,'utf8')).pi;
            const paths=pi ? pi.extensions : ['extensions'];
            if (!Array.isArray(paths)) continue;
            const add=file=>{if (/\.[cm]?[jt]s$/.test(file) && safe(file)?.isFile()) files.push({path:file,scope:row.scope,name:row.source+' · '+path.relative(row.root,file)});};
            for (const value of paths) {
                if (typeof value!=='string' || !/^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*\/?$/.test(value)) continue;
                const parts=value.replace(/^\.\//,'').split('/');
                if (parts.some(p=>p.startsWith('.'))) continue;
                let file=row.root;
                for (const part of parts) {file=path.join(file,part);safe(file);}
                if (!safe(file)?.isDirectory()) {add(file);continue;}
                for (const entry of fs.readdirSync(file,{withFileTypes:true})) {
                    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
                    const child=path.join(file,entry.name);
                    if (entry.isDirectory()) {
                        const index=['index.ts','index.js','index.mjs'].find(n=>safe(path.join(child,n))?.isFile());
                        if (index) add(path.join(child,index));
                    } else add(child);
                }
            }
        } catch { /* A broken package must not hide unrelated local extensions. */ }
    }
    return files;
}
function args(ctx,action,scope,source) {
    if (!['install','remove','update'].includes(action) || typeof source!=='string' || !npm.test(source) || source.length>256) throw Error('Use an npm:package or npm:@scope/package source.');
    if (scope==='Project' && action==='update') throw Error('Pi cannot restrict an update to the project scope.');
    const dir=scopes(ctx).find(([key])=>key===scope)?.[1];
    if (!dir) throw Error('Package scope unavailable. Check workspace and Pi project trust.');
    safe(dir);config(dir);
    let target=dir;
    for (const part of ['npm','node_modules',...npm.exec(source)[1].split('/')]) {target=path.join(target,part);safe(target);}
    if (action!=='install' && !list(ctx).some(r=>r.scope===scope && r.source===source && r.manageable)) throw Error('Package changed. Refresh the list.');
    return [action,source,...(scope==='Project'?['--local']:[])];
}
function run(ctx,action,scope,source) {
    const argv=args(ctx,action,scope,source);
    return new Promise((resolve,reject)=>execFile(resolveNode(),[resolvePiCli(),...argv],{
        cwd:scope==='Project'?ctx.cwd:ctx.agent,windowsHide:true,timeout:90000,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',PI_SKIP_VERSION_CHECK:'1'}
    },error=>error?reject(Error('Pi package operation failed. Check the package source and Pi CLI configuration.')):resolve()));
}
function packageUrl(name) {
    if (typeof name!=='string' || name.length>214 || npm.exec('npm:'+name)?.[1]!==name) throw Error('Invalid Pi package name.');
    return 'https://pi.dev/packages/'+name;
}
function parseGallery(html,page) {
    const items=[];
    for (const row of html.split('<a href="/packages/').slice(1)) {
        const match=/^([^"?]+)(?:\?[^" ]*)?" class="package_rows_name"/.exec(row);
        if (!match) continue;
        const name=match[1];
        try { packageUrl(name); } catch { continue; }
        const raw=/<p class="package_rows_description">([^<]*)/.exec(row)?.[1] || '';
        const entities={amp:'&',quot:'"',lt:'<',gt:'>','#x27':"'",'#39':"'"};
        const description=raw.slice(0,500).replace(/&(amp|quot|lt|gt|#x27|#39);/g,(_,k)=>entities[k]);
        items.push({name,description});
    }
    if (!items.length && (!html.includes('package-filters') || html.includes('package_rows_name'))) throw Error('Unexpected Pi gallery format.');
    return {items,next:new RegExp('href="/packages\\?[^" ]*?page='+(page+1)+'(?:&|\")').test(html)};
}
function galleryUrl(query='',page=1) {
    if (typeof query!=='string' || query.length>120 || !Number.isInteger(page) || page<1 || page>1000) throw Error('Invalid search.');
    const url=new URL('https://pi.dev/packages');
    if (query.trim()) url.searchParams.set('q',query.trim());
    if (page>1) url.searchParams.set('page',page);
    return url;
}
async function gallery(query='',page=1) {
    const url=galleryUrl(query,page);
    try {
        const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(12000)});
        if (!response.ok) throw Error();
        const chunks=[];let bytes=0;
        for await (const chunk of response.body) {
            if ((bytes+=chunk.length)>2000000) throw Error();
            chunks.push(chunk);
        }
        return {...parseGallery(Buffer.concat(chunks).toString(),page),query,page};
    } catch { throw Error('Cannot load the Pi marketplace. Retry or use Install npm package.'); }
}
module.exports={list,entries,args,run,scopes,packageUrl,parseGallery,galleryUrl,gallery};
