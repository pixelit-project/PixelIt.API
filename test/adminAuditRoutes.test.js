const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.ADMIN_PASSWORD = 'test-audit-password';
process.env.ADMIN_ORIGIN = 'https://admin.example.test';
const events = [];
let unavailable = false;
const activityPath = require.resolve('../libs/adminActivity');
require.cache[activityPath] = {
    id: activityPath,
    filename: activityPath,
    loaded: true,
    exports: {
        async requireActivity(event) {
            if (unavailable) {
                throw new Error('Audit unavailable');
            }
            events.push(event);
        },
        recordActivity: async (event) => events.push(event),
        listFlowAudit: async (before) => [{ id: 2, flow_id: 7, decision: 'publish', before }],
    },
};
const app = express();
app.use(express.json());
require('../routes/moderation')(app, {
    decide: async () => false,
    listAdminAudit: async () => events,
}, {});
const server = app.listen(0, '127.0.0.1');
after(() => new Promise((resolve) => server.close(resolve)));

async function request(path, body, cookie) {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    return fetch('http://127.0.0.1:' + server.address().port + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
            Origin: process.env.ADMIN_ORIGIN,
            'Content-Type': 'application/json',
            ...(cookie ? { Cookie: cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

test('admin activity records authentication and rejected actions without request contents', async () => {
    assert.equal((await request('/api/admin/login', { password: 'wrong-secret' })).status, 401);
    const login = await request('/api/admin/login', { password: process.env.ADMIN_PASSWORD });
    assert.equal(login.status, 204);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('/api/admin/reports/7/approve', { reason: 'private' }, cookie)).status, 409);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(events.some((event) => event.action === 'login' && event.outcome === 'denied'));
    assert.ok(events.some((event) => event.action === 'login' && event.actor === 'admin'));
    assert.ok(events.some((event) => event.operation === 'reports_approve' && event.targetId === '7'));
    assert.doesNotMatch(JSON.stringify(events), /wrong-secret|test-audit-password|private/);
    const flow = await request('/api/admin/audit/flow?before=10', undefined, cookie);
    assert.deepEqual(await flow.json(), [{ id: 2, flow_id: 7, decision: 'publish', before: 10 }]);
    assert.equal((await request('/api/admin/audit/flow?before=bad', undefined, cookie)).status, 400);
    assert.equal((await request('/api/admin/logout', {}, cookie)).status, 204);
    assert.ok(events.some((event) => event.action === 'logout'));
});

test('sign-in fails without a session cookie if the audit cannot commit', async () => {
    unavailable = true;
    const result = await request('/api/admin/login', { password: process.env.ADMIN_PASSWORD });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get('set-cookie'), null);
});
