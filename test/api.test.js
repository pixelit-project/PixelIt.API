const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

function stub(moduleName, exports) {
    require.cache[require.resolve(moduleName)] = { id: require.resolve(moduleName), filename: require.resolve(moduleName), loaded: true, exports };
}
const noop = () => {};
const loggedErrors = [];
const loggedInfo = [];
const loggedWarnings = [];
stub('../libs/logger', { info: (message, properties) => loggedInfo.push({ message, properties }), warn: (message, properties) => loggedWarnings.push({ message, properties }), error: (message, properties) => loggedErrors.push({ message, properties }) });
let save = async () => {};
let saves = 0;
let invalidations = 0;
let lookups = 0;
let readFailure;
let foundBitmap = null;
const countedIcons = [];
const votes = new Map();
let releases = [];
let statistics = { buildStats: [], versionStats: [], matrixStats: [], countryStats: [], sensorStats: [] };
const read = value => {
    if (readFailure) throw readFailure;
    return value;
};
stub('../libs/cache', { getOrSet: async (key, load) => load(), invalidateBitmaps: () => { invalidations++; } });
stub('../libs/gitRepo', {
    getGitReleases: async () => read(releases),
    getOfficialBuilds: async () => read(['official']),
});
stub('../libs/pixelItRepo', {
    getBMPByID: async () => read(foundBitmap),
    getBMPByID_v2: async () => read(foundBitmap),
    getBMPNewst: async () => read(foundBitmap),
    recordIconDownload: async (id) => countedIcons.push(id),
    getBMPAll: async () => read([]),
    getIconRatings: async uuid => read(votes.size ? [testRating(uuid)] : []),
    rateIcon: async (iconId, uuid, stars) => {
        read(null);
        if (iconId !== 1) return null;
        votes.set(uuid.toLowerCase(), stars);
        return testRating(uuid);
    },
    getUserMapData: async () => read([]),
    getStatistics: async () => read(structuredClone(statistics)),
    saveBMP: async body => { saves++; await save(body); },
    saveTelemetry: async body => { saves++; await save(body); },
});
const flowQueries = [];
const countedFlows = [];
const flowSubmissions = [];
stub('../libs/flowRepo', {
    submit: async flow => {
        flowSubmissions.push(flow);
        return flowSubmissions.length;
    },
    recordFlowDownload: async id => countedFlows.push(id),
    completeExport: async id => flowSubmissions[id - 1]?.recipe ?? null,
    list: async query => {
        flowQueries.push(query);
        return { flows: [], more: false };
    },
});
stub('fast-geoip', { lookup: async () => { lookups++; return null; } });
process.env.API_GLOBAL_LIMIT_MAX = '100';
delete process.env.API_RATING_LIMIT_MAX;
process.env.API_SAVEBITMAP_LIMIT_MAX = '1000';
process.env.API_TELEMETRY_LIMIT_MAX = '1000';
delete process.env.TRUSTED_PROXIES;
process.env.TELEMETRY_USER_CHECK = 'false';
const app = require('../main');
const server = app.listen(0, '127.0.0.1');
const ready = new Promise(resolve => server.once('listening', resolve));
after(() => new Promise(resolve => server.close(resolve)));

async function request(path, body, headers = {}) {
    await ready;
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path, method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('error', reject);
        req.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
}
function testRating(uuid) {
    return {
        iconId: 1,
        average: [...votes.values()].reduce((sum, stars) => sum + stars, 0) / votes.size,
        count: votes.size,
        myRating: votes.get(uuid?.toLowerCase()) ?? null,
    };
}

const bitmap = { name: 'Test', userName: 'User', sizeX: 1, sizeY: 1, animated: false, rgb565array: '[65535]' };
const telemetry = { uuid: 'a'.repeat(40), version: '3.3.3', type: 'esp32', matrix: { type: 1, name: 'Column major', width: 32, height: 8 }, sensors: [] };

