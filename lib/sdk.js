'use strict';

const { tools } = require('./tools');
const { randomUUID } = require('node:crypto');

function instrument(browser, { plugins = [], authorize, limits = {}, readOnly = false, actions, onEvent }) {
    const listeners = new Set(onEvent ? [onEvent] : []);
    const allowed = actions === undefined ? null : new Set(actions);
    const reads = new Set(['status','get_view','read_page_text','inspect_control','list_tabs','wait_for_element','wait_for',
        'extract_text','extract_table','list_frames','extract_data','audit_accessibility','list_downloads','read_pdf']);
    const available = name => (!allowed || allowed.has(name)) && (!readOnly || reads.has(name));
    const definitions = tools();
    const custom = new Map();
    for (const plugin of plugins) {
        if (!/^plugin_[a-z0-9_]+$/.test(plugin.name) || custom.has(plugin.name) ||
            typeof plugin.run !== 'function' || typeof plugin.schema?.safeParse !== 'function') throw Error('Invalid plugin.');
        custom.set(plugin.name, plugin);
        definitions.push({ type: 'function', function: { name: plugin.name, description: plugin.description,
            parameters: require('zod').z.toJSONSchema(plugin.schema, { target: 'draft-7' }) } });
    }
    const max = limits.maxActions ?? Number.MAX_SAFE_INTEGER;
    const duration = limits.maxDurationMs ?? Number.MAX_SAFE_INTEGER;
    if (![max, duration].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid session budget.');
    let count = 0;
    let closed = false;
    const started = performance.now();
    const history = [];
    const pending = new Set();
    const completed = new Set();
    let control = new AbortController();
    function pause() {
        control.abort();
        return browser.pause();
    }
    const deny = error => ({ status: 'error', outcome: 'not_executed', error });
    function emit(event) {
        for (const listener of listeners) {
            try { Promise.resolve(listener({ ...event })).catch(() => console.warn('Session listener failed.')); }
            catch { console.warn('Session listener failed.'); }
        }
    }
    async function call(action, args = {}, meta = {}) {
        if (closed || !available(action)) return deny('Action unavailable.');
        if (count >= max || performance.now() - started >= duration) return deny('Session budget exhausted.');
        const requestId = meta.requestId ?? randomUUID();
        if (typeof action !== 'string' || typeof requestId !== 'string' || !requestId) {
            return deny('Invalid action or request ID.');
        }
        const start = performance.now();
        const event = { action, requestId, at: Date.now(), index: ++count };
        emit({ ...event, type: 'start' });
        let result;
        try {
            const plugin = custom.get(action);
            if (plugin) {
                const parsed = plugin.schema.safeParse(args);
                if (completed.has(requestId) || pending.has(requestId)) {
                    return result = { status: 'error', outcome: 'unknown', duplicate_request: true, error: 'Repeated plugin request ID.' };
                }
                if (!parsed.success || control.signal.aborted) return result = deny('Invalid plugin request.');
                pending.add(requestId);
                try {
                    const { signal } = control;
                    const cancelled = Promise.withResolvers();
                    const denyOnPause = () => cancelled.resolve(false);
                    signal.addEventListener('abort', denyOnPause, { once: true });
                    let approved;
                    try {
                        approved = await Promise.race([cancelled.promise,
                            authorize?.({ action, args: structuredClone(parsed.data), request_id: requestId, signal })]);
                    } finally { signal.removeEventListener('abort', denyOnPause); }
                    if (approved !== true || closed || (await browser.runtime()).control !== 'agent') return result = deny('Plugin denied.');
                    if (signal.aborted) return result = deny('Plugin paused.');
                    completed.add(requestId);
                    if (completed.size > 256) completed.delete(completed.values().next().value);
                    result = { status: 'success', data: await plugin.run(parsed.data, signal) };
                } finally { pending.delete(requestId); }
            } else result = await browser.call(action, args, { ...meta, requestId });
            return result;
        } catch {
            return result = { status: 'error', outcome: 'unknown', error: 'Action failed. Inspect before retrying.' };
        } finally {
            const summary = { ...event, type: 'finish', status: result?.status, verification: result?.verification,
                elapsedMs: Math.round(performance.now() - start) };
            history.push(summary);
            if (history.length > 500) history.shift();
            emit(summary);
        }
    }
    return { ...browser, call, pause,
        resume() {
            const result = browser.resume();
            if (result.success && control.signal.aborted) control = new AbortController();
            return result;
        },
        start: () => call('status'),
        tools: () => structuredClone(definitions.filter(d => available(d.function.name))),
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        trace: () => structuredClone(history),
        close() { closed = true; control.abort(); listeners.clear(); return browser.close(); }
    };
}
module.exports = { instrument };
