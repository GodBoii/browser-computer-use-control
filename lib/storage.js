'use strict';

const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

// Independent vault handles may share a record. Keep reads and replacements
// ordered so an open reader cannot block a Windows rename.
const pending = new Map();
function withRecord(file, operation) {
    const id = process.platform === 'win32' ? file.toLowerCase() : file;
    const previous = pending.get(id) ?? Promise.resolve();
    const current = previous.then(operation, operation).finally(() => {
        if (pending.get(id) === current) pending.delete(id);
    });
    pending.set(id, current);
    return current;
}

function createVault(directory, key) {
    if (!path.isAbsolute(directory) || !Buffer.isBuffer(key) || key.length !== 32) {
        throw Error('Supply an absolute directory and a 32-byte secret key.');
    }
    const secret = Buffer.from(key);
    function filename(name) {
        if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(name)) throw Error('Invalid record name.');
        return path.join(directory, name + '.buc');
    }
    return {
        async save(name, value, { ttlMs } = {}) {
            const file = filename(name);
            if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs < 1)) throw Error('Invalid expiry.');
            const data = JSON.stringify({ value, expires: ttlMs ? Date.now() + ttlMs : null });
            if (Buffer.byteLength(data) > 8388608) throw Error('Record exceeds 8 MiB.');
            const nonce = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', secret, nonce);
            cipher.setAAD(Buffer.from(name));
            const ciphertext = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
            return withRecord(file, async () => {
                await fs.mkdir(directory, { recursive: true, mode: 0o700 });
                const tmp = file + '.' + randomUUID();
                try {
                    await fs.writeFile(tmp, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]), { flag: 'wx', mode: 0o600 });
                    await fs.rename(tmp, file);
                } finally { await fs.rm(tmp, { force: true }); }
            });
        },
        async load(name) {
            const file = filename(name);
            const data = await withRecord(file, () => fs.readFile(file)).catch(error => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            if (!data) return null;
            const decipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0,12));
            decipher.setAAD(Buffer.from(name));
            decipher.setAuthTag(data.subarray(12,28));
            const record = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'));
            return record.expires && Date.now() >= record.expires ? null : record.value;
        },
        async remove(name) {
            const file = filename(name);
            return withRecord(file, () => fs.rm(file, { force: true }));
        }
    };
}

async function exportExcel(rows) {
    const { default: write } = await import('write-excel-file/node');
    const columns = [...new Set(rows.flatMap(Object.keys))];
    if (!columns.length) throw Error('Supply rows with named fields.');
    const header = columns.map(value => ({ value, fontWeight: 'bold' }));
    const values = rows.map(row => columns.map(key => {
        if (!Object.hasOwn(row, key) || row[key] == null) return null;
        const cell = row[key];
        if (typeof cell === 'number' && Number.isFinite(cell)) return { type: Number, value: cell };
        if (typeof cell === 'boolean') return { type: Boolean, value: cell };
        return { type: String, value: String(cell) };
    }));
    return write([header, ...values], { stickyRowsCount: 1 }).toBuffer();
}

module.exports = { createVault, exportExcel };
