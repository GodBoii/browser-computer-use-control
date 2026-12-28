#!/usr/bin/env node
'use strict';

const { createBrowser, tools, createMcpServer } = require('..');

async function main([command, value]) {
    if (command === 'tools') return console.log(JSON.stringify(tools(), null, 2));
    if (!['mcp', 'open', 'inspect', 'screenshot', 'run'].includes(command)) {
        return console.log('buc tools | open URL | inspect URL | screenshot URL | run workflow.json | mcp');
    }
    const browser = createBrowser(command === 'mcp' ? {
        actions: (process.env.BUC_ACTIONS || 'status,navigate,get_view,list_tabs,read_page_text,extract_data,list_frames').split(',')
    } : {});
    if (command === 'mcp') {
        const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
        const server = createMcpServer(browser);
        server.onclose = () => browser.close();
        await server.connect(new StdioServerTransport());
        return;
    }
    try {
        const start = await browser.start();
        if (start.status !== 'connected') throw Error(start.error);
        if (command === 'run') {
            const workflow = JSON.parse(await require('node:fs/promises').readFile(value, 'utf8'));
            const result = await require('./workflow').runWorkflow(browser, workflow);
            if (result.status !== 'success') process.exitCode = 1;
            return console.log(JSON.stringify(result));
        }
        const result = await browser.call('navigate', { url: value });
        if (result.status !== 'success') throw Error(result.error);
        if (command === 'screenshot') return process.stdout.write(Buffer.from(result.screenshot_base64, 'base64'));
        const output = command === 'inspect' ? result.interactive_elements : await browser.call('read_page_text');
        console.log(JSON.stringify(output, null, 2));
    } finally { await browser.close(); }
}

main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
