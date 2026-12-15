'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SESSIONS_KEY = '_sessions';
const MAX_SESSIONS = 500;

function validId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\x00-\x20\x7f]/.test(id);
}
function createModelPreferences(file) {
    function read() {
        try {
            const value = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid model preferences');
            return value;
        } catch (error) {
            if (error.code === 'ENOENT') return {};
            throw error;
        }
    }
    function normalize(value) {
        return {
            pinned: Array.isArray(value?.pinned) ? [...new Set(value.pinned.filter(validId))] : [],
            defaultModel: validId(value?.defaultModel) ? value.defaultModel : null,
        };
    }
    function sessions(all) {
        const map = all[SESSIONS_KEY];
        return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
    }
    function write(all) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temp = file + '.' + crypto.randomUUID() + '.tmp';
        try {
            fs.writeFileSync(temp, JSON.stringify(all, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(temp, file);
        } finally {
            if (fs.existsSync(temp)) fs.unlinkSync(temp);
        }
    }
    return {
        get(profile) {
            try { const all = read(); return normalize(Object.hasOwn(all, profile) ? all[profile] : null); }
            catch { return normalize(null); }
        },
        update(profile, action, id) {
            if (!validId(profile) || profile === SESSIONS_KEY || !['pin', 'unpin', 'default'].includes(action) ||
                !(validId(id) || (action === 'default' && id === null))) throw new Error('Invalid model preference');
            const all = read();
            const value = normalize(Object.hasOwn(all, profile) ? all[profile] : null);
            if (action === 'pin' && !value.pinned.includes(id)) value.pinned.push(id);
            if (action === 'unpin') value.pinned = value.pinned.filter((item) => item !== id);
            if (action === 'default') value.defaultModel = id;
            write({ ...all, [profile]: value });
            return value;
        },
        getSession(sessionId, profile) {
            try {
                const entry = sessions(read())[sessionId];
                return entry && entry.profile === profile && validId(entry.model) ? entry.model : null;
            } catch { return null; }
        },
        setSession(sessionId, profile, model) {
            if (!validId(sessionId) || !validId(profile) || profile === SESSIONS_KEY || !validId(model)) {
                throw new Error('Invalid session model');
            }
            const all = read();
            const map = { ...sessions(all), [sessionId]: { profile, model } };
            const keys = Object.keys(map);
            if (keys.length > MAX_SESSIONS) delete map[keys[0]];
            write({ ...all, [SESSIONS_KEY]: map });
        },
    };
}
module.exports = { createModelPreferences, validId };
