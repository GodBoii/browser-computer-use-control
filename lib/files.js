'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { z } = require('zod');
const id = z.string().min(1).max(128);
const definitions = {
    upload_file: ['Upload an approved file to one file input.', { file_id: id, selector: z.string().min(1).max(512) }],
    list_downloads: ['List recent download IDs, progress and suggested names.', {}],
    cancel_download: ['Cancel a download by ID.', { download_id: id }],
    read_pdf: ['Read or search pages of an approved PDF.', {
        file_id: id, page: z.int().positive().optional(), pages: z.int().min(1).max(50).optional(),
        query: z.string().min(1).max(500).optional()
    }]
};

async function readPdf(file, { page = 1, pages = 1, query }) {
    const pdf = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdf.getDocument({ data: new Uint8Array(await fs.readFile(file)), useWorkerFetch: false,
        disableFontFace: true, isEvalSupported: false, stopAtErrors: true });
    try {
        const doc = await task.promise;
        if (page > doc.numPages) throw Error('PDF page out of range.');
        const matches = [];
        let remaining = 64000;
        for (let i = page; i <= doc.numPages && i < page + pages && remaining; i++) {
            const current = await doc.getPage(i);
            const content = await current.getTextContent();
            const text = content.items.map(item => item.str ?? '').join(' ');
            current.cleanup();
            const index = query ? text.toLowerCase().indexOf(query.toLowerCase()) : 0;
            if (index < 0) continue;
            const start = Math.max(0, index - 250);
            const excerpt = text.slice(start, start + remaining);
            remaining -= excerpt.length;
            matches.push({ page: i, text: excerpt, truncated: excerpt.length < text.length });
        }
        return { status: 'success', total_pages: doc.numPages, matches };
    } finally {
        await task.destroy();
    }
}

function createFiles({ uploads = {}, documents = {}, downloadDir, onDownload }) {
    const downloads = new Map();
    let client;
    async function bind(browser) {
        if (!downloadDir) {
            const session = await browser.target().createCDPSession();
            await session.send('Browser.setDownloadBehavior', { behavior: 'deny' });
            return;
        }
        if (!path.isAbsolute(downloadDir)) throw Error('Use an absolute download directory.');
        await fs.mkdir(downloadDir, { recursive: true });
        client = await browser.target().createCDPSession();
        downloads.clear();
        client.on('Browser.downloadWillBegin', ({ guid, suggestedFilename }) => {
            downloads.set(guid, { id: guid, name: suggestedFilename, state: 'inProgress' });
            if (downloads.size > 200) downloads.delete(downloads.keys().next().value);
        });
        client.on('Browser.downloadProgress', ({ guid, state, receivedBytes, totalBytes }) => {
            const entry = downloads.get(guid);
            if (!entry) return;
            Object.assign(entry, { state, receivedBytes, totalBytes });
            if (onDownload) Promise.resolve().then(() => onDownload({ ...entry })).catch(() => {
                console.warn('Download listener failed.');
            });
        });
        await client.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloadDir, eventsEnabled: true });
    }
    async function run(page, args, active) {
        if (args.action === 'list_downloads') return { status: 'success', downloads: structuredClone([...downloads.values()]) };
        if (args.action === 'cancel_download') {
            if (downloads.get(args.download_id)?.state !== 'inProgress') throw Error('Download unavailable.');
            await client.send('Browser.cancelDownload', { guid: args.download_id });
            return { status: 'success' };
        }
        const pdf = args.action === 'read_pdf';
        const map = pdf ? documents : uploads;
        const file = Object.hasOwn(map, args.file_id) && map[args.file_id];
        if (!file || !path.isAbsolute(file)) throw Error('File not approved.');
        const stat = await fs.lstat(file).catch(() => null);
        if (!stat?.isFile() || stat.size > 64 * 1024 * 1024) throw Error('File unavailable or over 64 MiB.');
        if (pdf) return readPdf(file, args);
        const inputs = await page.$$(args.selector);
        try {
            if (inputs.length !== 1 || !await inputs[0].evaluate(el => el.matches('input[type=file]:enabled') && !el.webkitdirectory)) {
                throw Error('Expected one enabled file input.');
            }
            if (!active()) throw Error('Browser control changed.');
            await inputs[0].uploadFile(file);
            const verified = await inputs[0].evaluate((el, name) => el.files?.[0]?.name === name, path.basename(file)).catch(() => false);
            return { status: 'success', outcome: 'input_dispatched', verification: verified ? 'passed' : 'unconfirmed' };
        } finally {
            await Promise.all(inputs.map(input => input.dispose()));
        }
    }
    return { bind, run };
}
module.exports = { definitions, createFiles };
