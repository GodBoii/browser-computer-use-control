'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createBrowser, snapshot, restore, vision } = require('..');

test('closing cancels a browser decision even if the host never responds', { timeout: 3000 }, async () => {
    const entered = Promise.withResolvers();
    const browser = createBrowser({ authorize({ signal }) {
        entered.resolve(signal);
        return new Promise(() => {});
    } });
    const start = browser.start();
    const signal = await entered.promise;
    await browser.close();
    assert.ok(signal.aborted);
    assert.equal((await start).outcome, 'not_executed');
});

test('Chrome allowlist, masked shadow content, visual map and session restore', async t => {
    assert.throws(() => createBrowser({ settings: { allowedDomains: [] } }));
    let blocked = 0;
    const server = require('node:http').createServer((req, res) => {
        if (req.url === '/private') blocked++;
        if (req.url === '/redirect') {
            res.writeHead(302, { Location: 'http://localhost:' + server.address().port + '/private' });
            return res.end();
        }
        res.setHeader('Content-Type', 'text/html');
        res.end(`<body style="margin:0"><article></article><button>Review</button>
            <script>document.querySelector('article').attachShadow({mode:'open'}).innerHTML =
            '<div class="sensitive" style="background:black;width:100px;height:100px">secret</div>'</script>
            <img src="http://localhost:${server.address().port}/private">`);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const options = { settings: { allowedDomains: ['127.0.0.1'] }, maskSelectors: ['.sensitive'] };
    const browser = createBrowser(options);
    t.after(() => browser.close());
    const started = await browser.start();
    assert.equal(started.status, 'connected', started.error);
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    assert.equal((await browser.call('navigate', { url: url.replace('127.0.0.1', 'localhost') })).outcome, 'not_executed');
    const view = await browser.call('navigate', { url });
    assert.equal(view.status, 'success', view.error);
    const { image } = await vision.visualMap(browser);
    const pixel = await require('sharp')(image).extract({ left: 50, top: 50, width: 1, height: 1 }).raw().toBuffer();
    assert.ok(pixel[0] > 240);
    const tabs = await snapshot(browser);
    assert.equal(tabs[0].url, url);
    await browser.close();
    const fresh = createBrowser(options);
    t.after(() => fresh.close());
    await fresh.start();
    await restore(fresh, tabs);
    assert.deepEqual(await snapshot(fresh), tabs);
    assert.equal((await fresh.call('navigate', { url: url + 'redirect' })).status, 'error');
    assert.equal(blocked, 0);
});

test('read only scope and pause cancel a pending plugin approval', async t => {
    const read = createBrowser({ readOnly: true });
    t.after(() => read.close());
    assert.equal((await read.call('navigate', {url:'https://example.com'})).outcome, 'not_executed');
    let ran = false;
    const browser = createBrowser({ authorize: () => new Promise(() => {}),
        plugins: [{ name: 'plugin_test', schema: require('zod').strictObject({}), run: () => { ran = true; } }] });
    t.after(() => browser.close());
    const pending = browser.call('plugin_test');
    browser.pause();
    assert.equal((await pending).outcome, 'not_executed');
    assert.equal(ran, false);
});
