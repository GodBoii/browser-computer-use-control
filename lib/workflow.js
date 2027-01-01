'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { z } = require('zod');
const step = z.strictObject({
    action: z.string().min(1), args: z.record(z.string(), z.unknown()).optional(),
    repeat: z.int().min(1).max(100).optional(), approval: z.boolean().optional(),
    when: z.strictObject({ variable: z.string(), equals: z.union([z.string(), z.boolean(), z.number()]) }).optional()
});
const schema = z.strictObject({ version: z.literal(1), name: z.string().max(200), steps: z.array(step).max(500) });

function resolve(value, variables) {
    if (typeof value === 'string' && /^\$\{[\w.-]+\}$/.test(value)) {
        const key = value.slice(2, -1);
        if (!Object.hasOwn(variables, key)) throw Error('Missing workflow variable ' + key);
        return structuredClone(variables[key]);
    }
    if (Array.isArray(value)) return value.map(item => resolve(item, variables));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, resolve(v, variables)]));
    return value;
}

function planWorkflow(input, variables = {}) {
    const workflow = schema.parse(input);
    const plan = [];
    for (const item of workflow.steps) {
        if (item.when && variables[item.when.variable] !== item.when.equals) continue;
        for (let i = 0; i < (item.repeat ?? 1); i++) {
            if (plan.length >= 1000) throw Error('Workflow too large.');
            plan.push({ action: item.action, args: resolve(item.args ?? {}, { ...variables, iteration: i }), approval: item.approval });
        }
    }
    return plan;
}

function composeWorkflow(name, ...parts) {
    return schema.parse({ version: 1, name, steps: parts.flatMap(part => schema.parse(part).steps) });
}

function exportWorkflow(input) {
    const workflow = JSON.stringify(schema.parse(input), null, 2);
    return "const { runWorkflow } = require('browser-use-control');\nconst workflow = " + workflow +
        ";\nmodule.exports = (browser, options) => runWorkflow(browser, workflow, options);\n";
}

async function decision(signal, ask) {
    if (!signal) return await ask() === true;
    if (signal.aborted) return false;
    const cancelled = Promise.withResolvers();
    const abort = () => cancelled.resolve(false);
    signal.addEventListener('abort', abort, { once: true });
    try {
        return await Promise.race([cancelled.promise, ask()]) === true;
    } finally {
        signal.removeEventListener('abort', abort);
    }
}

async function runWorkflow(browser, input, { variables, checkpoint, onCheckpoint, approve, signal, computer, verify } = {}) {
    const plan = planWorkflow(input, variables);
    const fingerprint = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    if (checkpoint !== undefined && (checkpoint?.fingerprint !== fingerprint ||
        typeof checkpoint.run !== 'string' || !checkpoint.run.trim() ||
        !Number.isSafeInteger(checkpoint.next) || checkpoint.next < 0 || checkpoint.next > plan.length ||
        (checkpoint.uncertain !== undefined && checkpoint.uncertain !== false))) {
        throw Error('Invalid or uncertain checkpoint. Inspect the last action before continuing.');
    }
    const run = checkpoint?.run ?? randomUUID();
    let next = checkpoint?.next ?? 0;
    const state = () => ({ fingerprint, run, next });
    for (; next < plan.length;) {
        const item = plan[next];
        const target = item.action.startsWith('computer_') ? computer : browser;
        if (!target) throw Error('Computer access unavailable.');
        if ((item.approval && !await decision(signal, () => approve?.(structuredClone(item), next))) || signal?.aborted) {
            return { status: 'paused', checkpoint: state() };
        }
        await onCheckpoint?.({ ...state(), uncertain: true });
        if (signal?.aborted) {
            await onCheckpoint?.(state());
            return { status: 'paused', checkpoint: state() };
        }
        const result = await target.call(item.action, item.args, { requestId: run + '-' + next });
        if (!['success', 'connected'].includes(result.status) ||
            (result.verification === 'unconfirmed' && !await decision(signal, () => verify?.(item, result, next)))) {
            const stopped = { ...state(), uncertain: result.outcome !== 'not_executed' };
            await onCheckpoint?.(stopped);
            return { status: 'error', error: result.error ?? 'Unconfirmed action.', checkpoint: stopped };
        }
        next++;
        await onCheckpoint?.(state());
    }
    return { status: 'success', checkpoint: state() };
}

// Capture SDK calls explicitly. Replace entered text with a variable before retaining it.
function recordWorkflow(browser, name) {
    const steps = [];
    return {
        async call(action, args = {}, meta) {
            const saved = structuredClone(args);
            if (/^(plugin_|computer_)/.test(action)) throw Error('Record browser actions only.');
            if (steps.length >= 500) throw Error('Recording is full.');
            const step = { action, args: saved, input: ['type', 'fill_control'].includes(action) };
            if (step.input) delete saved.text;
            steps.push(step);
            try {
                const result = await browser.call(action, args, meta);
                step.complete = ['success', 'connected'].includes(result.status);
                return result;
            } finally {
                if (!step.complete) steps.splice(steps.indexOf(step), 1);
            }
        },
        snapshot() {
            const recorded = steps.filter(step => step.complete).map(({ action, args, input }, index) => ({
                action, args: input ? { ...args, text: '${input' + index + '}' } : args
            }));
            return schema.parse({ version: 1, name, steps: structuredClone(recorded) });
        }
    };
}

function schedule(task, intervalMs, onError = console.error) {
    if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 2147483647) throw Error('Invalid interval.');
    const controller = new AbortController();
    let timer;
    async function tick() {
        try { await task(controller.signal); } catch (error) { onError(error); }
        if (!controller.signal.aborted) timer = setTimeout(tick, intervalMs);
    }
    timer = setTimeout(tick, intervalMs);
    return () => { controller.abort(); clearTimeout(timer); };
}

module.exports = { planWorkflow, runWorkflow, recordWorkflow, composeWorkflow, exportWorkflow, schedule };
