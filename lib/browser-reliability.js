'use strict';

async function waitForCondition(page, condition, signal) {
    const { state, timeout = 10 } = condition;
    const options = { timeout: timeout * 1000, signal };
    let handle;
    try {
        if (condition.selector !== undefined) {
            handle = await page.waitForSelector(condition.selector, {
                ...options, visible: state === 'visible', hidden: state === 'hidden'
            });
        } else {
            handle = await page.waitForFunction(expected => {
                if (expected.state === 'url') return location.href === new URL(expected.url).href;
                if (expected.state === 'text') return document.body?.innerText.includes(expected.text) ?? false;
                return document.readyState === 'complete' && !document.querySelector('[aria-busy="true"]');
            }, { ...options, polling: 100 }, condition);
        }
        signal.throwIfAborted();
        return { status: 'success', state, url: page.url(),
            ...(condition.selector !== undefined && { selector: condition.selector }) };
    } catch (error) {
        const cancelled = signal.aborted;
        const timed_out = !cancelled && error.name === 'TimeoutError';
        return { status: 'error', cancelled, timed_out,
            error: cancelled ? 'Wait cancelled.' : timed_out ? 'Page condition timed out.' : 'Could not evaluate page condition.' };
    } finally {
        await handle?.dispose().catch(() => {});
    }
}

// A modal blocks the page, so the host decision must run outside the command queue.
function bindDialogs(browser, decide, active, pending) {
    const seen = new WeakSet();
    function bind(page) {
        if (!page || seen.has(page)) return;
        seen.add(page);
        page.on('dialog', async dialog => {
            if (!active()) return;
            const controller = new AbortController();
            pending.add(controller);
            const timer = setTimeout(() => controller.abort(), 10000);
            const cancelled = new Promise(resolve => {
                controller.signal.addEventListener('abort', () => resolve(null), { once: true });
            });
            let choice;
            try {
                if (decide && dialog.type() !== 'beforeunload') {
                    choice = await Promise.race([cancelled, decide({
                        type: dialog.type(), message: dialog.message(), url: page.url(), signal: controller.signal
                    })]);
                }
            } catch {
                choice = null;
            } finally {
                clearTimeout(timer);
                pending.delete(controller);
            }
            const text = choice?.promptText;
            const valid = text === undefined || (dialog.type() === 'prompt' && typeof text === 'string' && text.length <= 8192);
            const accept = active() && !controller.signal.aborted && choice?.accept === true && valid;
            // A closed target or a human may have already resolved the dialog.
            await (accept ? dialog.accept(text) : dialog.dismiss()).catch(() => {});
        });
    }
    browser.on('targetcreated', target => {
        if (target.type() === 'page') target.page().then(bind).catch(() => {});
    });
    return bind;
}

module.exports = { waitForCondition, bindDialogs };
