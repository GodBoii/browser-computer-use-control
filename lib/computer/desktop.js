'use strict';

// Host operations stay separate from the model tool catalog.
function createDesktop({ screen, clipboard, dialog, applications = {}, authorize, globalShortcut }) {
    if (typeof authorize !== 'function') throw Error('Host approval required.');
    async function check(operation, details = {}) {
        if (await authorize({ operation, ...details }) !== true) throw Error('Desktop operation denied.');
    }
    return {
        async displays() {
            await check('displays');
            return screen.getAllDisplays().map(({ id, scaleFactor, workArea }) => ({ id, scaleFactor, workArea }));
        },
        async arrange(computer, window_id, displayId, position = 'full') {
            const display = (await this.displays()).find(item => item.id === displayId);
            if (!display || !['full', 'left', 'right'].includes(position)) throw Error('Invalid display or position.');
            const bounds = { ...display.workArea };
            if (position !== 'full') {
                bounds.width = Math.floor(bounds.width / 2);
                if (position === 'right') bounds.x += bounds.width;
            }
            return computer.call('computer_resize_window', { window_id, ...bounds });
        },
        async launch(name) {
            if (!Object.hasOwn(applications, name) || typeof applications[name] !== 'function') throw Error('Unknown application.');
            await check('launch', { name });
            return applications[name]();
        },
        async readText() {
            await check('readClipboard');
            return clipboard.readText();
        },
        async writeText(text) {
            if (typeof text !== 'string' || text.length > 100000) throw Error('Invalid clipboard content.');
            await check('writeClipboard', { text });
            clipboard.writeText(text);
        },
        async pickFile() {
            await check('pickFile');
            const selected = await dialog.showOpenDialog({ properties: ['openFile'] });
            return selected.canceled ? null : selected.filePaths[0];
        },
        async saveFile() {
            await check('saveFile');
            const selected = await dialog.showSaveDialog({});
            return selected.canceled ? null : selected.filePath;
        },
        emergencyStop(sessions, shortcut = 'CommandOrControl+Shift+Escape') {
            if (!globalShortcut.register(shortcut, () => {
                for (const session of sessions) {
                    try { session.pause(); } catch { console.warn('Could not pause session.'); }
                }
            })) throw Error('Shortcut unavailable.');
            return () => globalShortcut.unregister(shortcut);
        }
    };
}

module.exports = { createDesktop };
