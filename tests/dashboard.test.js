'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createDesktop } = require('browser-use-control/computer');

test('desktop operations require approval and preserve negative monitor coordinates', async () => {
    let paused = false;
    let stop;
    const desktop = createDesktop({
        screen: { getAllDisplays: () => [{ id: 9, workArea: { x: -1600, y: 0, width: 1600, height: 800 } }] },
        globalShortcut: { register(_key, fn) { stop = fn; return true; }, unregister() {} },
        authorize: ({ operation }) => operation === 'displays'
    });
    await assert.rejects(desktop.readText(), /denied/);
    assert.deepEqual(await desktop.arrange({ call: (_, args) => args }, 1, 9, 'right'),
        { window_id: 1, x: -800, width: 800, y: 0, height: 800 });
    const unregister = desktop.emergencyStop([{ pause() { paused = true; } }]);
    stop();
    unregister();
    assert.ok(paused);
});

test('supervision controls, session isolation, timeline and responsive layout', async t => {
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || require('../lib/browser-locations').findBrowserExecutable({
        platform: process.platform, env: process.env, homeDir: require('node:os').homedir(), exists: require('node:fs').existsSync
    });
    const browser = await require('puppeteer-core').launch({ executablePath, pipe: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<body style="margin:36px;background:#f5f3ed;color:#193e35;font:22px system-ui"><p>REPORTS / DECEMBER</p><h1>Monthly sales</h1><hr><p>Orders &nbsp; 1,280</p><button>Export report</button>');
    const frame = await page.screenshot({ encoding: 'base64', type: 'jpeg' });
    await page.setContent('<main></main>');
    await page.addStyleTag({ path: 'renderer/dashboard.css' });
    await page.evaluate(async (source, frame) => {
        const { mountDashboard } = await import('data:text/javascript;base64,' + source);
        window.panel = mountDashboard(document.querySelector('main'), {
            sessions: [{ id: 'a', name: 'Reports' }, { id: 'b', name: 'Inbox' }],
            command: async (_, action) => ({ success: action !== 'takeControl' })
        });
        for (const action of ['navigate', 'read_page_text', 'click_control', 'extract_table']) {
            panel.show('a', { step: { action, frame } });
        }
    }, readFileSync('renderer/dashboard.mjs').toString('base64'), frame);
    for (const width of [1040, 375]) {
        await page.setViewport({ width, height: 680 });
        await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: width === 375 ? 'reduce' : 'no-preference' }]);
        await page.click('[data-step="1"]');
        assert.equal(await page.$eval('small', el => el.textContent), '2 / 4');
        await page.click('.live');
        await page.click('[data-command=pause]');
        await page.waitForFunction(() => document.querySelector('[data-command=pause]').textContent === 'Resume');
        await page.click('[data-command=pause]');
        assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
        if (process.env.BUC_PREVIEW) await page.screenshot({ path: '.ui-check/dashboard-' + width + '.png', fullPage: true });
        await page.click('.play');
        await page.click('.play');
        await page.select('header select', 'b');
        assert.equal(await page.$('img[src]'), null);
        await page.click('[data-command=takeControl]');
        await page.waitForSelector('output:not([hidden])');
        await page.select('header select', 'a');
    }
    await page.evaluate(() => panel.destroy());
    assert.equal(await page.$('.buc'), null);
});
