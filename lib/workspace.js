'use strict';

const { snapshot, restore } = require('./sessions');

// Save the tab list separately from the browser profile. Never retry an interrupted action.
function createWorkspace(name, { vault, options = {}, ttlMs, create = opts => require('..').createBrowser(opts) }) {
    if (!/^[a-zA-Z0-9_-]{1,60}$/.test(name) || !vault) throw Error('Supply a workspace name and vault.');
    const id = 'workspace_' + name;
    let session;
    let queue = Promise.resolve();
    function serialize(job) {
        const pending = queue.then(job, job);
        queue = pending.then(() => {}, () => {});
        return pending;
    }

    async function save() {
        if (!session) throw Error('Open the workspace first.');
        const tabs = await snapshot(session);
        await vault.save(id, { tabs, saved: Date.now() }, { ttlMs });
        return tabs.length;
    }

    async function open() {
        if (session && (await session.runtime()).connected) return session;
        await session?.close();
        session = undefined;
        const saved = await vault.load(id);
        const candidate = create(options);
        try {
            const result = await candidate.start();
            if (result.status !== 'connected') throw Error(result.error);
            if (saved?.tabs?.length) await restore(candidate, saved.tabs);
            session = candidate;
            return session;
        } catch (error) {
            await candidate.close();
            throw error;
        }
    }

    return {
        open: () => serialize(open),
        checkpoint: () => serialize(save),
        close: ({ persist = true } = {}) => serialize(async () => {
            if (!session) return;
            try {
                if (persist && (await session.runtime()).connected) await save();
            } finally {
                const closing = session;
                session = undefined;
                await closing.close();
            }
        })
    };
}

module.exports = { createWorkspace };