test('HTTP logs track public requests, rejected requests and failures without request secrets', async () => {
    const marker = 'PRIVATE-QUERY-MARKER';
    const success = await request(`/api/LastVersion?uuid=${marker}`);
    const access = loggedInfo.findLast(event => event.properties?.outcome === 'completed');
    assert.equal(access.properties.route, '/api/LastVersion');
    assert.equal(access.properties.method, 'GET');
    assert.equal(access.properties.status, success.status);
    assert.equal(access.properties.contentLengthBytes, Buffer.byteLength(success.text));
    assert.match(access.properties.requestId, /^[0-9a-f-]{36}$/);
    assert.ok(access.properties.durationMs >= 0);
    assert.doesNotMatch(JSON.stringify(loggedInfo), new RegExp(marker));

    assert.equal((await request(`/api/unknown-${marker}`)).status, 404);
    const rejected = loggedWarnings.at(-1).properties;
    assert.equal(rejected.route, '(unmatched)');
    assert.equal(rejected.status, 404);
    assert.doesNotMatch(JSON.stringify(rejected), new RegExp(marker));

    readFailure = Object.assign(new Error(marker), { status: 504, code: 'ETIMEDOUT' });
    try {
        assert.equal((await request('/api/LastVersion')).status, 504);
        const failure = loggedErrors.at(-1).properties;
        assert.equal(failure.errorCode, 'ETIMEDOUT');
        assert.equal(failure.requestId, loggedWarnings.at(-1).properties.requestId);
        assert.doesNotMatch(JSON.stringify(failure), new RegExp(marker));
    } finally {
        readFailure = undefined;
    }
});

test('write endpoints validate input, wait for persistence, and report failures', async () => {
    for (const [path, body] of [['/api/SaveBitmap', bitmap], ['/api/Telemetry', telemetry]]) {
        const previousSaves = saves;
        const previousInvalidations = invalidations;
        const previousLookups = lookups;
        assert.equal((await request(path, {})).status, 400);
        assert.equal(saves, previousSaves);
        assert.equal(invalidations, previousInvalidations);
        assert.equal(lookups, previousLookups);

        let release;
        let started;
        const entered = new Promise(resolve => { started = resolve; });
        save = async () => { started(); await new Promise(resolve => { release = resolve; }); };
        let settled = false;
        const pending = request(path, body).then(result => { settled = true; return result; });
        await entered;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false, 'must not acknowledge an unfinished database write');
        assert.equal(invalidations, previousInvalidations, 'Do not invalidate before persistence');
        release();
        assert.deepEqual(await pending, { status: 200, text: 'OK' });
        const expectedInvalidations = previousInvalidations + (path === '/api/SaveBitmap' ? 1 : 0);
        assert.equal(invalidations, expectedInvalidations);

        save = async () => { throw new Error('private database details'); };
        assert.deepEqual(await request(path, body), { status: 500, text: 'Internal server error' });
        assert.equal(invalidations, expectedInvalidations, 'Failed writes preserve cached bitmaps');
    }
});

test('icon ratings validate, replace and log a device vote', async () => {
    const path = '/api/icon-ratings';
    const uuid = 'a'.repeat(40);
    const headers = { 'X-PixelIt-Rating-UUID': uuid };
    assert.deepEqual(await request(path), { status: 200, text: '[]' });
    assert.equal((await request(path, undefined, { 'X-PixelIt-Rating-UUID': 'ea257b3d-dccb-4583-bdf6-d470302c0ff5' })).status, 400);
    assert.equal((await request(path, { iconId: 1, stars: 5 })).status, 400);
    for (const body of [
        { iconId: 0, stars: 5 }, { iconId: '1', stars: 5 }, { iconId: 1, stars: 0 },
        { iconId: 1, stars: 6 }, { iconId: 1, stars: 2.5 }, { iconId: 1, stars: '5' },
    ]) {
        assert.equal((await request(path, body, headers)).status, 400);
    }
    assert.equal((await request(path, { iconId: 2, stars: 5 }, headers)).status, 404);
    const firstVote = await request(path, { iconId: 1, stars: 5 }, headers);
    assert.equal(firstVote.status, 200);
    assert.deepEqual(JSON.parse(firstVote.text), { iconId: 1, average: 5, count: 1, myRating: 5 });
    const update = await request(path, { iconId: 1, stars: 1 }, { 'X-PixelIt-Rating-UUID': uuid.toUpperCase() });
    assert.equal(update.status, 200);
    assert.deepEqual(JSON.parse(update.text), { iconId: 1, average: 1, count: 1, myRating: 1 });
    assert.deepEqual(await request(path, { iconId: 1, stars: 1 }, headers), update);
    const ratingLog = loggedInfo.findLast(event => event.message.startsWith('Icon rating saved'));
    assert.match(ratingLog.message, /Icon rating saved/);
    assert.deepEqual(ratingLog.properties, { iconId: 1, stars: 1, voteCount: 1, sourceIP: '127.0.0.1' });

    const other = await request(path, { iconId: 1, stars: 2 }, { 'X-PixelIt-Rating-UUID': 'b'.repeat(40) });
    assert.deepEqual(JSON.parse(other.text), { iconId: 1, average: 1.5, count: 2, myRating: 2 });
    assert.deepEqual(JSON.parse((await request(path, undefined, headers)).text), [{ iconId: 1, average: 1.5, count: 2, myRating: 1 }]);
    assert.deepEqual(JSON.parse((await request(path)).text), [{ iconId: 1, average: 1.5, count: 2, myRating: null }]);

    loggedErrors.length = 0;
    readFailure = new Error(uuid);
    try {
        assert.equal((await request(path, { iconId: 1, stars: 5 }, headers)).status, 500);
        assert.doesNotMatch(JSON.stringify(loggedErrors), new RegExp(uuid));
    } finally {
        readFailure = undefined;
    }
});

