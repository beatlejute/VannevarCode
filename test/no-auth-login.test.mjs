// The no-auth login hook appends a second wrapper call after the stock third-party group so the
// new option gets the same method-card styling. The wrapper component reads only its first two
// children, so a button put inside that children array is rendered nowhere and stays unstyled. Its click flips the login gate in place
// through the store the login component already holds; reloading the webview document leaves it
// blank under a content iframe.
import assert from 'node:assert/strict';
import { PATCHES } from '../runtime/apply-patch.mjs';

const patch = PATCHES.find((p) => p.id === 'PATCH-NO-AUTH-LOGIN');
assert.ok(patch, 'the login opt-out patch is missing from the runtime patch list');

const source =
    'function gin({context:s}){let p=!1,m=!p&&s.signInLimits?.cloudProvider!==!1,h=!f;return w("div",{children:[m&&w(w2,{children:[w("button",{onClick:()=>s.openURL("https://example.test")}),d("p",{className:fn.noteBeneathButton,children:v()?"Setup guide":"Instructions on how to use API keys or third-party providers."})]}),d(pN,{cancel:i})]})}';

const hits = [...source.matchAll(new RegExp(patch.find.source, 'g'))];
assert.equal(hits.length, 1, 'the login anchor must match the stock shape exactly once');

const patched = source.replace(patch.find, patch.replace);

assert.ok(
    patched.includes('or third-party providers."})]}), w(w2,{children:[d("button"'),
    'the button must be a second wrapper call after the stock group, not a third child of its array',
);
assert.ok(!patched.includes('location.reload'), 'the click must not reload the webview document');
assert.ok(
    patched.includes('s&&s.forceLogin&&(s.forceLogin.value=!0,s.closeLogin&&s.closeLogin())'),
    'the click must flip the login gate through the store',
);
assert.ok(
    patched.includes('children:"Use without Anthropic login"'),
    'the opt-out button label changed',
);

console.log('OK — the login opt-out button renders in a second stock wrapper and flips the gate in place');
