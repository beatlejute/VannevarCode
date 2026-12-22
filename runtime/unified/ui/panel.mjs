// Webview entry point for the unified panel. The host boundary validates every
// command; this renderer only projects sanitized view state.
import {RendererHost, buildComposerState, buildHistoryView, buildPermissionsView, buildMaintenanceView} from '../core/ui-model.mjs';
import {buildMetadataPreview} from '../services/diagnostics.mjs';

export function createPanelRenderer(host = new RendererHost()) {
    return {
        host,
        renderState({engines = [], selection = null, hostState = {}, historyRows = [], permissionRequest = null, maintenance = {}, diagnosticsSource = null, now = Date.now()} = {}) {
            const snapshot = host.snapshot();
            return {
                snapshot,
                composer: buildComposerState({engines, selection, hostState}),
                history: buildHistoryView({rows: historyRows}),
                permissions: permissionRequest ? buildPermissionsView({request: permissionRequest}) : null,
                maintenance: buildMaintenanceView(maintenance.preflight ? maintenance : {preflight: {capacityStatus: 'KNOWN', startAllowed: false}, planState: {}, provider: {}, store: {}}),
                diagnostics: diagnosticsSource ? buildMetadataPreview({source: diagnosticsSource, now}) : null,
            };
        },
        dispatch(command) {
            return host.handleCommand(command);
        },
    };
}
