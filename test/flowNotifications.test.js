const { test } = require('node:test');
const assert = require('node:assert/strict');

const calls = [];
let duplicate = false;
let counterFails = false;
let reviewRow;
let lastInsert;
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
            return [[reviewRow ?? { id: 1 }]];
        } else {
            calls.push('insert');
            lastInsert = sql;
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

test('all valid flow submissions publish without enqueuing moderation notifications', async () => {
    for (const recipe of [null, { platform: 'home-assistant' }, { usesPayload: true }]) {
        calls.length = 0;
        await repo.submit({ ...flow, recipe });
        assert.deepEqual(calls, ['insert']);
        assert.match(lastInsert, /VALUES \(\?, \?, \?, \?, \?, \?, \?, 'published'\)/);
    }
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

test('previously accepted Home Assistant fragments cannot be published or restored', async () => {
    const recipe = { platform: 'home-assistant', kind: 'choose' };
    for (const [status, decision] of [['pending', 'publish'], ['blocked', 'restore']]) {
        calls.length = 0;
        reviewRow = { status, recipe };
        assert.equal(await repo.review(1, decision, 'moderator'), false);
        assert.deepEqual(calls, ['begin', 'lock', 'rollback', 'release']);
    }
});

test('a valid standalone native action can be published', async () => {
    calls.length = 0;
    reviewRow = { status: 'pending', recipe: { platform: 'home-assistant', kind: 'action' } };
    assert.equal(await repo.review(1, 'publish', 'moderator'), true);
    assert(calls.includes('commit'));
});
