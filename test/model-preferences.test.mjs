import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const { createModelPreferences } = require('../runtime/model-preferences.js');

function store(t) {
    const dir = mkdtempSync(join(tmpdir(), 'model-preferences-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'preferences.json');
    return { file, prefs: createModelPreferences(file) };
}
test('pins and default persist independently per profile', (t) => {
    const { file, prefs } = store(t);
    prefs.update('one', 'pin', 'alpha');
    prefs.update('one', 'default', 'beta');
    prefs.update('two', 'pin', 'gamma');
    const reloaded = createModelPreferences(file);
    assert.deepEqual(reloaded.get('one'), { pinned: ['alpha'], defaultModel: 'beta' });
    assert.deepEqual(reloaded.get('two'), { pinned: ['gamma'], defaultModel: null });
    prefs.update('one', 'unpin', 'alpha');
    prefs.update('one', 'default', null);
    assert.deepEqual(reloaded.get('one'), { pinned: [], defaultModel: null });
});
test('two store instances merge their latest updates', (t) => {
    const { file, prefs } = store(t);
    const other = createModelPreferences(file);
    prefs.update('one', 'pin', 'alpha');
    other.update('one', 'pin', 'beta');
    prefs.update('one', 'default', 'gamma');
    assert.deepEqual(other.get('one'), { pinned: ['alpha', 'beta'], defaultModel: 'gamma' });
});
test('malformed input cannot overwrite the preference file', (t) => {
    const { prefs } = store(t);
    prefs.update('one', 'pin', 'alpha');
    assert.throws(() => prefs.update('one', 'erase', 'alpha'));
    assert.throws(() => prefs.update('one', 'pin', '\n'));
    assert.throws(() => prefs.update('', 'pin', 'alpha'));
    prefs.update('one', 'pin', 'alpha');
    assert.deepEqual(prefs.get('one').pinned, ['alpha']);
});
test('corrupt storage is readable as empty but not silently overwritten', (t) => {
    const { file, prefs } = store(t);
    writeFileSync(file, '{broken');
    assert.deepEqual(prefs.get('one'), { pinned: [], defaultModel: null });
    assert.throws(() => prefs.update('one', 'pin', 'alpha'));
});
test('session selections persist for their profile without changing profile preferences', (t) => {
    const { file, prefs } = store(t);
    prefs.update('one', 'default', 'alpha');
    prefs.setSession('s1', 'one', 'beta');
    prefs.update('one', 'pin', 'alpha');
    const reloaded = createModelPreferences(file);
    assert.equal(reloaded.getSession('s1', 'one'), 'beta');
    assert.equal(reloaded.getSession('s1', 'two'), null);
    assert.deepEqual(reloaded.get('one'), { pinned: ['alpha'], defaultModel: 'alpha' });
    reloaded.setSession('s2', 'one', 'gamma');
    assert.equal(reloaded.getSession('s1', 'one'), 'beta', 'a new selection does not replace existing session selections');
});
