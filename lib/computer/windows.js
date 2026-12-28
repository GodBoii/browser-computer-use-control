'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { WindowsAccessibilityWorker } = require('./windows-accessibility-worker');
const { buildScript, focusGuard } = require('./windows-accessibility');
const { unicodeTypingScript } = require('./windows-keyboard');
const { chord, gesture } = require('./gestures');

function createWindowsProvider({ desktopCapturer, windowIds }) {
    if (process.platform !== 'win32') throw new Error('Supply a native provider for this platform.');
    const { Window, windowManager } = require('node-window-manager');
    const worker = new WindowsAccessibilityWorker();
    const owners = new Map(windowIds.map(id => [id, new Window(id).processId]));

    function resolve(id) {
        const target = new Window(id);
        if (!target.isWindow() || !owners.get(id) || owners.get(id) !== target.processId) {
            throw new Error('Approved window no longer available.');
        }
        return target;
    }

    function window(id) {
        const target = resolve(id);
        return {
            id, processId: target.processId, visible: target.isVisible(),
            title: target.getTitle(), bounds: target.getBounds(),
            active: windowManager.getActiveWindow()?.id === id
        };
    }

    function foreground(id, signal) {
        signal.throwIfAborted();
        const target = resolve(id);
        if (!target.isVisible() || windowManager.getActiveWindow()?.id !== id) {
            throw new Error('Target lost foreground focus.');
        }
        return target;
    }

    async function run(script) {
        const result = JSON.parse((await worker.run(script)).stdout);
        if (result.status !== 'success') throw new Error(result.error || 'Windows action unavailable.');
        return result;
    }

    function observe(state, args, signal) {
        signal.throwIfAborted();
        resolve(state.id);
        return run(buildScript({
            windowId: state.id, elementType: args.element_type, automationId: args.automation_id,
            text: args.text, panel: args.panel, limit: args.limit
        }));
    }

    async function physicalBounds(state, signal) {
        const { bounds } = await observe(state, { limit: 1 }, signal);
        if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) ||
            bounds.width < 1 || bounds.height < 1) throw new Error('Window bounds unavailable.');
        return bounds;
    }

    async function capture(state, signal) {
        if (!desktopCapturer) throw new Error('Pass Electron desktopCapturer to enable window screenshots.');
        const bounds = await physicalBounds(state, signal);
        foreground(state.id, signal);
        const scale = Math.min(1, 2560 / Math.max(bounds.width, bounds.height));
        const sources = await desktopCapturer.getSources({
            types: ['window'],
            thumbnailSize: { width: Math.round(bounds.width * scale), height: Math.round(bounds.height * scale) }
        });
        const source = sources.find(item => item.id.split(':')[1] === String(state.id));
        if (!source || source.thumbnail.isEmpty()) throw new Error('Window capture unavailable.');
        const after = await physicalBounds(state, signal);
        foreground(state.id, signal);
        if (!sameBounds(bounds, after)) throw new Error('Window moved during capture.');
        const { width, height } = source.thumbnail.getSize();
        return { bounds, width, height, screenshot_base64: source.thumbnail.toJPEG(85).toString('base64') };
    }

    async function input(action, state, args, target, signal) {
        const id = state.id;
        const guard = () => foreground(id, signal);
        signal.throwIfAborted();
        if (action === 'computer_focus_window') {
            resolve(id).bringToTop();
            for (let i = 0; i < 20 && !window(id).active; i++) await delay(25, undefined, { signal });
            guard();
            return { verification: 'passed' };
        }
        if (action === 'computer_resize_window') {
            const destination = { width: args.width, height: args.height };
            if (args.x !== undefined) Object.assign(destination, { x: args.x, y: args.y });
            guard().setBounds({ ...state.bounds, ...destination });
            const bounds = resolve(id).getBounds();
            const verified = Object.entries(destination).every(([key, value]) => bounds[key] === value);
            return { bounds, verification: verified ? 'passed' : 'unconfirmed' };
        }
        if (action === 'computer_perform_element_action') {
            guard();
            const result = await run(buildScript({
                windowId: id, runtimeId: target.RuntimeId, action: args.element_action, value: args.value
            }));
            return { ...result, verification: args.element_action === 'set_value' ? 'passed' : 'unconfirmed' };
        }
        if (action === 'computer_type_text') {
            if (!target.IsFocused || target.IsReadOnly || !target.Patterns?.includes('Value')) {
                throw new Error('Observe a focused editable control first.');
            }
            guard();
            await worker.run(focusGuard(target.RuntimeId) + '\n' + unicodeTypingScript(args.text));
            return { input_sent: true };
        }
        const nut = require('@nut-tree-fork/nut-js');
        if (action === 'computer_press_hotkey') return chord(args.keys, guard, nut);
        const bounds = await physicalBounds(state, signal);
        if (!sameBounds(bounds, target.bounds)) throw new Error('Capture the window again before using coordinates.');
        return gesture(action, state, args, target, guard, run, signal, nut);
    }

    return { window, capture, observe, input, close: () => worker.close() };
}

function sameBounds(a, b) {
    return ['x', 'y', 'width', 'height'].every(key => a[key] === b[key]);
}

module.exports = { createWindowsProvider };
