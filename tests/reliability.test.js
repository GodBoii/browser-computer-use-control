'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { createBrowser } = require('..');

async function fixture(t, handler, options = {}) {
    const server = createServer(handler).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const browser = createBrowser({ executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, ...options });
    t.after(() => browser.close());
    const start = await browser.start();
    assert.equal(start.status, 'connected', start.error);
    return { browser, url: 'http://127.0.0.1:' + server.address().port };
}

test('verify delayed results, recover missing controls and never replay dispatched input', async t => {
    const { browser, url } = await fixture(t, (_, res) => res.end(`
        <body aria-busy="true"><output>Count 0</output>
        <select><option>A</option><option>B</option></select>
        <button onclick="setTimeout(()=>document.querySelector('output').textContent='Count '+(++n),100)">Add</button>
        <button onclick="setTimeout(()=>document.querySelector('#late').hidden=false,200)">Reveal</button>
        <button hidden id="late" onclick="this.textContent='Done'">Late</button>
        <script>let n=0;setTimeout(()=>{
            document.body.removeAttribute('aria-busy');
            document.title='Ready';
        },400)</script>`));
    const { call } = browser;
    const view = await call('navigate', { url, expect: { state: 'ready', timeout: 3 } });
    assert.equal(view.verification, 'passed', view.error);
    assert.equal(view.title, 'Ready');
    const element_id = view.interactive_elements.find(element => element.tag === 'select').id;
    const select = value => call('select_option', { element_id, value }, { requestId: 'select' });
    assert.equal((await select('missing')).outcome, 'not_executed');
    assert.equal((await select('B')).verification, 'passed');
    assert.equal((await select('B')).duplicate_request, true);
    const wait = condition => call('wait_for', { condition });
    assert.equal((await wait({ state: 'url', url })).status, 'success');
    assert.equal((await wait({ state: 'hidden', selector: '#late' })).status, 'success');
    const click = (name, expect) => call('click_control', { role: 'button', name, expect });
    assert.equal((await click('Reveal')).status, 'success');
    const recovered = await click('Late', { state: 'text', text: 'Done', timeout: 2 });
    assert.equal(recovered.verification, 'passed', recovered.error);
    assert.equal(recovered.recovered, true);
    const result = await click('Add', { state: 'text', text: 'Count 2', timeout: 0.5 });
    assert.equal(result.status, 'error');
    assert.equal(result.verification, 'unconfirmed');
    assert.equal(result.outcome, 'input_dispatched');
    assert.equal(result.check.timed_out, true);
    assert.equal((await wait({ state: 'text', text: 'Count 1', timeout: 1 })).status, 'success');
    assert.equal((await wait({ state: 'url', url: 'file:///bad' })).outcome, 'not_executed');
    const pending = wait({ state: 'text', text: 'never appears' });
    await call('list_tabs');
    browser.pause();
    assert.equal((await pending).cancelled, true);
});

test('modal decisions are host-only, fail closed and work across new tabs', async t => {
    const seen = [];
    const { browser, url } = await fixture(t, (_, res) => res.end(`
        <button onclick="alert('Notice');this.textContent=confirm('Proceed?')?'yes':prompt('Name')">Ask</button>`), {
        onDialog({ type }) {
            seen.push(type);
            if (type === 'confirm') throw Error('denied');
            return { accept: true, promptText: type === 'prompt' ? 'Answered' : undefined };
        }
    });
    await browser.call('open_new_tab', { url });
    const result = await browser.call('click_control', { role: 'button', name: 'Ask',
        expect: { state: 'text', text: 'Answered', timeout: 2 } });
    assert.equal(result.verification, 'passed', result.error);
    assert.deepEqual(seen, ['alert', 'confirm', 'prompt']);
});

test('blocked requests never reach the server through links, redirects or images', async t => {
    const hits = [];
    const { browser, url } = await fixture(t, (req, res) => {
        const blocked = url.replace('127.0.0.1', 'localhost') + '/private';
        res.setHeader('Content-Type', 'text/html');
        if (req.url === '/private') hits.push(req.headers.host);
        if (req.url === '/redirect') res.writeHead(302, { Location: blocked });
        res.end(`<img src="${blocked}"><a href="${blocked}">Forbidden</a>`);
    }, { settings: { blockedDomains: ['localhost'] } });
    const { call } = browser;
    assert.equal((await call('navigate', { url: 'http://sub.localhost./' })).status, 'error');
    assert.equal((await call('navigate', { url })).status, 'success');
    const link = await call('click_control', { role: 'link', name: 'Forbidden' });
    assert.equal(link.outcome, 'input_dispatched', link.error);
    const redirected = await call('navigate', { url: url + '/redirect' });
    assert.equal(redirected.status, 'error', redirected.error);
    assert.deepEqual(hits, []);
});
