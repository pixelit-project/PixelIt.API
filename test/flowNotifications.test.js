const { test } = require('node:test');
const assert = require('node:assert/strict');

const calls = [];
let duplicate = false;
let counterFails = false;
const connection = {
    beginTransaction: async () => calls.push('begin'),
    commit: async () => calls.push('commit'),
    rollback: async () => calls.push('rollback'),
    release: () => calls.push('release'),
    async execute(sql) {
        if (sql.includes('pending_count')) {
            calls.push('notify');
            if (counterFails) throw new Error('counter failed');
        } else if (sql.includes('FOR UPDATE')) {
            calls.push('lock');
            return [[{ id: 1 }]];
        } else {
            calls.push('insert');
        }
        return [{ insertId: 1, affectedRows: duplicate ? 0 : 1 }];
    },
};
const mysql = require.resolve('mysql2/promise');
require.cache[mysql] = {
    id: mysql,
    filename: mysql,
    loaded: true,
    exports: { createPool: () => ({ ...connection, getConnection: async () => connection }) },
};
const repo = require('../libs/flowRepo');
const flow = { name: 'New Year', screen: {}, recipe: null, duration: 0 };

test('only native submissions awaiting approval enqueue moderation notifications', async () => {
    calls.length = 0;
    await repo.submit({ ...flow, status: 'published' });
    assert.deepEqual(calls, ['insert']);
    calls.length = 0;
    await repo.submit({ ...flow, status: 'pending' });
    assert.deepEqual(calls, ['begin', 'insert', 'notify', 'commit', 'release']);
});

test('flow reports notify only on first insert and roll back if enqueue fails', async () => {
    calls.length = 0;
    await repo.report(1, 'Broken display');
    assert.deepEqual(calls, ['begin', 'lock', 'insert', 'notify', 'commit', 'release']);
    duplicate = true;
    calls.length = 0;
    await repo.report(1, 'Same report');
    assert.deepEqual(calls, ['begin', 'lock', 'insert', 'commit', 'release']);
    duplicate = false;
    counterFails = true;
    calls.length = 0;
    await assert.rejects(repo.report(1, 'Broken display'), /counter failed/);
    assert.deepEqual(calls, ['begin', 'lock', 'insert', 'notify', 'rollback', 'release']);
});
