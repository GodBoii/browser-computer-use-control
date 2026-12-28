'use strict';

const { z } = require('zod');
const selector = z.string().min(1).max(512);
const field = z.strictObject({
    selector, attribute: z.enum(['text', 'href', 'src', 'alt', 'title', 'datetime']).optional(),
    type: z.enum(['string', 'number', 'boolean']).optional()
});
const scope = { frame_index: z.int().min(0).optional() };
const definitions = {
    list_frames: ['List nested frame indices, names and origins.', {}],
    extract_data: ['Read rows in a frame and open shadow roots using CSS selectors.', {
        ...scope, rows: selector, fields: z.record(z.string().regex(/^[a-zA-Z][\w-]{0,63}$/), field)
            .refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 32),
        limit: z.int().min(1).max(500).optional()
    }],
    audit_accessibility: ['Check for missing image alternatives, form labels and button names.', scope],
    set_viewport: ['Set viewport dimensions and touch emulation. May reload the page.', {
        width: z.int().min(240).max(3840), height: z.int().min(240).max(2160), mobile: z.boolean()
    }]
};

async function run(page, args) {
    const frames = page.frames();
    if (args.action === 'list_frames') return { status: 'success', frames: frames.map((frame, index) => ({
        index, parent: frames.indexOf(frame.parentFrame()), url: frame.url(), name: frame.name()
    })) };
    if (args.action === 'set_viewport') {
        await page.setViewport({ width: args.width, height: args.height, isMobile: args.mobile, hasTouch: args.mobile });
        return { status: 'success', viewport: page.viewport() };
    }
    const frame = frames[args.frame_index ?? 0];
    if (!frame) throw Error('Frame no longer available.');
    const data = await frame.evaluate(({ action, rows, fields, limit = 100 }) => {
        function* deep(root, selector) {
            if (selector === ':scope') { yield root; return; }
            yield* root.querySelectorAll(selector);
            if (root.shadowRoot) yield* deep(root.shadowRoot, selector);
            for (const child of root.querySelectorAll('*')) {
                if (child.shadowRoot) yield* deep(child.shadowRoot, selector);
            }
        }
        if (action === 'audit_accessibility') {
            const issues = [];
            for (const el of deep(document, 'img:not([alt]),input:not([type=hidden]),select,textarea,button')) {
                if (el.tagName !== 'IMG' && (el.labels?.length || el.innerText?.trim() || el.getAttribute('aria-label') ||
                    el.getAttribute('aria-labelledby'))) continue;
                issues.push({ tag: el.localName, id: el.id, issue: el.tagName === 'IMG' ? 'missing alt' : 'check accessible name' });
                if (issues.length === 200) break;
            }
            return { issues };
        }
        const results = [];
        let budget = 250000;
        for (const row of deep(document, rows)) {
            if (results.length >= limit || budget <= 0) return { rows: results, truncated: true };
            const record = {};
            for (const [key, spec] of Object.entries(fields)) {
                const el = deep(row, spec.selector).next().value;
                const attr = spec.attribute ?? 'text';
                let value = !el ? null : attr === 'text' ? el.innerText?.trim() :
                    ['href', 'src'].includes(attr) ? el[attr] : el.getAttribute(attr);
                value = typeof value === 'string' ? value.slice(0, 4096) : null;
                budget -= value?.length ?? 1;
                if (spec.type === 'number') value = value && Number.isFinite(Number(value)) ? Number(value) : null;
                if (spec.type === 'boolean') value = value === 'true' ? true : value === 'false' ? false : null;
                record[key] = value;
            }
            results.push(record);
        }
        return { rows: results, truncated: false };
    }, args);
    return { status: 'success', source: frame.url(), ...data };
}

function exportRows(rows, format = 'json') {
    if (format === 'json') return JSON.stringify(rows, null, 2);
    if (!['csv', 'markdown'].includes(format)) throw Error('Unknown export format.');
    const keys = [...new Set(rows.flatMap(Object.keys))];
    const matrix = [keys, ...rows.map(row => keys.map(key => Object.hasOwn(row, key) ? row[key] : null))];
    if (format === 'markdown') {
        matrix.splice(1, 0, keys.map(() => '---'));
        return matrix.map(row => '| ' + row.map(v => String(v ?? '').replaceAll('|', '\\|').replace(/[\r\n]/g, ' ')).join(' | ') + ' |').join('\n');
    }
    return matrix.map(row => row.map(value => {
        let text = String(value ?? '');
        if (typeof value === 'string' && /^\s*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text;
        return '"' + text.replaceAll('"', '""') + '"';
    }).join(',')).join('\r\n');
}

async function collect(browser, query, { next, scroll = false, pages = 1, wait, signal } = {}) {
    if (!Number.isInteger(pages) || pages < 1 || pages > 100) throw Error('Invalid page count.');
    const seen = new Set();
    const records = [];
    for (let page = 1; page <= pages; page++) {
        signal?.throwIfAborted();
        const data = await browser.call('extract_data', query);
        if (data.status !== 'success') throw Error(data.error);
        const before = seen.size;
        for (const row of data.rows) {
            const key = JSON.stringify(row);
            if (!seen.has(key)) records.push({ ...row, _source: data.source });
            seen.add(key);
        }
        if (page === pages || seen.size === before || (!next && !scroll)) break;
        signal?.throwIfAborted();
        const step = scroll ? await browser.call('scroll', { direction: 'down' }) : await browser.call('click_control', next);
        if (step.status !== 'success') throw Error(step.error);
        if (wait) await wait(page, browser);
        else await require('node:timers/promises').setTimeout(400, null, { signal });
    }
    return records;
}

module.exports = { definitions, run, collect, exportRows };
