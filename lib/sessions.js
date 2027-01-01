'use strict';

const { schedule } = require('./workflow');

function createPool({ concurrency = 2, create = options => require('..').createBrowser(options) } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw Error('Invalid concurrency.');
    const queue = [];
    const running = new Set();
    let closed = false;

    async function execute(job) {
        const { signal, task, options, resolve, reject } = job;
        let session, value;
        const abort = () => session.pause();
        const errors = [];
        try {
            signal.throwIfAborted();
            session = create(options);
            signal.addEventListener('abort', abort, { once: true });
            const start = await session.start();
            if (start.status !== 'connected') throw Error(start.error);
            signal.throwIfAborted();
            value = await task(session, signal);
        } catch (error) {
            errors.push(error);
        }
        signal.removeEventListener('abort', abort);
        try { await session?.close(); } catch (error) { errors.push(error); }
        if (errors.length) reject(errors.length === 1 ? errors[0] : new AggregateError(errors));
        else if (signal.aborted) reject(signal.reason);
        else resolve(value);
        running.delete(job);
        pump();
    }

    function pump() {
        while (!closed && running.size < concurrency && queue.length) {
            const job = queue.shift();
            running.add(job);
            job.signal.removeEventListener('abort', job.cancel);
            job.done = Promise.resolve().then(() => execute(job));
        }
    }

    function submit(task, { priority = 0, signal, options = {} } = {}) {
        return new Promise((resolve, reject) => {
            if (closed || options.profileDir || !Number.isFinite(priority)) throw Error('Pool closed or invalid job. Use isolated profiles.');
            const controller = new AbortController();
            const job = { task, options: { ...options }, priority, resolve, reject, controller,
                signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal };
            job.signal.throwIfAborted();
            job.cancel = () => {
                const index = queue.indexOf(job);
                if (index !== -1) queue.splice(index, 1);
                reject(job.signal.reason);
            };
            job.signal.addEventListener('abort', job.cancel, { once: true });
            queue.push(job);
            queue.sort((a,b) => b.priority - a.priority);
            pump();
        });
    }
    return {
        submit, parallel: (tasks, options) => Promise.all(tasks.map(task => submit(task, options))),
        stats: () => ({ queued: queue.length, running: running.size, closed }),
        async close() {
            closed = true;
            for (const job of [...queue, ...running]) job.controller.abort();
            await Promise.allSettled([...running].map(job => job.done));
        }
    };
}

function monitor(read, onChange, intervalMs, onError) {
    let last;
    let initialized = false;
    return schedule(async signal => {
        const value = await read(signal);
        if (signal.aborted) return;
        const snapshot = structuredClone(value);
        if (initialized && !require('node:util').isDeepStrictEqual(last, value)) await onChange(value, last);
        last = snapshot;
        initialized = true;
    }, intervalMs, onError);
}

async function snapshot(session) {
    const state = await session.runtime();
    if (!state.connected || state.busy) throw Error('Wait for an idle connected session.');
    return state.tabs.filter(tab => /^https?:/.test(tab.url)).map(({ url, active }) => ({ url, active }));
}

async function restore(session, tabs) {
    if (!Array.isArray(tabs) || tabs.length > 50) throw Error('Invalid tab list.');
    const state = await session.runtime();
    if (state.tabs.length !== 1 || state.tabs[0].url !== 'about:blank') throw Error('Restore into a new blank browser.');
    for (const [i, tab] of tabs.entries()) {
        const result = await session.call(i ? 'open_new_tab' : 'navigate', { url: tab.url });
        if (result.status !== 'success') throw Error(result.error);
    }
    const tab_index = tabs.findIndex(tab => tab.active);
    if (tab_index >= 0) {
        const switched = await session.call('switch_to_tab', { tab_index });
        if (switched.status !== 'success') throw Error(switched.error);
    }
}

module.exports = { createPool, monitor, snapshot, restore };
