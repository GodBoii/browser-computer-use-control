'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPool, createBrowser, recordWorkflow, runWorkflow, monitor, vision } = require('..');

test('record concurrent inputs in call order with distinct placeholders', async () => {
    const first = Promise.withResolvers();
    const recorder = recordWorkflow({
        call: action => action === 'type' ? first.promise : { status: 'success' }
    }, 'inputs');
    const slow = recorder.call('type', { text: 'a' });
    await recorder.call('fill_control', { text: 'b' });
    first.resolve({ status: 'success' });
    await slow;
    assert.deepEqual(recorder.snapshot().steps, [
        { action: 'type', args: { text: '${input0}' } },
        { action: 'fill_control', args: { text: '${input1}' } }
    ]);
});

test('reject incomplete workflow checkpoints before replaying input', async () => {
    let calls = 0;
    const controller = { call() { calls++; return { status: 'success' }; } };
    const workflow = { version: 1, name: 'save', steps: [{ action: 'click' }] };
    const { checkpoint } = await runWorkflow(controller, workflow);
    for (const patch of [{ run: undefined }, { run: '' }, { next: null }, { next: undefined }]) {
        await assert.rejects(runWorkflow(controller, workflow, { checkpoint: { ...checkpoint, ...patch } }), /checkpoint/);
    }
    assert.equal(calls, 1);
});

test('abort during checkpoint write leaves a resumable persisted checkpoint', async () => {
    const controller = new AbortController();
    let saved;
    const result = await runWorkflow({ call: assert.fail }, { version: 1, name: 'save', steps: [{ action: 'click' }] }, {
        signal: controller.signal, onCheckpoint(state) { saved = state; controller.abort(); }
    });
    assert.equal(result.status, 'paused');
    assert.deepEqual(saved, result.checkpoint);
});

test('pool releases a failed session once and continues serving queued work', async () => {
    let closed = 0;
    const pool = createPool({ concurrency: 1, create: () => ({
        start: () => ({ status: 'connected' }),
        close() { if (++closed === 1) throw Error('cleanup failed'); }
    }) });
    const failed = pool.submit(() => 1);
    const next = pool.submit(() => 2);
    await assert.rejects(failed, /cleanup failed/);
    assert.equal(await next, 2);
    await pool.close();
    assert.equal(closed, 2);
});

test('monitor handles undefined as a reading and stops notifications after cancellation', async () => {
    const readings = [undefined, 1, 2];
    const changes = [];
    const done = Promise.withResolvers();
    const stop = monitor(() => {
        if (readings.length === 1) { stop(); done.resolve(); }
        return readings.shift();
    }, (value, previous) => changes.push([previous, value]), 100, done.reject);
    try {
        await done.promise;
        await require('node:timers/promises').setImmediate();
        assert.deepEqual(changes, [[undefined, 1]]);
    } finally { stop(); }
});

test('a cancelled visual wait does not capture a screenshot', async () => {
    let captures = 0;
    await assert.rejects(vision.waitForVisualChange({ call() { captures++; return {}; } },
        { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(captures, 0);
});

test('plugin calls reject invalid IDs without dispatch or corrupting trace history', async t => {
    let calls = 0;
    const browser = createBrowser({ authorize: () => true, plugins: [
        { name: 'plugin_count', schema: require('zod').strictObject({}), run: () => ++calls }
    ] });
    t.after(() => browser.close());
    for (const requestId of ['', {}, () => {}]) {
        assert.equal((await browser.call('plugin_count', {}, { requestId })).outcome, 'not_executed');
    }
    assert.equal(calls, 0);
    assert.deepEqual(browser.trace(), []);
    const run = () => browser.call('plugin_count', {}, { requestId: 'once' });
    const [first, repeated] = await Promise.all([run(), run()]);
    assert.equal(first.status, 'success');
    assert.equal(repeated.outcome, 'unknown');
    assert.equal((await run()).duplicate_request, true);
    assert.equal(calls, 1);
});

test('explicit resume retries a denied desktop step but never repeats dispatched input', async t => {
    let accepted = false;
    let inputs = 0;
    const computer = require('../lib/computer').createComputer({
        windowIds: [1], authorize: () => accepted, provider: {
            window: () => ({ id: 1, processId: 1, active: true, visible: true }),
            input() { inputs++; return { verification: 'passed' }; }
        }
    });
    t.after(computer.close);
    const workflow = { version: 1, name: 'focus', steps: [{ action: 'computer_focus_window', args: { window_id: 1 } }] };
    const denied = await runWorkflow(null, workflow, { computer });
    assert.equal(denied.checkpoint.uncertain, false);
    accepted = true;
    const resume = () => runWorkflow(null, workflow, { computer, checkpoint: denied.checkpoint });
    assert.equal((await resume()).status, 'success');
    const duplicate = await resume();
    assert.equal(duplicate.status, 'error');
    assert.equal(duplicate.checkpoint.uncertain, true);
    assert.equal(inputs, 1);
});

test('aborting a pool job during cleanup waits for close and rejects the job', async () => {
    const signal = new AbortController();
    const closing = Promise.withResolvers();
    const release = Promise.withResolvers();
    const pool = createPool({ create: () => ({
        start: () => ({ status: 'connected' }),
        pause: assert.fail,
        close() { closing.resolve(); return release.promise; }
    }) });
    const task = pool.submit(() => 1, { signal: signal.signal });
    await closing.promise;
    signal.abort();
    release.resolve();
    await assert.rejects(task, { name: 'AbortError' });
    await pool.close();
});

test('abort releases unanswered workflow decisions and preserves dispatch uncertainty', { timeout: 2000 }, async () => {
    for (const approval of [true, false]) {
        const controller = new AbortController();
        const pending = Promise.withResolvers();
        let calls = 0;
        const browser = { call() { calls++; return { status: 'success', verification: 'unconfirmed' }; } };
        const ask = () => { pending.resolve(); return new Promise(() => {}); };
        const job = runWorkflow(browser, { version: 1, name: 'verify', steps: [{ action: 'click', approval }] },
            { signal: controller.signal, approve: ask, verify: ask });
        await pending.promise;
        controller.abort();
        const result = await job;
        assert.equal(result.status, approval ? 'paused' : 'error');
        assert.equal(Boolean(result.checkpoint.uncertain), !approval);
        assert.equal(calls, approval ? 0 : 1);
    }
});
