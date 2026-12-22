// Renderer-side workload process used by the release performance harness.
// Reports its current RSS so the parent can track host+renderer working set.

import {buildComposerState, buildHistoryView} from '../../../runtime/unified/core/ui-model.mjs';

const rows = Array.from({length: 200}, (_, i) => ({sessionId: `s-${i}`, title: `Session ${i}`, text: 'history row'}));
const engines = [{engineId: 'anthropic/claude', readiness: {state: 'verified'}}, {engineId: 'earendil/pi', readiness: {state: 'verified'}}];

function report() {
    if (process.send) process.send({type: 'rss', rss: process.memoryUsage.rss()});
}

function work() {
    buildComposerState({engines, selection: {engineId: 'earendil/pi', providerProfileId: 'profile', modelId: 'model'}});
    buildHistoryView({rows, page: 1, pageSize: 20});
}

report();
const timer = setInterval(() => {
    work();
    report();
}, 20);
process.on('message', (message) => {
    if (message?.type === 'stop') {
        clearInterval(timer);
        report();
        process.exit(0);
    }
});
process.on('disconnect', () => {
    clearInterval(timer);
    process.exit(0);
});
