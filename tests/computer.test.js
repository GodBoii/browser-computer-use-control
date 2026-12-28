'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createComputer, computerTools } = require('browser-use-control/computer');
const { chord, gesture } = require('../lib/computer/gestures');

function fixture(t, authorize = () => true) {
    const state = { id: 7, active: true, visible: true, processId: 9, bounds: { x: 0, y: 0, width: 800, height: 600 } };
    const inputs = [];
    const monitor = new EventEmitter();
    const provider = {
        window: () => structuredClone(state),
        observe: () => ({ elements: [
            { RuntimeId: '1,2', IsEnabled: true, Name: 'Draft' },
            { RuntimeId: '3,4', IsEnabled: true, IsPassword: true, Value: 'private' }
        ] }),
        capture: () => ({ width: 400, height: 300, bounds: { ...state.bounds }, screenshot_base64: 'fixture' }),
        input: (action, _state, args, target) => {
            inputs.push({ action, args, target });
            return { verification: 'passed' };
        }
    };
    const computer = createComputer({ authorize, provider, windowIds: [7], powerMonitor: monitor });
    t.after(computer.close);
    return { ...computer, inputs, state, monitor };
}

const win = { window_id: 7 };

test('native controls are opt-in, scoped and strictly validated', async t => {
    assert.throws(() => createComputer(), /authorize/);
    assert.throws(() => createComputer({ authorize: () => true }), /windowIds/);
    const definitions = computerTools();
    assert.equal(definitions.length, 13);
    assert.ok(definitions.every(item => item.function.name.startsWith('computer_')));
    const { call, inputs } = fixture(t, () => false);
    for (const [name, args] of [
        ['computer_focus_window', win], ['computer_get_window_state', { window_id: 8 }],
        ['computer_run_command', win], ['computer_click_mouse', { ...win, x: 1, y: 1 }],
        ['computer_list_windows', { authorize: true }]
    ]) assert.equal((await call(name, args)).outcome, 'not_executed');
    assert.equal(inputs.length, 0);
});

test('element handles are immutable, single-use and exclude password fields', async t => {
    const { call, inputs } = fixture(t);
    const view = await call('computer_get_screen_elements', win);
    assert.ok(!JSON.stringify(view).includes('private'));
    view.elements[0].RuntimeId = '9,9';
    const args = { ...win, observation_id: view.observation_id, element_id: '2', element_action: 'invoke' };
    assert.equal((await call('computer_perform_element_action', args)).status, 'error');
    args.element_id = '1';
    const run = () => call('computer_perform_element_action', args, { requestId: 'once' });
    const [first, second] = await Promise.all([run(), run()]);
    assert.equal(first.verification, 'passed');
    assert.equal(second.status, 'error');
    assert.equal((await call('computer_perform_element_action', args)).refresh_required, true);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].target.RuntimeId, '1,2');
});

test('reject stale screenshots, changed owners, invalid positions and focus loss', async t => {
    const { call, state, inputs } = fixture(t);
    const { screenshot_id } = await call('computer_take_screenshot', win);
    const click = x => call('computer_click_mouse', { ...win, x, y: 2, screenshot_id });
    assert.equal((await click(400)).status, 'error');
    state.active = false;
    assert.equal((await click(20)).status, 'error');
    state.active = true;
    state.bounds.x++;
    assert.equal((await click(20)).refresh_required, true);
    state.processId++;
    assert.equal((await call('computer_focus_window', win)).status, 'error');
    assert.equal(inputs.length, 0);
});

test('lock cancels pending approvals and old queue entries across resume', async t => {
    const entered = Promise.withResolvers();
    const approval = Promise.withResolvers();
    const { call, monitor, inputs, resume, close } = fixture(t, () => {
        entered.resolve();
        return approval.promise;
    });
    const first = call('computer_focus_window', win);
    const second = call('computer_focus_window', win);
    await entered.promise;
    monitor.emit('lock-screen');
    assert.equal(resume(), false);
    monitor.emit('unlock-screen');
    assert.ok(resume());
    approval.resolve(true);
    assert.equal((await first).status, 'error');
    assert.equal((await second).status, 'error');
    assert.equal(inputs.length, 0);
    await close();
    assert.equal(monitor.listenerCount('lock-screen'), 0);
    assert.equal(resume(), false);
});

test('key and pointer releases survive native provider failures', async () => {
    const released = [];
    const keyboard = {
        pressKey: async () => { throw new Error('interrupted'); },
        releaseKey: async (...keys) => released.push(keys)
    };
    const guard = () => {};
    await assert.rejects(chord(['ctrl', 'a'], guard, { keyboard, Key: { LeftControl: 5, A: 2 } }));
    const mouse = {
        setPosition: position => { mouse.position = position; },
        getPosition: () => mouse.position,
        pressButton: () => { throw new Error('interrupted'); },
        releaseButton: key => released.push(key)
    };
    class Point { constructor(x, y) { this.x = x; this.y = y; } }
    const image = { bounds: { x: -800, y: 10, width: 800, height: 600 }, width: 400, height: 300 };
    await assert.rejects(gesture('computer_click_mouse', { id: 7 }, { x: 20, y: 50 }, image,
        guard, async () => {}, new AbortController().signal, { mouse, Point, Button: { LEFT: 1 } }), /interrupted/);
    assert.deepEqual(mouse.position, new Point(-760, 110));
    assert.deepEqual(released, [[5, 2], 1]);
});

test('real Windows helper reads only a disposable hidden form', { skip: process.platform !== 'win32' }, async t => {
    const { WindowsAccessibilityWorker } = require('../lib/computer/windows-accessibility-worker');
    const { buildScript } = require('../lib/computer/windows-accessibility');
    const { literal } = require('../lib/computer/literal');
    const worker = new WindowsAccessibilityWorker();
    t.after(() => worker.close());
    const title = "Demo ' ’ “ café";
    const { stdout } = await worker.run(`
        Add-Type -AssemblyName System.Windows.Forms
        $form = New-Object System.Windows.Forms.Form
        try {
            $form.Text = ${literal(title)}
            $hwnd = $form.Handle
            ${buildScript({ windowId: 12345, text: title }).replaceAll('12345', '$hwnd')}
        } finally { $form.Dispose() }
    `, { timeout: 45000 });
    const result = JSON.parse(stdout);
    assert.equal(result.status, 'success', result.error);
    assert.ok(result.window_id > 0);
});

test('closing releases a pending host decision even when the host never answers', { timeout: 2000 }, async () => {
    const entered = Promise.withResolvers();
    const desktop = createComputer({ windowIds: [7], provider: {}, authorize() {
        entered.resolve();
        return new Promise(() => {});
    } });
    const result = desktop.call('computer_list_windows');
    await entered.promise;
    await desktop.close();
    assert.equal((await result).outcome, 'not_executed');
});
