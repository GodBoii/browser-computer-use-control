'use strict';

const { z } = require('zod');
const { diffControls, capture, ocr, compareScreenshots, region } = require('./vision');

const target = z.strictObject({
    role: z.string().min(1), name: z.string().min(1),
    frame_url: z.string().optional(), scope_role: z.string().optional(), scope_name: z.string().optional()
});

// Exact, host-supplied alternatives only. Never repeat an attempted action.
async function act(browser, action, alternatives, options = {}) {
    const targets = z.array(target).min(1).max(8).parse(alternatives);
    if (!['click_control', 'fill_control', 'inspect_control'].includes(action)) throw Error('Unsupported semantic action.');
    let result;
    for (const control of targets) {
        const args = action === 'fill_control' ? { ...control, text: options.text } :
            action === 'click_control' && options.expect ? { ...control, expect: options.expect } : control;
        result = await browser.call(action, args);
        if (result.code !== 'missing' || result.outcome !== 'not_executed') return result;
    }
    return result;
}

async function fillForm(browser, fields, { signal } = {}) {
    if (!Array.isArray(fields) || fields.length > 100) throw Error('Invalid form.');
    const plan = fields.map(field => ({ controls: z.array(target).min(1).max(8).parse(field.controls),
        text: z.string().max(100000).parse(field.text) }));
    let completed = 0;
    for (const field of plan) {
        signal?.throwIfAborted();
        const result = await act(browser, 'fill_control', field.controls, { text: field.text });
        if (result.status !== 'success' || result.verification !== 'passed') {
            return { status: 'error', completed, result };
        }
        completed++;
    }
    return { status: 'success', completed };
}

function observeChanges(browser, { limit = 250 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw Error('Invalid observation limit.');
    let previous = [];
    let documentKey;
    return async function read() {
        const view = await browser.call('get_view', { include_screenshot: false });
        if (view.status !== 'success') throw Error(view.error);
        const key = JSON.stringify([view.url, view._observation_document]);
        const reset = key !== documentKey;
        const controls = view.interactive_elements.slice(0, limit);
        const delta = diffControls(reset ? [] : previous, controls);
        previous = structuredClone(controls);
        documentKey = key;
        return { reset, url: view.url, truncated: view.interactive_elements.length > limit, ...delta };
    };
}

async function locateText(browser, text, { confidence = 70 } = {}) {
    if (typeof text !== 'string' || !text.trim() || !Number.isFinite(confidence) || confidence < 0 || confidence > 100) {
        throw Error('Invalid text or confidence.');
    }
    const { image, token } = await capture(browser);
    const { words } = await ocr(image);
    const expected = text.trim().toLowerCase().split(/\s+/);
    const matches = [];
    for (let i = 0; i <= words.length - expected.length; i++) {
        if (!expected.every((word, j) => words[i+j].confidence >= confidence &&
            words[i+j].text.toLowerCase() === word)) continue;
        const boxes = words.slice(i, i + expected.length).map(word => word.bbox);
        if (Math.max(...boxes.map(b => b.y0)) >= Math.min(...boxes.map(b => b.y1))) continue;
        const left = Math.min(...boxes.map(b => b.x0)), top = Math.min(...boxes.map(b => b.y0));
        matches.push({ left, top, width: Math.max(...boxes.map(b => b.x1)) - left,
            height: Math.max(...boxes.map(b => b.y1)) - top });
    }
    return { matches, token };
}

async function assertVisual(browser, expected, { bounds, tolerance = 24, maxRatio = 0 } = {}) {
    if (!Number.isFinite(maxRatio) || maxRatio < 0 || maxRatio > 1) throw Error('Invalid ratio.');
    const { image } = await capture(browser);
    const diff = await compareScreenshots(expected, bounds ? await region(image, bounds) : image, tolerance);
    if (diff.ratio > maxRatio) throw Error('Visual assertion failed at ' + JSON.stringify(diff.bounds));
    return diff;
}

function summarizeTrace(events) {
    const times = events.filter(event => event.type === 'finish').map(event => event.elapsedMs).sort((a,b) => a-b);
    return { actions: times.length, failures: events.filter(event => ['error','disconnected'].includes(event.status)).length,
        unconfirmed: events.filter(event => event.verification === 'unconfirmed').length,
        p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? 0, totalMs: times.reduce((a,b) => a+b, 0) };
}

module.exports = { act, fillForm, observeChanges, locateText, assertVisual, summarizeTrace };
