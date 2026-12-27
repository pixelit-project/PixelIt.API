const { test } = require('node:test');
const assert = require('node:assert/strict');

const calls = [];
const mysql = require.resolve('mysql2/promise');
require.cache[mysql] = {
    id: mysql,
    filename: mysql,
    loaded: true,
    exports: {
        createPool: () => ({
            async query(sql) {
                calls.push(sql);
                return [[{ total: '12', pending: '2', published: '7', blocked: '1', rejected: '2', reported: '3' }]];
            },
            async execute(sql) {
                calls.push(sql);
                return [[]];
            },
        }),
    },
};
const { registerFlowAdminRoutes } = require('../routes/flows');

test('flow moderation returns global counts only when requested', async () => {
    let handler;
    registerFlowAdminRoutes({
        get(path, limiter, route) {
            assert.equal(path, '/api/admin/flows');
            handler = route;
        },
        post() {},
    });
    function request(query) {
        return new Promise((resolve, reject) => {
            const response = {
                set() { return this; },
                json: resolve,
            };
            handler({ query }, response, reject);
        });
    }
    const basic = await request({});
    assert.deepEqual(basic, { flows: [], more: false });
    assert.equal(calls.length, 1);
    const result = await request({ includeCounts: '1', hidden: '1' });
    assert.deepEqual(result.counts, { total: 12, pending: 2, published: 7, blocked: 1, rejected: 2, reported: 3 });
    assert.match(calls.at(-1), /pixel_it_flow_reports/);
    assert.match(calls.at(-1), /WHERE f.status = 'published'/);
    assert.doesNotMatch(calls.at(-1), /LIMIT|reason|recipe/);
});
