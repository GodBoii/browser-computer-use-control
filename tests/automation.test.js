'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const sdk = require('..');

test('record a Chrome demonstration with no literal text and replay approved steps', async t => {
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || require('../lib/browser-locations').findBrowserExecutable({
        platform: process.platform, env: process.env, homeDir: require('node:os').homedir(), exists: require('node:fs').existsSync
    });
    const chrome = await require('puppeteer-core').launch({ executablePath, pipe: true });
    t.after(() => chrome.close());
    const page = await chrome.newPage();
    await page.setContent('<input aria-label="City"><button>Apply</button>');
    const stop = await require('../lib/demonstration').demonstrate(page, 'Example');
    await page.type('input', 'private');
    await page.click('button');
    const workflow = await stop();
    assert.deepEqual(workflow.steps.map(item => item.action), ['fill_control','click_control']);
    assert.ok(!JSON.stringify(workflow).includes('private'));
    const combined = sdk.composeWorkflow('Combined', workflow, workflow);
    assert.equal(combined.steps.length, 4);
    assert.match(sdk.exportWorkflow(combined), /module.exports/);
    const target = { call: async () => ({ status: 'success', verification: 'unconfirmed' }) };
    const result = await sdk.runWorkflow(target, workflow, {
        variables: { input0: 'London' }, approve: () => true, verify: () => true
    });
    assert.equal(result.status, 'success');
});

test('verified fallback form inputs, compact observations and trace summary', async t => {
    const server = require('node:http').createServer((_, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end('<input aria-label="City">');
    }).listen(0,'127.0.0.1');
    await require('node:events').once(server, 'listening');
    t.after(() => server.close());
    const browser = sdk.createBrowser();
    t.after(() => browser.close());
    await browser.start();
    await browser.call('navigate', { url: 'http://127.0.0.1:' + server.address().port });
    const read = sdk.observeChanges(browser);
    assert.equal((await read()).reset, true);
    assert.equal((await read()).changes.length, 0);
    const controls = ['Location','City'].map(name => ({ role: 'textbox', name }));
    assert.equal((await sdk.fillForm(browser, [{ controls, text: 'London' }])).completed, 1);
    assert.equal((await read()).changes[0].value, 'London');
    assert.ok(sdk.summarizeTrace(browser.trace()).actions >= 6);
    const { image } = await sdk.vision.capture(browser);
    await sdk.assertVisual(browser, image, { maxRatio: 0.01 });
});

test('locate exact words in a local screenshot', async () => {
    const image = await require('sharp')({ text: { text: 'HELLO WORLD', font: 'Arial 42' } })
        .flatten({ background: 'white' }).png().toBuffer();
    const result = await sdk.locateText({ call: async () => ({ screenshot_base64: image.toString('base64') }) },
        'hello world', { confidence: 0 });
    assert.equal(result.matches.length, 1);
});
