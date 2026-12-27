require('./fixtures/adminActivity.cjs');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const loggerPath = require.resolve('../libs/logger');
require.cache[loggerPath] = { loaded: true, exports: { info() {}, warn() {}, error() {} } };
process.env.ADMIN_PASSWORD = 'admin-statistics-password';
process.env.ADMIN_ORIGIN = 'https://admin.example.test';
process.env.TELEMETRY_USER_CHECK = 'true';
process.env.API_ADMIN_READ_LIMIT_MAX = '6';
const app = express();
app.use(express.json());
let loads = 0;
require('../routes/moderation')(
    app,
    {},
    {
        async getOrSet(key, load, lifetime) {
            assert.ok(['AdminStatistics', 'AdminIconDownloads_7', 'AdminIconRatings_7', 'AdminFlowDownloads_7', 'AdminFlowRatings_30'].includes(key));
            assert.equal(lifetime, 60);
            return load();
        },
    },
    {
        async getFlowDownloads(days) {
            return { days, top: [{ flowId: 7 }] };
        },
        async getAdminFlowRatings(days) {
            return { days, total: 4 };
        },
        async getIconDownloads(days) {
            assert.equal(days, 7);
            return { days, through: '2026-11-22', daily: [], top: [] };
        },
        async getAdminIconRatings(days) {
            assert.equal(days, 7);
            return { total: 0, average: null, stars: [], mostRated: [], bestRated: [], worstRated: [] };
        },
        async getAdminStatistics() {
            loads++;
            return { total: 3, active30d: 2, versions: [], hardware: [], matrices: [] };
        },
    }
);
const server = app.listen(0, '127.0.0.1');
after(() => new Promise((resolve) => server.close(resolve)));

async function request(path, body, cookie) {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
            'Content-Type': 'application/json',
            Origin: 'https://admin.example.test',
            ...(cookie ? { Cookie: cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

test('admin statistics require a session, use bounded caching and the shared admin read limit', async () => {
    assert.equal((await request('/api/admin/statistics')).status, 401);
    assert.equal((await request('/api/admin/statistics/icons')).status, 401);
    assert.equal((await request('/api/admin/statistics/icon-ratings')).status, 401);
    assert.equal((await request('/api/admin/statistics/flows')).status, 401);
    assert.equal((await request('/api/admin/statistics/flow-ratings')).status, 401);
    assert.equal(loads, 0);
    const login = await request('/api/admin/login', { password: process.env.ADMIN_PASSWORD });
    assert.equal(login.status, 204);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const statistics = await request('/api/admin/statistics', undefined, cookie);
    assert.equal(statistics.status, 200);
    assert.equal((await statistics.json()).active30d, 2);
    const downloads = await request('/api/admin/statistics/icons?days=7', undefined, cookie);
    assert.equal(downloads.status, 200);
    assert.equal((await downloads.json()).days, 7);
    const ratings = await request('/api/admin/statistics/icon-ratings?days=7', undefined, cookie);
    assert.equal(ratings.status, 200);
    assert.deepEqual(await ratings.json(), {
        total: 0, average: null, stars: [], mostRated: [], bestRated: [], worstRated: [],
    });
    const flowDownloads = await request('/api/admin/statistics/flows?days=7', undefined, cookie);
    assert.deepEqual(await flowDownloads.json(), { days: 7, top: [{ flowId: 7 }] });
    const flowRatings = await request('/api/admin/statistics/flow-ratings', undefined, cookie);
    assert.deepEqual(await flowRatings.json(), { days: 30, total: 4 });
    assert.equal((await request('/api/admin/statistics/flows?days=365', undefined, cookie)).status, 400);
    assert.equal((await request('/api/admin/statistics/icon-ratings', undefined, cookie)).status, 429);
    assert.equal(loads, 1);
});
