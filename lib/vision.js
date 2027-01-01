'use strict';

const sharp = require('sharp');
const { setTimeout: sleep } = require('node:timers/promises');

async function region(image, { left = 0, top = 0, width, height, zoom = 1 } = {}) {
    const source = sharp(image, { limitInputPixels: 32000000 });
    const meta = await source.metadata();
    width ??= meta.width - left;
    height ??= meta.height - top;
    if (![left, top, width, height].every(Number.isInteger) || left < 0 || top < 0 || width <= 0 || height <= 0 ||
        width + left > meta.width || height + top > meta.height || !Number.isFinite(zoom) || zoom < 0.25 || zoom > 4 ||
        width * height * zoom * zoom > 32000000) throw Error('Invalid image region.');
    return source.extract({ left, top, width, height }).resize(Math.max(1, Math.round(width * zoom))).png().toBuffer();
}

async function compareScreenshots(before, after, tolerance = 24) {
    if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance > 255) throw Error('Invalid channel tolerance.');
    const [a, b] = await Promise.all([before, after].map(img => sharp(img, { limitInputPixels: 16000000 })
        .toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true })));
    const { width, height } = a.info;
    if (width !== b.info.width || height !== b.info.height) throw Error('Image dimensions changed.');
    let left = width, top = height, right = -1, bottom = -1, pixels = 0;
    for (let i = 0; i < a.data.length; i += 3) {
        if (Math.abs(a.data[i] - b.data[i]) <= tolerance && Math.abs(a.data[i+1] - b.data[i+1]) <= tolerance &&
            Math.abs(a.data[i+2] - b.data[i+2]) <= tolerance) continue;
        pixels++;
        const x = (i / 3) % width, y = Math.floor(i / 3 / width);
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
    }
    return { pixels, ratio: pixels / (width * height),
        bounds: pixels ? { left, top, width: right - left + 1, height: bottom - top + 1 } : null };
}

async function ocr(image) {
    const { langPath } = require('@tesseract.js-data/eng');
    const worker = await require('tesseract.js').createWorker('eng', 1, { langPath, cacheMethod: 'none' });
    try {
        const { data } = await worker.recognize(image, {}, { blocks: true, text: true });
        return { text: data.text, words: (data.blocks ?? []).flatMap(b => b.paragraphs.flatMap(p =>
            p.lines.flatMap(line => line.words.map(({ text, bbox, confidence }) => ({ text, bbox, confidence }))))) };
    } finally { await worker.terminate(); }
}

async function capture(browser) {
    const view = await browser.call('get_view');
    if (!view.screenshot_base64) throw Error(view.error || 'No image returned.');
    return { image: Buffer.from(view.screenshot_base64, 'base64'), controls: view.interactive_elements, token: view.screenshot_token };
}

async function visualMap(browser) {
    const { image, controls, token } = await capture(browser);
    const { width, height } = await sharp(image).metadata();
    const labels = controls.slice(0, 250).map(({ bounds, id }) => {
        const x = Math.max(0, Math.min(width - 96, Math.round(bounds.x)));
        const y = Math.max(0, Math.min(height - 20, Math.round(bounds.y)));
        if (!Number.isSafeInteger(id) || !Number.isFinite(x+y)) return '';
        return '<g transform="translate(' + x + ' ' + y + ')"><rect width="92" height="20" fill="#1744cd" rx="4"/>' +
            '<text x="4" y="15" font-size="13" fill="white">' + id + '</text></g>';
    });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' + labels.join('') + '</svg>';
    return { image: await sharp(image).composite([{ input: Buffer.from(svg) }]).png().toBuffer(), controls, token };
}

async function waitForVisualChange(browser, { timeoutMs = 5000, minRatio = 0.001, signal } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000 || !(minRatio > 0 && minRatio <= 1)) throw Error('Invalid visual wait.');
    signal?.throwIfAborted();
    const initial = await capture(browser);
    signal?.throwIfAborted();
    const until = performance.now() + timeoutMs;
    while (performance.now() < until) {
        await sleep(Math.min(150, until - performance.now()), null, { signal });
        if (performance.now() >= until) break;
        const current = await capture(browser);
        signal?.throwIfAborted();
        const diff = await compareScreenshots(initial.image, current.image);
        signal?.throwIfAborted();
        if (diff.ratio >= minRatio) {
            const image = await region(current.image, diff.bounds);
            signal?.throwIfAborted();
            return { ...diff, image };
        }
    }
    throw Error('Visual wait expired.');
}

function diffControls(previous, current) {
    const map = new Map(previous.map(item => [item.id, item]));
    const changes = [];
    for (const item of current) {
        if (JSON.stringify(map.get(item.id)) !== JSON.stringify(item)) changes.push(item);
        map.delete(item.id);
    }
    return { changes, removed: [...map.keys()] };
}

module.exports = { capture, visualMap, region, compareScreenshots, ocr, waitForVisualChange, diffControls };
