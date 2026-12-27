'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { buildPointerTargetScript } = require('./windows-input-target');

async function chord(keys, guard, { keyboard, Key }) {
    const aliases = {
        ctrl: 'LeftControl', control: 'LeftControl', control_l: 'LeftControl',
        alt: 'LeftAlt', alt_l: 'LeftAlt', shift: 'LeftShift', shift_l: 'LeftShift',
        cmd: 'LeftCmd', command: 'LeftCmd', super: 'LeftSuper', win: 'LeftWin',
        return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape',
        space: 'Space', pageup: 'PageUp', pagedown: 'PageDown',
        '+': 'Add', '-': 'Minus', '.': 'Period', ',': 'Comma', '/': 'Slash',
    };
    const names = new Map(Object.keys(Key).filter(k => Number.isNaN(Number(k))).map(k => [k.toLowerCase(), k]));
    const nutKeys = keys.map(key => {
        const lower = key.toLowerCase();
        const name = aliases[lower] || (/^[0-9]$/.test(key) ? `Num${key}` :
            /^kp_[0-9]$/.test(lower) ? `NumPad${lower.slice(-1)}` : names.get(lower));
        if (!name || typeof Key[name] !== 'number') throw new Error(`Unknown key: ${key}`);
        return Key[name];
    });
    guard();
    try { await keyboard.pressKey(...nutKeys); }
    finally { await keyboard.releaseKey(...nutKeys); }
}

async function gesture(action, state, args, image, guard, run, signal, { mouse, Point, Button }) {
    const { bounds, width, height } = image;
    const point = (x, y) => new Point(
        Math.floor(bounds.x + x * bounds.width / width),
        Math.floor(bounds.y + y * bounds.height / height)
    );
    const drag = action === 'computer_drag_drop';
    const start = drag ? point(args.from_x, args.from_y) : point(args.x, args.y);
    const end = drag ? point(args.to_x, args.to_y) : start;
    const check = async points => {
        guard();
        await run(buildPointerTargetScript(state.id, points));
        guard();
    };
    await check(drag ? [start, end] : [start]);
    await mouse.setPosition(start);
    if (action === 'computer_move_mouse') {
        const observed = await mouse.getPosition();
        return { verification: observed.x === start.x && observed.y === start.y ? 'passed' : 'unconfirmed' };
    }
    const button = { left: Button.LEFT, right: Button.RIGHT, middle: Button.MIDDLE }[args.button ?? 'left'];
    for (let i = 0; i < (args.double ? 2 : 1); i++) {
        if (i) await delay(75, undefined, { signal });
        await check([start]);
        const actual = await mouse.getPosition();
        if (actual.x !== start.x || actual.y !== start.y) throw new Error('Pointer moved before dispatch.');
        guard();
        if (action === 'computer_scroll') {
            const methods = { down: 'scrollDown', up: 'scrollUp', left: 'scrollLeft', right: 'scrollRight' };
            await mouse[methods[args.direction]](args.amount ?? 3);
            return;
        }
        try {
            await mouse.pressButton(button);
            if (drag) {
                for (let step = 1; step <= 20; step++) {
                    const next = new Point(
                        Math.round(start.x + (end.x - start.x) * step / 20),
                        Math.round(start.y + (end.y - start.y) * step / 20)
                    );
                    await check([next]);
                    await mouse.setPosition(next);
                    await delay(8, undefined, { signal });
                }
            }
        } finally {
            await mouse.releaseButton(button);
        }
    }
}

module.exports = { chord, gesture };
