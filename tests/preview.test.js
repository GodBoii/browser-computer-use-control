const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');
const { showBrowserCursor } = require('../lib/browser-cursor');

const executablePath = [process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium']
    .find(file => file && fs.existsSync(file));

test('live preview folds into a memory-only browser history for its own turn', { skip: !executablePath }, async t => {
    const browser = await puppeteer.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const root = path.resolve(__dirname, '..');
    const tab = (await browser.pages())[0];
    await tab.setViewport({ width: 1200, height: 700 });
    await tab.setContent('<body style="background:#f2f5fa;margin:90px;font:24px system-ui;color:#18233b"><h1>Project notes</h1><p>Review the draft before sharing.</p><button style="padding:16px 32px">Review draft</button></body>');
    await showBrowserCursor(tab, 'button', 'Click', true);
    assert.equal(await tab.evaluate(() => {
        const rect = document.querySelector('button').getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2).tagName;
    }), 'BUTTON');
    const frame = await tab.screenshot({ type: 'jpeg', encoding: 'base64' });
    await tab.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await showBrowserCursor(tab, { x: 1190, y: 690 }, 'Hover', false);
    assert.equal(await tab.$eval('[data-aetheria-pointer]', host => host.style.transitionDuration), '0s');

    const page = await browser.newPage();
    // Exercise both motion modes regardless of the host's accessibility settings.
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await page.setContent('<body style="font:16px system-ui"><div class="message message-bot">Checking the draft…<div class="message-content"></div></div></body>');
    await page.addStyleTag({ path: path.join(root, 'renderer/preview.css') });
    const source = fs.readFileSync(path.join(root, 'renderer/preview.mjs')).toString('base64');
    await page.evaluate(async (source, frame) => {
        const { BrowserPreview } = await import('data:text/javascript;base64,' + source);
        window.snapshot = () => BrowserPreview.snapshot(document.querySelector('.message-bot'));
        window.addStep = (id, action) => preview.show({ ...owner, step: { id, action, frame } });
        window.requests = [];
        window.stream = { element: document.querySelector('.message-bot'), conversationId: 'chat' };
        window.active = true;
        window.preview = new BrowserPreview({
            getFrame: async owner => { requests.push(owner); return frame; },
            getStream: id => id === 'turn' && window.stream,
            isActive: () => active
        });
        window.owner = { messageId: 'turn', conversationId: 'chat', mode: 'headless' };
        preview.show({ ...owner, mode: 'visible' });
        preview.show({ ...owner, conversationId: 'other' });
    }, source, frame);
    assert.deepEqual(await page.evaluate(() => requests), []);
    await page.evaluate(() => preview.show(owner));
    await page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 1200);
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    assert.equal(await page.$eval('details', panel => panel.offsetWidth), 360);
    const dir = path.join(root, '.ui-check');
    fs.mkdirSync(dir, { recursive: true });
    for (const width of [800, 390]) {
        await page.setViewport({ width, height: 540 });
        await page.evaluate(dark => {
            document.body.classList.toggle('dark-mode', dark);
            document.body.style.background = dark ? '#151515' : 'white';
        }, width === 800);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        await page.screenshot({ path: path.join(dir, `chat-browser-${width}.png`) });
    }
    const height = await page.$eval('details', panel => panel.offsetHeight);
    await page.click('summary');
    const midFold = await page.$eval('details', panel => {
        const fold = panel.getAnimations({ subtree: true }).find(animation =>
            ['height', 'block-size'].includes(animation.transitionProperty));
        fold.pause();
        fold.currentTime = fold.effect.getTiming().duration * .25;
        return panel.offsetHeight;
    });
    assert.ok(midFold > 45 && midFold < height);
    await page.screenshot({ path: path.join(dir, 'chat-browser-fold.png') });
    await page.keyboard.press('Enter');
    await page.waitForFunction(full => document.querySelector('details').offsetHeight === full, {}, height);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => !document.querySelector('img').hasAttribute('src'));
    assert.ok(await page.$eval('details', panel => panel.offsetHeight <= 40));
    await page.screenshot({ path: path.join(dir, 'chat-browser-closed.png') });
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    const summary = await page.$('summary');
    await summary.tap();
    await page.waitForFunction(() => document.querySelector('details').open, { timeout: 2000 });
    assert.equal(await page.$eval('details', panel => panel.getAnimations({ subtree: true }).length), 0);
    await page.waitForFunction(() => document.querySelector('img').naturalWidth === 1200);
    await page.evaluate(() => { window.active = false; });
    await page.waitForFunction(() => document.querySelector('details').hidden);
    await page.evaluate(() => {
        window.active = true;
        addStep('one', 'navigate');
        addStep('two', 'click');
        addStep('two', 'click');
    });
    await page.waitForFunction(() => !document.querySelector('details').hidden);
    assert.equal(await page.$eval('output', el => el.textContent), '2 / 2 · Click');
    await page.click('[aria-label="Previous browser step"]');
    await page.evaluate(() => addStep('three', 'scroll'));
    assert.equal(await page.$eval('output', el => el.textContent), '1 / 3 · Navigate');
    await page.click('.preview-live');
    assert.equal(await page.$eval('output', el => el.textContent), '3 / 3 · Scroll');
    await page.evaluate(() => {
        preview.finish('turn');
        window.stream = null;
    });
    assert.equal(await page.$eval('details', el => el.open), false);
    await page.click('summary');
    await page.click('.preview-enlarge');
    await page.screenshot({ path: path.join(dir, 'chat-browser-dialog.png') });
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.$eval('dialog[open] output', el => el.textContent), '2 / 3 · Click');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.$eval('output', el => el.textContent), '3 / 3 · Scroll');
    assert.doesNotMatch(await page.evaluate(() => snapshot()), /chat-browser-preview|data:image/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('.preview-viewport').parentElement.tagName === 'DETAILS');
    await page.screenshot({ path: path.join(dir, 'chat-browser-steps.png') });
});
