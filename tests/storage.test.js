'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { createVault, exportExcel, createWorkspace } = require('..');

test('workspace recovers saved URLs after disconnection without repeating page input', async t => {
    const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'buc-tabs-'));
    t.after(() => fs.rm(dir, { force: true, recursive: true }));
    const calls = [];
    const create = () => {
        let connected = true;
        const tabs = [{ url: 'about:blank', active: true }];
        return {
            start: async () => ({ status: 'connected' }), close: async () => { connected = false; },
            runtime: async () => ({ connected, tabs }),
            call: async (action, args) => {
                calls.push(action);
                if (action === 'navigate') tabs[0].url = args.url;
                return { status: 'success' };
            }
        };
    };
    const workspace = createWorkspace('demo', { create, vault: createVault(dir, randomBytes(32)) });
    const first = await workspace.open();
    await first.call('navigate', { url: 'https://example.com/' });
    await workspace.checkpoint();
    await first.close();
    const second = await workspace.open();
    assert.notEqual(first, second);
    assert.equal((await second.runtime()).tabs[0].url, 'https://example.com/');
    assert.deepEqual(calls, ['navigate', 'navigate', 'switch_to_tab']);
    await workspace.close();
});

test('named workflow storage, expiry and removal', async t => {
    const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'buc-vault-'));
    t.after(() => fs.rm(dir, { force: true, recursive: true }));
    const key = randomBytes(32);
    const vault = createVault(dir, key);
    await assert.rejects(vault.save('../escape', {}));
    await vault.save('draft', { title: 'private value' });
    assert.deepEqual(await createVault(dir, key).load('draft'), { title: 'private value' });
    await vault.save('draft', { title: 'next' }, { ttlMs: 1 });
    await require('node:timers/promises').setTimeout(10);
    assert.equal(await vault.load('draft'), null);
    await vault.remove('draft');
    assert.deepEqual(await fs.readdir(dir), []);
});

test('spreadsheet export produces an Excel workbook', async () => {
    const file = await exportExcel([{ amount: 1, active: true, description: '=2+3' }, { amount: 2 }]);
    assert.equal(file.subarray(0,2).toString(), 'PK');
    assert.ok(file.includes(Buffer.from('xl/worksheets/sheet1.xml')));
});