test('malformed JSON and oversized requests return controlled client errors', async () => {
    assert.equal((await request('/api/SaveBitmap', '{')).status, 400);
    assert.equal((await request('/api/SaveBitmap', JSON.stringify({ data: 'x'.repeat(110000) }))).status, 413);
});

test('proxy configuration ignores untrusted forwarding headers and resolves trusted chains', async () => {
    const { getIPFromRequest } = require('../libs/tools');
    const previous = app.get('trust proxy');
    app.post('/test/ip', (req, res) => res.send(getIPFromRequest(req)));
    try {
        assert.equal((await request('/test/ip', {}, { 'X-Forwarded-For': '198.51.100.1' })).text, '127.0.0.1');
        app.set('trust proxy', ['loopback']);
        assert.equal((await request('/test/ip', {}, { 'X-Forwarded-For': '198.51.100.1' })).text, '198.51.100.1');
        assert.equal((await request('/test/ip', {}, { 'X-Forwarded-For': '192.0.2.99, 198.51.100.1' })).text, '198.51.100.1');
    } finally {
        app.set('trust proxy', previous);
    }
});

test('rate limiter blocks spoofed exclusions and IPv6 address rotation', async () => {
    process.env.API_GLOBAL_LIMIT_MAX = '2';
    process.env.API_GLOBAL_LIMIT_EXCLUDE = '198.51.100.1';
    delete require.cache[require.resolve('../libs/rateLimit')];
    const { apiLimiter } = require('../libs/rateLimit');
    app.post('/test/limited', apiLimiter, (req, res) => res.sendStatus(200));
    const previous = app.get('trust proxy');
    try {
        app.set('trust proxy', false);
        for (const status of [200, 200, 429]) {
            assert.equal((await request('/test/limited', {}, { 'X-Forwarded-For': '198.51.100.1' })).status, status);
        }
        app.set('trust proxy', ['loopback']);
        for (const [ip, status] of [
            ['2001:db8:1234:ab00::1', 200],
            ['2001:db8:1234:abff::2', 200],
            ['2001:db8:1234:ab12::3', 429],
            ['2001:db8:1234:ac00::1', 200],
        ]) assert.equal((await request('/test/limited', {}, { 'X-Forwarded-For': ip })).status, status);
        // An exact excluded client remains exempt when resolved through a trusted proxy.
        for (let i = 0; i < 3; i++) {
            assert.equal((await request('/test/limited', {}, { 'X-Forwarded-For': '198.51.100.1' })).status, 200);
        }
    } finally {
        app.set('trust proxy', previous);
    }
});

test('release endpoints handle empty lists and prerelease-only lists', async () => {
    for (const data of [[], [{ version: 'beta', prerelease: true }]]) {
        releases = data;
        for (const path of ['/api/LastVersion', '/api/LastRelease']) {
            assert.deepEqual(await request(path), { status: 200, text: '{}' });
        }
        assert.deepEqual(JSON.parse((await request('/api/OfficialReleases')).text), { releases: [] });
        assert.deepEqual(JSON.parse((await request('/api/Releases')).text), []);
    }
});

