#!/usr/bin/env node
'use strict';

const { createBrowser, tools, createMcpServer } = require('..');

async function main([command, value, filename]) {
    if (command === 'tools') return console.log(JSON.stringify(tools(), null, 2));
    if (['plan', 'export', 'trace'].includes(command)) {
        const data = JSON.parse(await require('node:fs/promises').readFile(value, 'utf8'));
        if (command === 'trace') return console.log(JSON.stringify(require('..').summarizeTrace(data)));
        if (command === 'export') return console.log(require('..').exportWorkflow(data));
        const variables = filename ? JSON.parse(await require('node:fs/promises').readFile(filename, 'utf8')) : {};
        return console.table(require('..').planWorkflow(data, variables).map(({ action, approval }) => ({ action, approval: !!approval })));
    }
    if (!['mcp', 'open', 'inspect', 'screenshot', 'run', 'record'].includes(command)) {
        return console.log('buc tools | open URL | inspect URL | screenshot URL | record URL file.json | run/plan file.json [variables.json] | export file.json | trace events.json | mcp');
    }
    const browser = createBrowser(command === 'mcp' ? {
        actions: (process.env.BUC_ACTIONS || 'status,navigate,get_view,list_tabs,read_page_text,extract_data,list_frames').split(',')
    } : command === 'record' || (command === 'run' && process.stdin.isTTY) ? { settings: { visibility: 'visible' } } : {});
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
            const variables = filename ? JSON.parse(await require('node:fs/promises').readFile(filename, 'utf8')) : {};
            const prompt = async message => {
                if (!process.stdin.isTTY) return false;
                const io = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stderr });
                try { return (await io.question(message + ' [y/N] ')).toLowerCase() === 'y'; }
                finally { io.close(); }
            };
            const result = await require('./workflow').runWorkflow(browser, workflow, { variables,
                approve: (step, index) => prompt('Approve reviewed step ' + (index+1) + ' (' + step.action + ')?'),
                verify: (_, __, index) => prompt('Did step ' + (index+1) + ' produce the intended result in Chrome?') });
            if (result.status !== 'success') process.exitCode = 1;
            return console.log(JSON.stringify(result));
        }
        const result = await browser.call('navigate', { url: value });
        if (result.status !== 'success') throw Error(result.error);
        if (command === 'record') {
            if (!filename || !process.stdin.isTTY) throw Error('Use an interactive terminal and a new workflow filename.');
            browser.pause();
            const stop = await browser.demonstrate('Browser demonstration');
            const io = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stderr });
            try { await io.question('Demonstrate the task in Chrome, then press Enter here to finish.'); }
            finally { io.close(); }
            const workflow = await stop();
            workflow.steps.unshift({ action: 'navigate', args: { url: value }, approval: true });
            await require('node:fs/promises').writeFile(filename, JSON.stringify(workflow, null, 2), { flag: 'wx', mode: 0o600 });
            return;
        }
        if (command === 'screenshot') return process.stdout.write(Buffer.from(result.screenshot_base64, 'base64'));
        const output = command === 'inspect' ? result.interactive_elements : await browser.call('read_page_text');
        console.log(JSON.stringify(output, null, 2));
    } finally { await browser.close(); }
}

main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
