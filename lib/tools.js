'use strict';

const { z } = require('zod');

const string = z.string().min(1).max(8192);
const url = z.url({ protocol: /^https?$/ }).refine(value => {
    const parsed = new URL(value);
    return !parsed.username && !parsed.password;
});
const text = z.string().max(100000);
const id = { element_id: z.int().positive() };
const tab = { tab_index: z.int().nonnegative() };
const frame = { frame_url: string.optional() };
const control = { ...frame, role: string, name: string, scope_role: string.optional(), scope_name: string.optional() };
const point = { x: z.int().nonnegative(), y: z.int().nonnegative(), screenshot_token: string };

const timeout = z.number().min(0.01).max(60).optional();
const condition = z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('ready'), timeout }),
    z.strictObject({ state: z.literal('url'), url, timeout }),
    z.strictObject({ state: z.literal('text'), text: string, timeout }),
    z.strictObject({ state: z.enum(['visible', 'hidden']), selector: string, timeout })
]);
const verifiable = new Set(['navigate', 'open_new_tab', 'refresh', 'go_back', 'go_forward',
    'click_control', 'click', 'click_by_text', 'click_coordinates', 'press_key', 'type', 'select_option']);
const definitions = new Map();
function register(name, description, fields = {}) {
    if (verifiable.has(name)) {
        fields = { ...fields, expect: condition.optional() };
        description += ' Optionally verify a page condition after dispatch with expect.';
    }
    definitions.set(name, { description, schema: z.strictObject(fields) });
}

register('status', 'Start or reconnect the managed local browser before other commands.');
register('navigate', 'Open an absolute HTTP(S) URL in the active tab.', { url });
register('get_view', 'Read visible controls, IDs and bounds. Set include_screenshot false to skip the JPEG.', {
    include_screenshot: z.boolean().optional()
});
register('read_page_text', 'Read rendered text across frames, optionally around a literal query.', {
    ...frame, query: string.optional(), max_chars: z.int().min(1).max(16000).optional()
});
register('inspect_control', 'Inspect one exact accessible role and name across frames and shadow roots.', control);
register('click_control', 'Click one unique accessible control. Scope by region if needed.', {
    ...control, expect_popup: z.boolean().optional()
});
register('fill_control', 'Replace and verify text in a unique accessible control.', { ...control, text });
register('click', 'Click an element from the current view.', id);
register('type', 'Enter text into an observed field.', { ...id, text, clear_existing: z.boolean().optional() });
register('hover', 'Move the pointer over an observed element.', id);
register('focus_element', 'Focus an observed field.', id);
register('select_option', 'Select an option by its value.', { ...id, value: text });
register('click_by_text', 'Click a text match, optionally limited to a CSS selector. Prefer click_control.', {
    text: string, element_type: string.optional()
});
register('click_coordinates', 'Click viewport pixels with the current screenshot token.', point);
register('drag_coordinates', 'Drag between viewport positions with the current screenshot token.', {
    ...point, end_x: point.x, end_y: point.y
});
register('press_key', 'Press a key or shortcut such as Control+A.', { key: string });
register('scroll', 'Scroll most of one viewport.', { direction: z.enum(['up', 'down']) });
register('wait_for', 'Wait for document readiness, exact URL, rendered text or CSS visibility. Timeout in seconds.', { condition });
register('wait_for_element', 'Wait for a CSS selector with a timeout in seconds.', {
    selector: string, timeout: z.number().positive().max(60).optional(),
    state: z.enum(['attached', 'visible', 'hidden']).optional()
});
register('extract_text', 'Read visible text from an observed element.', id);
register('extract_table', 'Extract an observed table as Markdown.', id);
register('list_tabs', 'List tab titles, URLs and zero-based indices.');
register('open_new_tab', 'Open a new active tab at an absolute HTTP(S) URL.', { url });
register('switch_to_tab', 'Activate a tab by its current index.', tab);
register('close_tab', 'Close a tab by its current index.', tab);
register('go_back', 'Go back in the current tab.');
register('go_forward', 'Go forward in the current tab.');
register('refresh', 'Reload the active tab.');

for (const moduleName of ['./data', './files']) {
    for (const [name, [description, fields]] of Object.entries(require(moduleName).definitions)) register(name, description, fields);
}

function tools() {
    return Array.from(definitions, ([name, { description, schema }]) => ({
        type: 'function',
        function: { name, description, parameters: z.toJSONSchema(schema, { target: 'draft-7' }) }
    }));
}

function parseCall(name, args) {
    return definitions.get(name)?.schema.safeParse(args);
}

module.exports = { tools, parseCall };