test('LastVersion preserves full release data for other endpoints', async () => {
    const release = { version: '3.3.3', prerelease: false, downloads: 12, downloadURL: 'release-url', fwdownloads: [], releaseNoteArray: ['fix'], readmeLink: 'readme', date: '2026-10-28' };
    releases = [{ version: 'beta', prerelease: true }, structuredClone(release)];
    assert.deepEqual(JSON.parse((await request('/api/LastVersion')).text), { version: '3.3.3', prerelease: false });
    assert.deepEqual(JSON.parse((await request('/api/LastRelease')).text), release);
    assert.deepEqual(JSON.parse((await request('/api/OfficialReleases')).text), { releases: ['3.3.3'] });
    assert.deepEqual(releases[1], release);
});

test('release search includes prereleases only with explicit opt-in', async () => {
    releases = [{ version: '3.4.0-beta.1', prerelease: true }, { version: '3.3.3', prerelease: false }];
    for (const value of ['false', '1', 'invalid']) {
        assert.equal(JSON.parse((await request(`/api/LastVersion?includePrereleases=${value}`)).text).version, '3.3.3');
    }
    assert.equal(JSON.parse((await request('/api/LastVersion?includePrereleases=true')).text).version, '3.4.0-beta.1');
    assert.equal(JSON.parse((await request('/api/Releases?includePrereleases=true')).text).length, 2);
    releases = [{ version: '3.4.0', prerelease: false }, { version: '3.4.0-beta.1', prerelease: true }];
    assert.equal(JSON.parse((await request('/api/LastVersion?includePrereleases=true')).text).version, '3.4.0');
    releases = Array.from({ length: 6 }, (_, index) => ({ version: `3.4.0-beta.${6 - index}`, prerelease: true }));
    releases.push({ version: '3.3.3', prerelease: false });
    const listed = JSON.parse((await request('/api/Releases?includePrereleases=true')).text);
    assert.equal(listed.length, 5);
    assert.equal(listed.at(-1).version, '3.3.3');
    releases = [];
    assert.deepEqual(JSON.parse((await request('/api/LastVersion?includePrereleases=true')).text), {});
});

test('version statistics show published prereleases separately', async () => {
    const previousStatistics = statistics;
    const previousReleases = releases;
    releases = [
        { version: '3.2.0', prerelease: false },
        { version: '3.2.0-rc.10', prerelease: true },
        { version: '3.2.0-rc.2', prerelease: true },
        { version: '3.1.0', prerelease: false },
    ];
    statistics = {
        ...statistics,
        versionStats: [
            { version: '3.2.0-rc.2', count: 12 },
            { version: '3.2.0-rc.10', count: 10 },
            { version: '3.2.0', count: 1 },
            { version: '3.1.0', count: 8 },
            { version: 'dev', count: 3 },
        ],
    };
    try {
        const response = await request('/api/Statistics');
        assert.equal(response.status, 200);
        assert.deepEqual(JSON.parse(response.text).versionStats, [
            { version: '3.2.0', count: 1 },
            { version: '3.2.0-rc.10', count: 10 },
            { version: '3.2.0-rc.2', count: 12 },
            { version: '3.1.0', count: 8 },
            { version: 'Unrecognized version', count: 3 },
        ]);
    } finally {
        statistics = previousStatistics;
        releases = previousReleases;
    }
});

test('board statistics put Custom last with or without No_Data', async () => {
    const previousStatistics = statistics;
    try {
        for (const extra of [[], [{ build: 'No_Data', count: 4 }]]) {
            const official = { build: 'official', count: 35 };
            statistics = {
                ...previousStatistics,
                buildStats: [{ build: 'local', count: 1 }, official, { build: 'dev', count: 2 }, ...extra],
            };
            const response = await request('/api/Statistics');
            assert.equal(response.status, 200);
            assert.deepEqual(JSON.parse(response.text).buildStats, [
                official, ...extra, { build: 'Custom', count: 3 },
            ]);
        }
    } finally {
        statistics = previousStatistics;
    }
});

