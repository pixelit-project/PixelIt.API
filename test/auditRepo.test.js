const { test } = require('node:test');
const assert = require('node:assert/strict');
const calls = [];
let rows = [{ id: 1 }];
const mysql = require.resolve('mysql2/promise');
require.cache[mysql] = {
    id: mysql, filename: mysql, loaded: true,
    exports: { createPool: () => ({
        async execute(sql, values) {
            calls.push({ sql, values });
            return [rows];
        },
    }) },
};
const repo = require('../libs/moderationRepo');
test('audit pages are parameterized and bounded without disclosing report text or credentials', async () => {
    assert.deepEqual(await repo.listModerationAudit(100), [{ id: 1 }]);
    assert.match(calls[0].sql, /pixel_it_moderation_audit/);
    assert.match(calls[0].sql, /actor_login/);
    assert.match(calls[0].sql, /WHERE a.id < \?/);
    assert.match(calls[0].sql, /ORDER BY a.id DESC\s+LIMIT 50/);
    assert.doesNotMatch(calls[0].sql, /reason|token|chat_id/i);
    assert.deepEqual(calls[0].values, [100]);
    assert.deepEqual(await repo.listAdminAudit(50), [{ id: 1 }]);
    assert.match(calls[1].sql, /pixel_it_admin_activity/);
    assert.match(calls[1].sql, /WHERE id < \?/);
    assert.match(calls[1].sql, /ORDER BY id DESC\s+LIMIT 50/);
    assert.deepEqual(calls[1].values, [50]);
});

test('combined history limits each source and resumes across timestamp ties', async () => {
    rows = Array.from({ length: 51 }, (_, index) => ({ id: String(60 - index), seconds: 42, type: 'icon' }));
    const first = await repo.listModerationHistory('all', null);
    assert.equal(first.entries.length, 50);
    assert.equal(first.next, '42.icon.11');
    assert.match(calls.at(-1).sql, /UNION ALL/);
    assert.doesNotMatch(calls.at(-1).sql, /reason|recipe|token/);
    rows = [];
    const second = await repo.listModerationHistory('all', { seconds: 42, type: 'icon', id: '11' });
    assert.equal(second.next, null);
    assert.deepEqual(calls.at(-1).values, [42, 42, '11', 42]);
    assert.match(calls.at(-1).sql, /created_at <= FROM_UNIXTIME/);
    await repo.listModerationHistory('flows', null);
    assert.doesNotMatch(calls.at(-1).sql, /pixel_it_moderation_audit/);
    await repo.listModerationHistory('icons', null);
    assert.doesNotMatch(calls.at(-1).sql, /pixel_it_flow_audit/);
});
