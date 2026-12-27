const { test } = require('node:test');
const assert = require('node:assert/strict');

const calls = [];
let fail = false;
const mysql = require.resolve('mysql2/promise');
require.cache[mysql] = {
    id: mysql,
    filename: mysql,
    loaded: true,
    exports: {
        createPool: () => ({
            async execute(sql, values) {
                calls.push({ sql, values });
                if (fail) throw new Error('sensitive database details');
                return [[{ id: 2 }]];
            },
        }),
    },
};
const activity = require('../libs/adminActivity');

test('activity writes only structured fields and rejects unknown actions', async () => {
    await activity.recordActivity({
        action: 'login', actor: 'github:42', outcome: 'denied', password: 'secret',
    });
    assert.deepEqual(calls[0].values.slice(0, 8), ['login', 'github:42', null, null, null, 'denied', null, null]);
    await assert.rejects(activity.insertActivity({}, { action: 'arbitrary', outcome: 'success' }), /Invalid audit event/);
    fail = true;
    await activity.recordActivity({ action: 'login', outcome: 'failed' });
    const failed = calls.at(-1);
    fail = false;
    await activity.listActivity(100);
    assert.deepEqual(calls.at(-2).values, failed.values);
});

test('admin and flow history use bounded parameterized cursors', async () => {
    assert.deepEqual(await activity.listActivity(123), [{ id: 2 }]);
    assert.deepEqual(await activity.listFlowAudit(45), [{ id: 2 }]);
    const [admin, flow] = calls.slice(-2);
    assert.match(admin.sql, /pixel_it_admin_activity/);
    assert.match(flow.sql, /pixel_it_flow_audit/);
    for (const call of [admin, flow]) {
        assert.match(call.sql, /id < \?/);
        assert.match(call.sql, /LIMIT 50/);
        assert.doesNotMatch(call.sql, /token|chat_id|reason|password/i);
    }
    assert.deepEqual(admin.values, [123]);
    assert.deepEqual(flow.values, [45]);
});