test('compact version statistics keep the latest release visible and preserve the full response', async () => {
    const previousStatistics = statistics;
    const previousReleases = releases;
    const published = Array.from({ length: 10 }, (_, index) => ({
        version: `3.2.${10 - index}`, count: index + 1,
    }));
    releases = published.map(({ version }) => ({ version }));
    statistics = {
        ...statistics,
        versionStats: [...published, { version: 'dev', count: 25 }],
    };
    try {
        const compact = await request('/api/Statistics');
        assert.equal(compact.status, 200);
        assert.deepEqual(JSON.parse(compact.text).versionStats, [
            published[0],
            ...published.slice(2),
            { version: 'Other versions', count: 2 },
            { version: 'Unrecognized version', count: 25 },
        ]);
        const full = await request('/api/Statistics?versionView=full');
        assert.deepEqual(JSON.parse(full.text).versionStats, [
            ...published,
            { version: 'Unrecognized version', count: 25 },
        ]);
        releases.unshift({ version: '3.3.0-rc.1', prerelease: true });
        const zeroDevices = await request('/api/Statistics?versionView=compact');
        assert.deepEqual(JSON.parse(zeroDevices.text).versionStats, [
            ...published.slice(2),
            { version: 'Other versions', count: 3 },
            { version: 'Unrecognized version', count: 25 },
        ]);

        releases = [releases.at(-1), ...releases.slice(1, -1)];
        const alreadyRanked = await request('/api/Statistics?versionView=compact');
        assert.deepEqual(JSON.parse(alreadyRanked.text).versionStats, [
            ...published.slice(2),
            { version: 'Other versions', count: 3 },
            { version: 'Unrecognized version', count: 25 },
        ]);
    } finally {
        statistics = previousStatistics;
        releases = previousReleases;
    }
});

test('an empty database produces valid statistics and empty bitmap responses', async () => {
    releases = [];
    const response = await request('/api/Statistics');
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text), {
        buildStats: [{ build: 'Custom', count: 0 }],
        versionStats: [],
        matrixStats: [], countryStats: [], sensorStats: [],
    });
    assert.deepEqual(await request('/api/GetBMPNewst'), { status: 200, text: '{}' });
    assert.deepEqual(await request('/api/GetBMPAll'), { status: 200, text: '[]' });
});

test('all async read routes forward failures to the central error handler', async () => {
    readFailure = new Error('private connection details');
    try {
        for (const path of [
            '/api/GetBMPByID/1', '/api/GetBMPByID_v2/1', '/api/GetBMPNewst', '/api/GetBMPAll',
            '/api/UserMap', '/api/UserMapData', '/api/Statistics', '/api/LastVersion',
            '/api/LastRelease', '/api/OfficialReleases', '/api/Releases',
        ]) assert.deepEqual(await request(path), { status: 500, text: 'Internal server error' }, path);
        readFailure = Object.assign(new Error('request failed'), { status: 502 });
        assert.deepEqual(await request('/api/LastRelease'), { status: 502, text: 'Upstream service unavailable' });
        readFailure.status = 504;
        assert.deepEqual(await request('/api/Statistics'), { status: 504, text: 'Upstream service timed out' });
    } finally {
        readFailure = undefined;
    }
});

test('malformed Telegram webhook JSON never places linking codes in error logs', async () => {
    loggedErrors.length = 0;
    const response = await request('/API/TELEGRAM/WEBHOOK/', '{"message":"PRIVATE-LINK-CODE"');
    assert.equal(response.status, 400);
    assert.ok(loggedErrors.length > 0);
    assert.doesNotMatch(JSON.stringify(loggedErrors), /PRIVATE-LINK-CODE/);
});

test('rating submissions have an independent high default limit', async () => {
    app.set('trust proxy', 'loopback');
    const headers = { 'X-Forwarded-For': '192.0.2.80', 'X-PixelIt-Rating-UUID': 'c'.repeat(40) };
    try {
        for (let index = 0; index < 100; index++) {
            assert.equal((await request('/api/icon-ratings', undefined, headers)).status, 200);
        }
        assert.equal((await request('/api/icon-ratings', undefined, headers)).status, 429);
        for (let index = 0; index < 1000; index++) {
            assert.equal((await request('/API/Icon-Ratings/', { iconId: 1, stars: 4 }, headers)).status, 200);
        }
        assert.equal((await request('/api/icon-ratings', { iconId: 1, stars: 4 }, headers)).status, 429);
    } finally {
        app.set('trust proxy', false);
    }
});

