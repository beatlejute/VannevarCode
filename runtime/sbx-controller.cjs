'use strict';

// The controller can be instantiated more than once in one process: patched hooks load the
// runtime independently of the extension entrypoint. Passing the same `runtime` object keeps
// per-tab selections and the enable generation shared, the way progress state already is.
function createSandboxController({backend,settings,cwd,trusted,preflight,changed,warn,runtime}) {
    const shared = runtime || {selections:new WeakMap(), epochs:new WeakMap(), revision:0};
    const selections = shared.selections, epochs = shared.epochs;
    const available = () => Boolean(backend()?.resolveSbx());
    function state(view) {
        const present = available();
        return {available:present,enabled:present && settings.get() === true,selected:selections.get(view)?.name ?? null};
    }
    function clear(view) {
        epochs.set(view, (epochs.get(view) || 0) + 1);
        const switched = selections.delete(view);
        changed(view,switched);
    }
    async function select(view,name) {
        if (name === null) return clear(view);
        if (!state(view).enabled || !trusted()) throw Error('A trusted workspace and an enabled sbx installation are required.');
        const root = cwd(view);
        if (!root) throw Error('No verified working folder for this chat.');
        const epoch = (epochs.get(view) || 0) + 1, version = shared.revision;
        epochs.set(view,epoch);
        const current = () => epochs.get(view) === epoch && shared.revision === version && cwd(view) === root && state(view).enabled && trusted();
        const candidate = await backend().probeEnvironment(name,root);
        if (!current()) return;
        if (!candidate.claudeAvailable && !candidate.piAvailable) {
            warn('Neither Claude Code nor Pi was found in the sandbox. Host system selected.');
            return clear(view);
        }
        const route = {...candidate,hostCwd:root,cli:candidate.claudeAvailable?'claude':'pi'};
        await preflight(view,route);
        if (!current()) return;
        selections.set(view,route);
        changed(view,true);
    }
    return {state,select,selection:view=>selections.get(view),clear,
        async enable(view,value) {
            if (value !== true && value !== false) throw Error('Invalid sbx preference.');
            if (value && !available()) throw Error('sbx not found.');
            ++shared.revision; await settings.set(value);
            if (!value) clear(view); else changed(view,false);
        },
        async list(view) {
            if (!state(view).enabled) return [];
            const root = cwd(view);
            if (!trusted() || !root) throw Error('A trusted session folder is required.');
            return backend().listEnvironments(root);
        }};
}
module.exports = {createSandboxController};
