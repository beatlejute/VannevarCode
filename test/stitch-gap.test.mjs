// PATCH-HISTORY-STITCH-COMPACTIONS captures the span between the walk's uuid index and its relink
// loop: since 2.1.333 the walk builds children sets for compaction anchors there. That span is real
// code, and a replacement that does not re-emit it deletes the anchor bookkeeping from both copies
// of the walk — which took down the opening of every compacted session. The fixture carries the
// 2.1.333 shape (a non-empty gap whose inner loop nearly matches the relink signature) and demands
// the gap survive verbatim with the hook injected between it and the relink.
//   node test/stitch-gap.test.mjs
import { PATCHES, expand } from '../runtime/apply-patch.mjs';
import assert from 'node:assert';

const patch = PATCHES.find((p) => p.id === 'PATCH-HISTORY-STITCH-COMPACTIONS');
assert(patch, 'the stitch patch must exist');

const HEAD = 'async function xd4(A){let n=new Map;for(let b of A)n.set(b.uuid,b);';
// Verbatim from the pristine 2.1.333 bundle, minus bundle-local identifiers: children sets per
// compaction anchor, filled in bounded-yield chunks. Its inner `let S=0;for(let b of n.values())`
// must NOT satisfy the relink signature that follows the lazy gap.
const GAP =
    'let r=new Map;for(let{type:S,subtype:b,compactMetadata:w}of n.values()){' +
    'let C=w?.preservedMessages||w?.preservedSegment;' +
    'if(S==="system"&&b==="compact_boundary"&&C)r.set(C.anchorUuid,new Set)}' +
    'if(r.size>0){let S=0;for(let b of n.values()){if(++S%wve===0)await new Promise((w)=>setImmediate(w));' +
    'r.get(b.parentUuid)?.add(b.uuid)}}';
const RELINK = 'let o=0;for(let S of n.values()){if(S.type!=="system"||S.subtype!=="compact_boundary")continue;}';

const src = HEAD + GAP + RELINK;
const count = (src.match(new RegExp(patch.find.source, 'g')) || []).length;
assert.equal(count, 1, 'the 2.1.333-shaped walk must match exactly once');

const out = src.replace(patch.find, (...m) => expand(patch, m));
assert.ok(out.startsWith(HEAD + GAP), 'the index and the gap code must survive the patch verbatim');
assert.ok(out.endsWith(RELINK), 'the relink loop must survive the patch verbatim');
assert.ok(out.includes('stitchCompactions(n)'), 'the hook must carry the walk’s own map');
const gapAt = out.indexOf(GAP);
const hookAt = out.indexOf('stitchCompactions');
assert.ok(gapAt < hookAt, 'the hook must run after the gap code');
assert.ok(hookAt < out.indexOf(RELINK), 'the hook must run before the relink');

// The same fixture without a gap (the pre-2.1.333 adjacency) still patches cleanly.
const adjacent = HEAD + RELINK;
assert.equal((adjacent.match(new RegExp(patch.find.source, 'g')) || []).length, 1, 'the adjacent shape still matches');
const outAdjacent = adjacent.replace(patch.find, (...m) => expand(patch, m));
assert.ok(outAdjacent.startsWith(HEAD), 'adjacent: head intact');
assert.ok(outAdjacent.endsWith(RELINK), 'adjacent: relink intact');
assert.ok(outAdjacent.includes('stitchCompactions(n)'), 'adjacent: hook injected');

console.log('\nOK — the stitch patch re-emits the code it captures between index and relink');
process.exit(0);