test('successful requests to both ID endpoints count on cache hits, unlike other bitmap endpoints', async () => {
    foundBitmap = { id: 21, name: 'Tracked icon', hitCount: 4 };
    try {
        const { getOrSet } = require('../libs/cache');
        require('../libs/cache').getOrSet = async (key, load) => {
            if (key.startsWith('GetBMPByID')) {
                return key.endsWith('_21') ? foundBitmap : null;
            }
            return getOrSet(key, load);
        };
        try {
            for (const path of ['/api/GetBMPByID/21', '/api/GetBMPByID_v2/21', '/api/GetBMPNewst', '/api/GetBMPAll']) {
                assert.equal((await request(path)).status, 200);
            }
            assert.equal((await request('/api/GetBMPByID/22')).status, 400);
            assert.deepEqual(countedIcons, [21, 21]);
        } finally {
            require('../libs/cache').getOrSet = getOrSet;
        }
    } finally {
        foundBitmap = null;
    }
});

test('Flow Gallery lists both formats by default and validates explicit type filters', async () => {
    for (const [query, type] of [['', ''], ['?type=universal', 'universal'], ['?type=node-red', 'node-red'], ['?type=home-assistant', 'home-assistant']]) {
        assert.equal((await request('/api/flows' + query)).status, 200);
        assert.equal(flowQueries.at(-1).type, type);
    }
    const count = flowQueries.length;
    assert.equal((await request('/api/flows?type=other')).status, 400);
    assert.equal((await request('/api/flows?type=universal&type=node-red')).status, 400);
    assert.equal(flowQueries.length, count);
});

test('native Home Assistant automations are validated and published directly', async () => {
    const automation = {
        triggers: [{ trigger: 'time', at: '23:59:00', id: 'countdown' }],
        actions: [{ action: 'pixelit.show_alert', target: { entity_id: 'light.private_display' }, data: { message: 'Hello', duration: 2 } }],
    };
    const metadata = { name: 'Countdown', description: 'New Year', author: 'Community' };
    const post = body => request('/api/flows', { ...metadata, ...body });
    const response = await post({ homeAssistant: JSON.stringify(automation), status: 'pending' });
    assert.equal(response.status, 201);
    assert.equal(JSON.parse(response.text).status, 'published');
    assert.equal(flowSubmissions.at(-1).recipe.platform, 'home-assistant');
    assert.match(flowSubmissions.at(-1).recipe.yaml, /light\.pixelit/);
    assert.doesNotMatch(flowSubmissions.at(-1).recipe.yaml, /private_display/);
    const count = flowSubmissions.length;
    const fragment = { conditions: [], sequence: automation.actions, alias: automation.alias };
    const rejected = await post({ homeAssistant: JSON.stringify(fragment) });
    assert.equal(rejected.status, 400);
    assert.match(JSON.parse(rejected.text).error, /top-level triggers and actions/);
    assert.equal(flowSubmissions.length, count);
    automation.actions[0].action = 'light.turn_off';
    assert.equal((await post({ homeAssistant: JSON.stringify(automation) })).status, 400);
    assert.equal(flowSubmissions.length, count);
});

test('universal screens and native Node-RED alerts publish after validation', async () => {
    const metadata = { name: 'Manual alert', description: 'Shows text', author: 'Example' };
    const post = body => request('/api/flows', { ...metadata, ...body });
    const screen = { text: { textString: 'Hello' } };
    const universal = await post({ screen, status: 'pending' });
    assert.equal(universal.status, 201);
    assert.equal(JSON.parse(universal.text).status, 'published');
    const nodeRed = [
        { id: 'tab', type: 'tab' },
        { id: 'start', z: 'tab', type: 'inject', props: [{ p: 'payload' }], payloadType: 'str', payload: 'Hello', wires: [['init']] },
        { id: 'init', z: 'tab', type: 'Screen Init', induration: '5', wires: [['text']] },
        { id: 'text', z: 'tab', type: 'Text', intextString: '{{msg.payload}}', inbigFont: 'false', inscrollText: 'auto', incenterText: 'true', incolorHex: '#FFFFFF', wires: [['alert']] },
        { id: 'alert', z: 'tab', type: 'Alert Screen', wires: [['core']] },
        { id: 'core', z: 'tab', type: 'Core', wires: [[]] },
    ];
    const native = await post({ nodeRed, status: 'pending' });
    assert.equal(native.status, 201);
    assert.equal(JSON.parse(native.text).status, 'published');
    assert.equal(flowSubmissions.at(-1).recipe.usesPayload, true);

    const count = flowSubmissions.length;
    assert.equal((await post({ screen: { sleepMode: true } })).status, 400);
    assert.equal(flowSubmissions.length, count);
});

