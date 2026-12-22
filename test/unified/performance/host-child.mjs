// Host-side workload process used by the release performance harness. It
// imports the product runtime modules, periodically reports its RSS and
// handles bounded page reads requested by the orchestrator.

import {BoundedPageReader} from '../../../runtime/unified/core/storage.mjs';
import {buildComposerState, buildHistoryView} from '../../../runtime/unified/core/ui-model.mjs';

const engines = [{engineId: 'earendil/pi', readiness: {state: 'verified'}}];
const rows = [{sessionId: 's1', title: 'History', text: 'body'}];

function report() {
    if (process.send) process.send({type: 'rss', rss: process.memoryUsage.rss()});
}

function work() {
    buildComposerState({engines, selection: {engineId: 'earendil/pi', providerProfileId: 'profile', modelId: 'model'}});
    buildHistoryView({rows, page: 1, pageSize: 20});
}

process.on('message', (message) => {
    if (message?.type === 'stop') {
        report();
        process.exit(0);
    }
    if (message?.type === 'read-page') {
        const reader = new BoundedPageReader({filePath: message.file});
        const result = reader.stream({maxPages: 1});
        report();
        if (process.send) process.send({type: 'read-done', id: message.id, result: {ok: result.ok, code: result.code ?? null, pagesRead: result.pagesRead ?? 0, bytesRead: result.bytesRead ?? 0, owningSet: reader.owningSet}});
    }
});
process.on('disconnect', () => process.exit(0));

report();
setInterval(() => {
    work();
    report();
}, 20);
