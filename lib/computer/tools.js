'use strict';

const { z } = require('zod');
const { ACTIONS } = require('./windows-accessibility');

const windowId = { window_id: z.int().positive() };
const observation = { ...windowId, observation_id: z.uuid(), element_id: z.string().regex(/^[1-9][0-9]{0,2}$/) };
const pixel = z.int().nonnegative();
const point = { ...windowId, screenshot_id: z.uuid(), x: pixel, y: pixel };
const text = z.string().min(1).max(1024);
const size = z.int().min(100).max(8192);
const tools = new Map();

function add(name, description, fields, input = false) {
    tools.set('computer_' + name, { description, schema: z.strictObject(fields), input });
}

add('list_windows', 'List visible windows approved by the host.', {});
add('get_window_state', 'Read current bounds, title and foreground status.', windowId);
add('get_screen_elements', 'Observe controls in this window. Reobserve after input or after 30 seconds.', {
    ...windowId, text: text.optional(), automation_id: text.optional(), panel: text.optional(),
    element_type: z.enum(['button','edit','text','link','checkbox','radio','combobox','list','menu','tab']).optional(),
    limit: z.int().min(1).max(500).optional()
});
add('take_screenshot', 'Capture the foreground window as a JPEG. Use returned image pixels for gestures.', windowId);
add('focus_window', 'Bring the specified approved window to the foreground.', windowId, true);
add('resize_window', 'Resize the approved window in native window units.', {
    ...windowId, width: size, height: size, x: z.int().min(-65536).max(65536).optional(),
    y: z.int().min(-65536).max(65536).optional()
}, true);
add('perform_element_action', 'Act on an observed element. Supply value only for set_value or set_range.', {
    ...observation, element_action: z.enum([...ACTIONS]), value: z.string().max(16000).optional()
}, true);
add('type_text', 'Insert Unicode text into an observed, already focused editable control.', {
    ...observation, text: z.string().min(1).max(4000).regex(/^[^\x00-\x1f\x7f]+$/)
}, true);
add('press_hotkey', 'Press a chord in the foreground window, listing modifier keys first.', {
    ...windowId, keys: z.array(z.string().min(1).max(32)).min(1).max(8)
}, true);
add('move_mouse', 'Move the pointer to a pixel in the current screenshot.', point, true);
add('click_mouse', 'Click a pixel in the current screenshot.', {
    ...point, button: z.enum(['left','right','middle']).optional(), double: z.boolean().optional()
}, true);
add('scroll', 'Scroll over a screenshot location.', {
    ...point, direction: z.enum(['up','down','left','right']), amount: z.int().min(1).max(100).optional()
}, true);
add('drag_drop', 'Drag between two points in the same window screenshot.', {
    ...windowId, screenshot_id: z.uuid(), from_x: pixel, from_y: pixel, to_x: pixel, to_y: pixel
}, true);

function computerTools() {
    return Array.from(tools, ([name, { description, schema }]) => ({
        type: 'function',
        function: { name, description, parameters: z.toJSONSchema(schema, { target: 'draft-7' }) }
    }));
}

function parse(action, args) {
    const tool = tools.get(action);
    const parsed = tool?.schema.safeParse(args);
    if (!parsed?.success) return null;
    const data = parsed.data;
    if ((data.x === undefined) !== (data.y === undefined)) return null;
    if (data.element_action && ['set_value','set_range'].includes(data.element_action) !== (data.value !== undefined)) return null;
    if (data.element_action === 'set_range' && (!data.value.trim() || !Number.isFinite(Number(data.value)))) return null;
    return { action, args: data, input: tool.input };
}

module.exports = { computerTools, parse };