test('standalone set_screen publishes as a native flow', async () => {
    const action = {
        action: 'pixelit.set_screen',
        target: { entity_id: '{{ pixelit_display }}' },
        data: { name: 'countdown', message: 'New Year', show: '{{ now().month == 12 }}' },
    };
    const submission = await request('/api/flows', {
        name: 'Countdown screen', author: 'Example', description: 'Stores a countdown',
        homeAssistant: JSON.stringify(action),
    });
    assert.equal(submission.status, 201);
    assert.equal(JSON.parse(submission.text).status, 'published');
    assert.equal(flowSubmissions.at(-1).recipe.kind, 'action');
    assert.match(flowSubmissions.at(-1).recipe.yaml, /entity_id: light\.pixelit/);
});

test('static Home Assistant alerts publish as universal flows with embedded icon data', async () => {
    foundBitmap = { sizeX: 8, sizeY: 8, rgB565Array: JSON.stringify(Array(64).fill(63488)) };
    try {
        const response = await request('/api/flows', {
            name: 'Laundry', description: 'Display a short notice', author: 'Example',
            homeAssistant: JSON.stringify({
                action: 'pixelit.show_alert',
                target: { entity_id: 'light.pixelit' },
                data: { message: 'Laundry done', duration: 5, icon: 42 },
            }),
        });
        assert.equal(response.status, 201);
        assert.equal(JSON.parse(response.text).status, 'published');
        assert.equal(flowSubmissions.at(-1).recipe, null);
        assert.equal(flowSubmissions.at(-1).screen.bitmap.data[0], 63488);
    } finally {
        foundBitmap = null;
    }
});

test('preview returns a normalized screen without publishing or revealing the source recipe', async () => {
    const count = flowSubmissions.length;
    const response = await request('/api/flows/preview', {
        homeAssistant: JSON.stringify({
            action: 'pixelit.set_screen',
            target: { entity_id: 'light.private_display' },
            data: { name: 'Weather', message: 'Sunny', icon: 42 },
        }),
    });
    assert.equal(response.status, 200);
    const { flow } = JSON.parse(response.text);
    assert.equal(flow.recipe.platform, 'home-assistant');
    assert.equal(flow.recipe.preview.iconId, 42);
    assert.equal(flow.recipe.preview.text.textString, 'Sunny');
    assert.equal(flow.recipe.yaml, undefined);
    assert.doesNotMatch(response.text, /private_display/);
    assert.equal(flowSubmissions.length, count);

    const invalid = await request('/api/flows/preview', { screen: { sleepMode: true } });
    assert.equal(invalid.status, 400);
    assert.equal(flowSubmissions.length, count);

    const computed = await request('/api/flows/preview', {
        homeAssistant: JSON.stringify({
            action: 'pixelit.set_screen',
            target: { entity_id: 'light.pixelit' },
            data: { name: 'Wind', message: "Wind: {{ states('sensor.wind') | int(default=0) }} km/h", icon: "{{ states('sensor.selected_icon') | int }}" },
        }),
    });
    assert.equal(computed.status, 200);
    const example = JSON.parse(computed.text).flow.recipe.preview;
    assert.equal(example.text.textString, 'Wind: 42 km/h');
    assert.equal(example.iconRequested, true);
    assert.equal(example.iconId, undefined);
    assert.equal(flowSubmissions.length, count);
});

