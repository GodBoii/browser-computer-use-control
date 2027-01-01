'use strict';

const { randomUUID } = require('node:crypto');
const { computerTools, parse } = require('./tools');

function failure(error, outcome = 'not_executed') {
    return { status: 'error', error, outcome };
}

async function requestApproval(authorize, command, signal) {
    const cancelled = Promise.withResolvers();
    const deny = () => cancelled.resolve(false);
    signal.addEventListener('abort', deny, { once: true });
    try {
        return await Promise.race([authorize({ ...command, signal }), cancelled.promise]) === true;
    } catch {
        return false;
    } finally {
        signal.removeEventListener('abort', deny);
    }
}

function createComputer({ authorize, windowIds, provider, desktopCapturer, powerMonitor } = {}) {
    if (typeof authorize !== 'function') throw new TypeError('Supply a host authorize callback.');
    if (!Array.isArray(windowIds) || !windowIds.length || windowIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
        throw new TypeError('Supply explicit positive windowIds.');
    }
    const allowed = new Set(windowIds);
    const driver = provider ?? require('./windows').createWindowsProvider({ desktopCapturer, windowIds });
    const seen = new Set();
    const references = new Map();
    const identities = new Map();
    let queue = Promise.resolve();
    let controller = new AbortController();
    let closing;
    let locked = powerMonitor?.getSystemIdleState?.(1) === 'locked';
    if (locked) controller.abort();

    function pause() {
        controller.abort();
        references.clear();
    }
    function lock() {
        locked = true;
        pause();
    }
    function unlock() { locked = false; }
    powerMonitor?.on('lock-screen', lock);
    powerMonitor?.on('unlock-screen', unlock);
    powerMonitor?.on('suspend', pause);

    async function windowState(id) {
        const state = await driver.window(id);
        if (!state || state.id !== id || !Number.isSafeInteger(state.processId) || state.processId <= 0) {
            throw new Error('Window unavailable.');
        }
        if (identities.has(id) && identities.get(id) !== state.processId) throw new Error('Window owner changed.');
        identities.set(id, state.processId);
        return structuredClone(state);
    }

    function remember(result, field, state, data) {
        const id = randomUUID();
        references.set(id, { state, data: structuredClone(data), time: performance.now() });
        if (references.size > 16) references.delete(references.keys().next().value);
        return { status: 'success', window_id: state.id, ...result, [field]: id };
    }

    async function execute(command, requestId, signal) {
        const { action, args, input } = command;
        const id = args.window_id;
        let dispatched = false;
        try {
            signal.throwIfAborted();
            const approved = await requestApproval(authorize, { action, args: structuredClone(args), input, requestId }, signal);
            if (approved !== true) return failure('Host denied desktop access.');
            signal.throwIfAborted();
            if (action === 'computer_list_windows') {
                const windows = [];
                for (const target of allowed) {
                    signal.throwIfAborted();
                    const state = await windowState(target);
                    if (state.visible) windows.push(state);
                }
                signal.throwIfAborted();
                return { status: 'success', windows };
            }
            const state = await windowState(id);
            signal.throwIfAborted();
            if (action === 'computer_get_window_state') return { status: 'success', window: state };
            if (!state.visible) return failure('Target window is hidden.');
            if (action === 'computer_get_screen_elements') {
                const result = await driver.observe(state, args, signal);
                signal.throwIfAborted();
                const elements = result.elements.map((item, index) => {
                    const element = { ...item, element_id: String(index + 1) };
                    if (element.IsPassword) {
                        delete element.Value;
                        delete element.Text;
                        delete element.SelectedText;
                    }
                    return element;
                });
                return remember({ elements, truncated: result.truncated }, 'observation_id', state, { elements });
            }
            if (!state.active && action !== 'computer_focus_window') return failure('Focus the approved window first.');
            if (action === 'computer_take_screenshot') {
                const image = await driver.capture(state, signal);
                signal.throwIfAborted();
                const { width, height, bounds } = image;
                return remember(image, 'screenshot_id', state, { width, height, bounds });
            }

            let target;
            if (args.observation_id || args.screenshot_id) {
                const ref = references.get(args.observation_id ?? args.screenshot_id);
                if (!ref || ref.state.id !== id || performance.now() - ref.time >= 30000) {
                    return { ...failure('Expired or mismatched reference. Observe again.'), refresh_required: true };
                }
                if (args.observation_id) {
                    target = ref.data.elements?.find(el => el.element_id === args.element_id);
                    if (!target?.IsEnabled || target.IsOffscreen || target.IsPassword || !target.RuntimeId) {
                        return failure('Control unavailable or protected.');
                    }
                } else {
                    target = ref.data;
                    if (!target.bounds || ['x','y','width','height'].some(k => state.bounds[k] !== ref.state.bounds[k])) {
                        return { ...failure('Window geometry changed.'), refresh_required: true };
                    }
                    for (const prefix of args.x === undefined ? ['from_', 'to_'] : ['']) {
                        if (args[prefix + 'x'] >= target.width || args[prefix + 'y'] >= target.height) return failure('Outside screenshot.');
                    }
                }
            }
            references.clear();
            signal.throwIfAborted();
            dispatched = true;
            const result = await driver.input(action, state, args, target, signal);
            signal.throwIfAborted();
            return { status: 'success', verification: 'unconfirmed', ...result };
        } catch (error) {
            return failure(signal.aborted ? 'Desktop session paused.' : error.message,
                dispatched ? 'unknown' : 'not_executed');
        }
    }

    function call(action, args = {}, { requestId = randomUUID() } = {}) {
        const command = parse(action, args);
        if (!command || (command.args.window_id !== undefined && !allowed.has(command.args.window_id))) {
            return Promise.resolve(failure('Invalid desktop tool, arguments or window.'));
        }
        if (controller.signal.aborted || closing) return Promise.resolve(failure('Desktop session paused.'));
        if (typeof requestId !== 'string' || !requestId || requestId.length > 256) {
            return Promise.resolve(failure('Invalid desktop request ID.'));
        }
        if (seen.has(requestId)) return Promise.resolve(failure('Repeated desktop request ID.', 'unknown'));
        seen.add(requestId);
        const { signal } = controller;
        const job = queue.then(async () => {
            const result = await execute(command, requestId, signal);
            if (result.outcome === 'not_executed') seen.delete(requestId);
            return result;
        });
        queue = job.then(() => {}, () => {});
        return job;
    }

    function close() {
        if (!closing) {
            pause();
            powerMonitor?.off('lock-screen', lock);
            powerMonitor?.off('unlock-screen', unlock);
            powerMonitor?.off('suspend', pause);
            closing = queue.then(() => driver.close?.());
        }
        return closing;
    }

    return {
        call, pause, close,
        resume() {
            if (locked || closing) return false;
            if (controller.signal.aborted) controller = new AbortController();
            return true;
        },
        runtime: () => ({ paused: controller.signal.aborted, locked, closed: !!closing })
    };
}

module.exports = { createComputer, computerTools, ...require('./desktop') };
