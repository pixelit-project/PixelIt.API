const { test } = require('node:test');
const assert = require('node:assert/strict');
const createRepo = require('../libs/telegramRepo');

test('Telegram link redemption locks the link and audits the connected account without storing secrets', async () => {
    const calls = [];
    let found = true;
    const repo = createRepo({ getConnection: async () => ({
        beginTransaction: async () => calls.push('begin'),
        commit: async () => calls.push('commit'),
        rollback: async () => calls.push('rollback'),
        release: () => calls.push('release'),
        async execute(sql, values) {
            calls.push([sql, values]);
            if (sql.includes('SELECT github_id')) {
                assert.match(sql, /FOR UPDATE/);
                return [found ? [{ github_id: '2' }] : []];
            }
            if (sql.includes('UPDATE pixel_it_telegram')) {
                assert.match(sql, /link_expires_at > UTC_TIMESTAMP\(\)/);
                assert.match(sql, /link_hash = NULL/);
                assert.match(sql, /pixel_it_moderators/);
                assert.deepEqual(values, ['456', 'hashed-code', '1']);
                return [{ affectedRows: 1 }];
            }
            assert.match(sql, /INSERT INTO pixel_it_admin_activity/);
            assert.equal(values[0], 'telegram_connected');
            assert.equal(values[1], 'github:2');
            assert.ok(!values.includes('hashed-code') && !values.includes('456'));
            return [{}];
        },
    }) });
    assert.equal(await repo.connect('hashed-code', '456', '1'), true);
    assert.deepEqual(calls.slice(-2), ['commit', 'release']);
    found = false;
    calls.length = 0;
    assert.equal(await repo.connect('hashed-code', '456', '1'), false);
    assert.deepEqual(calls.slice(-2), ['rollback', 'release']);
});

test('Telegram claims lock and reset counts transactionally, checking cooldown and current membership', async () => {
    const calls = [];
    let rows = [{ pending_count: 5 }];
    const repo = createRepo({ getConnection: async () => ({
        beginTransaction: async () => calls.push('begin'),
        commit: async () => calls.push('commit'),
        rollback: async () => calls.push('rollback'),
        release: () => calls.push('release'),
        async execute(sql, values) {
            if (sql.includes('SELECT pending_count')) {
                assert.match(sql, /FOR UPDATE/);
                assert.match(sql, /INTERVAL 1 MINUTE/);
                assert.match(sql, /pixel_it_moderators/);
                assert.deepEqual(values, ['2', '456', '1']);
                return [rows];
            }
            assert.match(sql, /pending_count = 0/);
            calls.push('reset');
            return [{}];
        },
    }) });
    assert.equal(await repo.claim('2', '456', '1'), 5);
    assert.deepEqual(calls, ['begin', 'reset', 'commit', 'release']);
    calls.length = 0;
    rows = [];
    assert.equal(await repo.claim('2', '456', '1'), 0);
    assert.deepEqual(calls, ['begin', 'rollback', 'release']);
});