test('complete Node-RED exports preserve the graph and require confirmation of the public source', async () => {
    const nodes = [
        { id: 'tab', type: 'tab' },
        { id: 'branch', type: 'switch', z: 'tab', wires: [['wait'], ['display']] },
        { id: 'wait', type: 'delay', z: 'tab', timeout: '3', wires: [['display']] },
        { id: 'display', type: 'Core', z: 'tab', ip: 'private-address', uuid: 'private-id', credentials: { token: 'private-token' } },
    ];
    const submission = { name: 'Branch', author: 'Contributor', description: 'Branch and wait', nodeRed: nodes, complete: true };
    const { prepared, flow } = JSON.parse((await request('/api/flows/preview', submission)).text);
    assert.equal(flow, null);
    assert.doesNotMatch(prepared.source, /private-/);
    assert.equal((await request('/api/flows', submission)).status, 400);
    assert.equal((await request('/api/flows', { ...submission, confirmation: prepared.confirmation,
        nodeRed: [...nodes, { id: 'extra', type: 'debug' }] })).status, 400);

    const published = await request('/api/flows', { ...submission, confirmation: prepared.confirmation });
    assert.equal(published.status, 201);
    const { id } = JSON.parse(published.text);
    const downloaded = await request('/api/flows/' + id + '/export');
    assert.equal(downloaded.status, 200);
    const recipe = JSON.parse(downloaded.text);
    assert.equal(recipe.source, prepared.source);
    assert.equal(recipe.version, 1);
    const graph = JSON.parse(recipe.source);
    assert.deepEqual(graph.slice(0, 3), nodes.slice(0, 3));
    assert.equal(graph[3].ip, '');
    assert.equal((await request('/api/flows/4294967295/export')).status, 404);
    assert.equal((await request('/api/flows?complete=1')).status, 200);
    assert.equal(flowQueries.at(-1).complete, true);
    assert.deepEqual(countedFlows, [id]);
});

test('complete Home Assistant exports preserve automation logic and accept a separate example', async () => {
    const yaml = require('js-yaml');
    const triggers = [{ trigger: 'state', entity_id: 'binary_sensor.door' }];
    const actions = [{ choose: [{ conditions: [{ condition: 'trigger', id: 'door' }],
        sequence: [{ delay: '00:00:05' }, { action: 'pixelit.show_alert', target: { device_id: 'private-display' },
            data: { message: 'Door open', duration: 2 } }] }] }];
    const exampleScreen = { text: { textString: 'Door', position: { x: 0, y: 0 } } };
    const submission = { complete: true, homeAssistant: JSON.stringify({ triggers, actions }), exampleScreen };
    const response = await request('/api/flows/preview', submission);
    assert.equal(response.status, 200);
    const { prepared, flow } = JSON.parse(response.text);
    const automation = yaml.load(prepared.source);
    assert.deepEqual(flow.screen, exampleScreen);
    assert.deepEqual(automation.triggers, triggers);
    assert.deepEqual(automation.actions[0].choose[0].conditions, actions[0].choose[0].conditions);
    assert.deepEqual(automation.actions[0].choose[0].sequence[0], { delay: '00:00:05' });
    assert.deepEqual(automation.actions[0].choose[0].sequence[1].target, { entity_id: 'light.pixelit' });
    assert.equal((await request('/api/flows/preview', { ...submission, homeAssistant: 'actions: []' })).status, 400);
    assert.equal((await request('/api/flows/preview', { ...submission, homeAssistant: 'triggers: &loop [*loop]\nactions: []' })).status, 400);
});

test('a custom gallery preview is available only for native recipes', async () => {
    const screen = { text: { textString: 'Actual screen', position: { x: 0, y: 0 } } };
    const exampleScreen = { bitmap: { position: { x: 0, y: 0 }, size: { width: 1, height: 1 }, data: [65535] } };
    const metadata = { name: 'Example image', author: 'Contributor', description: 'Custom preview' };
    const homeAssistant = JSON.stringify({
        action: 'pixelit.set_screen',
        target: { entity_id: 'light.pixelit' },
        data: { name: 'Weather', message: 'Sunny' },
    });
    const native = await request('/api/flows/preview', { homeAssistant, includePreviewOptions: true });
    assert.equal(JSON.parse(native.text).native, true);
    const submission = { ...metadata, homeAssistant, exampleScreen };
    const preview = await request('/api/flows/preview', submission);
    assert.deepEqual(JSON.parse(preview.text).flow.screen, exampleScreen);
    assert.equal((await request('/api/flows', submission)).status, 201);
    assert.deepEqual(flowSubmissions.at(-1).screen, {});
    assert.deepEqual(flowSubmissions.at(-1).previewScreen, exampleScreen);
    assert.equal(flowSubmissions.at(-1).recipe.preview.text.textString, 'Sunny');
    assert.equal((await request('/api/flows', { ...metadata, screen, exampleScreen })).status, 400);
    assert.equal((await request('/api/flows', { ...submission, exampleScreen: {} })).status, 400);
});
