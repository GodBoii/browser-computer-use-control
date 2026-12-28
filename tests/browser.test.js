'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { createBrowser, tools } = require('..');

test('only schema-approved actions can reach the browser', async t => {
    const browser = createBrowser();
    t.after(() => browser.close());
    const names = tools().map(tool => tool.function.name);
    assert.equal(new Set(names).size, 28);
    for (const [name, args] of [
        ['close', {}], ['navigate', { url: 'file:///etc/' }], ['click', { element_id: true }],
        ['get_view', { action: 'status' }], ['click_coordinates', { x: 1, y: 2 }]
    ]) assert.equal((await browser.call(name, args)).outcome, 'not_executed');
    assert.equal((await browser.runtime()).state, 'stopped');
});

test('desktop agent controls, ownership, screenshots and pause', { timeout: 45000 }, async t => {
    const server = createServer((_req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end(`<title>Notes</title><input aria-label="Title"><input type="password" value="test-secret">
          <button onclick="this.textContent='Saved';this.id='done'">Save</button>
          <iframe srcdoc="<button>Frame action</button>"></iframe>`);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port;
    const frames = [];
    const browser = createBrowser({
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
        settings: { blockedDomains: ['example.com'] },
        authorize: ({ action }) => action !== 'go_back',
        onPreview: event => frames.push(event)
    });
    t.after(() => browser.close());
    const owner = { conversationId: 'chat', messageId: 'reply' };
    const { call } = browser;
    const start = await browser.start();
    assert.equal(start.status, 'connected', start.error);
    assert.equal((await call('go_back')).outcome, 'not_executed');
    assert.equal((await call('navigate', { url: 'https://sub.example.com' })).status, 'error');
    const view = await call('navigate', { url }, owner);
    assert.equal(view.status, 'success', view.error);
    assert.equal(JSON.stringify(view.interactive_elements).includes('test-secret'), false);
    assert.ok(view.screenshot_base64.startsWith('/9j/'));
    assert.ok(frames.some(event => event.step?.frame));
    assert.equal(await browser.preview({ ...owner, messageId: 'wrong' }), null);
    assert.ok(await browser.preview(owner));
    const title = { role: 'textbox', name: 'Title' };
    const input = await call('fill_control', { ...title, text: 'Hello' });
    assert.equal(input.verification, 'passed', input.error);
    assert.equal((await call('inspect_control', { role: 'button', name: 'Frame action' })).status, 'success');
    assert.ok((await call('click_coordinates', { x: 10, y: 10, screenshot_token: view.screenshot_token })).refresh_required);
    const wait = call('wait_for_element', { selector: '#done', timeout: 3 });
    const button = { role: 'button', name: 'Save' };
    const click = await call('click_control', button, { requestId: 'one' });
    assert.equal(click.status, 'success', click.error);
    assert.equal((await wait).status, 'success');
    assert.ok((await call('click_control', button, { requestId: 'one' })).duplicate_request);
    await call('open_new_tab', { url });
    assert.equal((await call('list_tabs')).tabs.length, 2);
    assert.ok((await call('click', { element_id: view.interactive_elements[0].id })).refresh_required);
    await call('switch_to_tab', { tab_index: 0 });
    const queued = call('refresh');
    browser.pause();
    assert.ok((await queued).paused);
    assert.ok((await call('status')).paused);
    assert.ok(browser.resume().success);
    assert.ok((await call('press_key', { key: 'Enter' })).refresh_required);
    const fresh = await call('get_view', { include_screenshot: false });
    assert.equal(fresh.status, 'success');
    assert.equal(fresh.screenshot_base64, undefined);
    assert.equal(fresh.interactive_elements[0].value, 'Hello');
    await browser.close();
    assert.equal((await browser.start()).outcome, 'not_executed');
});

test('pause while awaiting host approval prevents launch', async t => {
    const entered = Promise.withResolvers();
    const approved = Promise.withResolvers();
    const browser = createBrowser({ authorize: () => {
        entered.resolve();
        return approved.promise;
    } });
    t.after(() => browser.close());
    const launch = browser.start();
    await entered.promise;
    browser.pause();
    approved.resolve(true);
    assert.equal((await launch).paused, true);
    assert.equal((await browser.runtime()).connected, false);
});
