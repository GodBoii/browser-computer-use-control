'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createBrowser, exportRows, collect } = require('..');

test('approved transfers, PDF text, shadow rows, frames, pagination and exports', async t => {
    const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'buc-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'sample.txt');
    await fs.writeFile(file, 'Contents');
    const pdf = path.join(dir, 'test.pdf');
    const server = require('node:http').createServer((req, res) => {
        if (req.url === '/download') {
            res.setHeader('Content-Disposition', 'attachment; filename="report.txt"');
            return res.end('Report');
        }
        res.setHeader('Content-Type', 'text/html');
        res.end(`<input type=file><a href="/download" download>Export</a>
        <button onclick="document.querySelector('article').shadowRoot.querySelector('b').innerText='2'">Next</button>
        <article></article><script>document.querySelector('article').attachShadow({mode:'open'}).innerHTML='<b>1</b>'</script>
        <iframe srcdoc="<p>Nested</p>"></iframe>`);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port;
    const browser = createBrowser({ uploads: { sample: file }, documents: { doc: pdf }, downloadDir: dir });
    t.after(() => browser.close());
    const { call } = browser;
    assert.equal((await browser.start()).status, 'connected');
    assert.equal((await call('navigate', { url })).status, 'success');
    assert.equal((await call('upload_file', { file_id: pdf, selector: 'input' })).status, 'error');
    assert.equal((await call('upload_file', { file_id: 'sample', selector: 'input' })).verification, 'passed');
    assert.equal((await call('list_frames')).frames.length, 2);
    const query = { rows: 'article', fields: { amount: { selector: 'b', type: 'number' } } };
    assert.deepEqual((await collect(browser, query, { pages: 2, next: { role: 'button', name: 'Next' } }))
        .map(row => row.amount), [1, 2]);
    assert.match(exportRows([{ x: '=1' }], 'csv'), /'=1/);
    await call('click_control', { role: 'link', name: 'Export' });
    let download;
    for (let i = 0; i < 30; i++) {
        download = (await call('list_downloads')).downloads[0];
        if (download?.state === 'completed') break;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(download?.state, 'completed');
    assert.equal(await fs.readFile(path.join(dir, download.id), 'utf8'), 'Report');
    const chrome = await require('puppeteer-core').launch({ executablePath: process.env.PUPPETEER_EXECUTABLE_PATH ||
        require('../lib/browser-locations').getBrowserCandidates({ platform: process.platform, env: process.env,
            homeDir: require('node:os').homedir() }).find(require('node:fs').existsSync), pipe: true });
    try {
        const page = await chrome.newPage();
        await page.setContent('<h1>Sample</h1>');
        await page.pdf({ path: pdf });
    } finally { await chrome.close(); }
    const result = await call('read_pdf', { file_id: 'doc', query: 'sample' });
    assert.match(result.matches?.[0]?.text ?? '', /Sample/, result.error);
});
