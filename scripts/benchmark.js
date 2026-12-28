'use strict';

const { once } = require('node:events');
const { createBrowser, observeChanges, summarizeTrace } = require('..');

async function main() {
    const server = require('node:http').createServer((_, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end(Array.from({ length: 100 }, (_, i) => '<button>Row ' + i + '</button>').join(''));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const session = createBrowser();
    try {
        const start = await session.start();
        if (start.status !== 'connected') throw Error(start.error);
        const view = await session.call('navigate', { url: 'http://127.0.0.1:' + server.address().port });
        if (view.status !== 'success') throw Error(view.error);
        const read = observeChanges(session);
        const full = await read();
        if (full.changes.length !== 100) throw Error('Incomplete benchmark fixture.');
        let bytes = 0;
        for (let i = 0; i < 10; i++) bytes += Buffer.byteLength(JSON.stringify(await read()));
        console.log(JSON.stringify({ ...summarizeTrace(session.trace()), fullBytes: Buffer.byteLength(JSON.stringify(full)),
            meanUnchangedBytes: bytes / 10, rssMiB: Math.round(process.memoryUsage().rss / 1048576) }, null, 2));
    } finally {
        server.close();
        await session.close();
    }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
