'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBrowser, createMcpServer, recordWorkflow, runWorkflow, planWorkflow, createPool, vision } = require('..');

test('MCP exposes filtered schemas and enforces host budgets with metadata-only traces', async t => {
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const [a,b] = InMemoryTransport.createLinkedPair();
    const messages = [];
    const browser = createBrowser({ actions: ['plugin_count'], authorize: () => true, limits: { maxActions: 1 },
        onEvent: event => messages.push(event), plugins: [{ name: 'plugin_count', description: 'Count letters',
            schema: require('zod').strictObject({ value: require('zod').string() }), run: ({ value }) => value.length }] });
    t.after(() => browser.close());
    const server = createMcpServer(browser);
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([client.connect(a), server.connect(b)]);
    t.after(() => Promise.all([client.close(), server.close()]));
    assert.equal((await client.listTools()).tools.length, 1);
    assert.equal((await browser.call('navigate', { url: 'https://example.com' })).status, 'error');
    const result = await client.callTool({ name: 'plugin_count', arguments: { value: 'secret' } });
    assert.equal(JSON.parse(result.content[0].text).data, 6);
    assert.equal(messages.length, 2);
    assert.equal(JSON.stringify(browser.trace()).includes('secret'), false);
    assert.match((await browser.call('plugin_count')).error, /budget/);
});

test('workflow variables, recording, checkpoints and uncertain input', async () => {
    const calls = [];
    const browser = { async call(action, args) { calls.push(args); return { status: 'success' }; } };
    const recorder = recordWorkflow(browser, 'example');
    await recorder.call('fill_control', { text: 'private' });
    const workflow = recorder.snapshot();
    assert.ok(!JSON.stringify(workflow).includes('private'));
    workflow.steps[0].repeat = 2;
    workflow.steps[0].approval = true;
    const variables = { input0: 'example' };
    assert.equal(planWorkflow(workflow, variables).length, 2);
    const paused = await runWorkflow(browser, workflow, { variables, approve: (_, index) => index === 0 });
    assert.equal(paused.checkpoint.next, 1);
    assert.equal((await runWorkflow(browser, workflow, { variables, approve: () => true, checkpoint: paused.checkpoint })).status, 'success');
    assert.equal(calls.length, 3);
    browser.call = async () => ({ status: 'success', verification: 'unconfirmed' });
    const failure = await runWorkflow(browser, workflow, { variables, approve: () => true });
    await assert.rejects(runWorkflow(browser, workflow, { variables, checkpoint: failure.checkpoint }), /uncertain/);
});

test('pool prioritizes queued work and closes each isolated session', async () => {
    let closed = 0;
    const pool = createPool({ concurrency: 1, create: () => ({
        start: async () => ({ status: 'connected' }), close: async () => closed++
    }) });
    const order = [];
    await Promise.all([1,2,3].map(n => pool.submit(() => order.push(n), { priority: n })));
    assert.deepEqual(order, [1,3,2]);
    await pool.close();
    assert.equal(closed, 3);
    await assert.rejects(pool.submit(() => {}));
});

test('local OCR, visual differences, crops and compact changes', async () => {
    const sharp = require('sharp');
    const img = await sharp({ text: { text: 'HELLO WORLD', font: 'Arial 42' } }).flatten({ background: 'white' }).png().toBuffer();
    const text = await vision.ocr(img);
    assert.match(text.text, /HELLO/);
    assert.ok(text.words[0].bbox.x1 > 0);
    const crop = await vision.region(img, { width: 10, height: 10, zoom: 2 });
    assert.equal((await sharp(crop).metadata()).width, 20);
    assert.equal((await vision.compareScreenshots(img, img)).pixels, 0);
    const inverted = await sharp(img).negate().png().toBuffer();
    assert.ok((await vision.compareScreenshots(img, inverted)).pixels > 0);
    assert.deepEqual(vision.diffControls([{ id: 1 }], [{ id: 2 }]), { changes: [{ id: 2 }], removed: [1] });
});
