'use strict';

function createMcpServer(browser) {
    const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
    const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
    const { name, version } = require('../package.json');
    const server = new Server({ name, version }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: browser.tools().map(({ function: spec }) => ({
        name: spec.name, description: spec.description, inputSchema: spec.parameters
    })) }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        const { screenshot_base64, ...state } = await browser.call(params.name, params.arguments);
        const content = [{ type: 'text', text: JSON.stringify(state) }];
        if (screenshot_base64) content.push({ type: 'image', mimeType: 'image/jpeg', data: screenshot_base64 });
        return { isError: ['error', 'disconnected'].includes(state.status), content };
    });
    return server;
}
module.exports = { createMcpServer };
