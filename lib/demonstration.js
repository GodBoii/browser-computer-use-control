'use strict';

const { randomUUID } = require('node:crypto');
const { z } = require('zod');

// This function runs in the page. Never transmit field values or keyboard events.
function observe(binding) {
    if (window.top !== window || window[binding + '_stop']) return;
    const report = event => {
        if (!event.isTrusted) return;
        const node = event.composedPath().find(el => el instanceof Element &&
            el.matches('button,a[href],input,textarea,[role=button],[role=link]'));
        if (!node) return;
        const field = node.matches('textarea,input:not([type]),input[type=text],input[type=email],input[type=url],input[type=tel]');
        if ((event.type === 'change') !== field || (!field && node.matches('input'))) return;
        const role = field ? 'textbox' : node.matches('a,[role=link]') ? 'link' : 'button';
        const name = (node.getAttribute('aria-label') || node.labels?.[0]?.innerText || (!field && node.innerText) || '').trim();
        if (name && name.length <= 200) window[binding]({ role, name }).catch(() => {});
    };
    document.addEventListener('click', report, true);
    document.addEventListener('change', report, true);
    window[binding + '_stop'] = () => {
        document.removeEventListener('click', report, true);
        document.removeEventListener('change', report, true);
        delete window[binding + '_stop'];
    };
}

const control = z.strictObject({ role: z.enum(['button','link','textbox']), name: z.string().min(1).max(200) });

async function demonstrate(page, name) {
    z.string().min(1).max(200).parse(name);
    const binding = 'record_' + randomUUID().replaceAll('-', '');
    const steps = [];
    let stopped = false;
    let script;
    async function stop() {
        if (!stopped) {
            stopped = true;
            if (!page.isClosed()) {
                if (script) await page.removeScriptToEvaluateOnNewDocument(script.identifier);
                await page.evaluate(key => window[key + '_stop']?.(), binding).catch(() => {});
                await page.removeExposedFunction(binding);
            }
        }
        return { version: 1, name, steps: structuredClone(steps) };
    }
    await page.exposeFunction(binding, payload => {
        if (stopped || steps.length >= 500) return;
        const item = control.safeParse(payload);
        if (!item.success) return;
        const args = item.data;
        const field = args.role === 'textbox';
        if (field) args.text = '${input' + steps.length + '}';
        steps.push({ action: field ? 'fill_control' : 'click_control', args, approval: true });
    });
    try {
        script = await page.evaluateOnNewDocument(observe, binding);
        await page.evaluate(observe, binding);
        return stop;
    } catch (error) {
        await stop();
        throw error;
    }
}

module.exports = { demonstrate };
