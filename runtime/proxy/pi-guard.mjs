import {readFileSync} from 'node:fs';

// Only advertise the tools supplied by the calling Claude Code session. The proxy
// returns the assistant turn to Claude Code before Pi can begin another turn.
export default function guard(pi) {
    const input = JSON.parse(readFileSync(process.env.VANNEVAR_TOOL_FILE, 'utf8'));
    const tools = Array.isArray(input) ? input : input.tools;
    if (Array.isArray(input.messages) && input.messages.length) pi.on('context',event=>({
        messages:[...input.messages,...event.messages],
    }));
    else if (input.history) pi.on('context',event=>({messages:[
        {role:'user',content:[{type:'text',text:input.history}],timestamp:Date.now()},...event.messages,
    ]}));
    // Earlier Pi hooks can deny a call. Only calls reaching this final gate may leave Pi.
    pi.on('tool_call', (event,ctx) => {
        if (process.env.VANNEVAR_HOOK_GATE) ctx.ui.notify(process.env.VANNEVAR_HOOK_GATE + JSON.stringify({
            id:event.toolCallId,name:event.toolName,input:event.input,
        }), 'info');
        return {block:true, reason:'Execution belongs to the calling chat.'};
    });
    for (const tool of tools) {
        pi.registerTool({
            name:tool.name, label:tool.name, description:tool.description || tool.name,
            parameters:tool.input_schema,
            async execute() { throw new Error('Local execution disabled'); },
        });
    }
    pi.on('session_start', (_, ctx) => {
        pi.setActiveTools(tools.map(t => t.name));
        ctx.ui.notify('pi-guard-ready', 'info');
    });
}
