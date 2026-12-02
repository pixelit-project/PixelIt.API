const semver = require('semver');
const log = require('../libs/logger');
const tools = require('../libs/tools');
const asyncRoute = require('../libs/asyncRoute');
const repo = require('../libs/pixelItRepo');
const cache = require('../libs/cache');
const gitRepo = require('../libs/gitRepo');

const telemetryUserCheck = process.env.TELEMETRY_USER_CHECK
    ? process.env.TELEMETRY_USER_CHECK.toUpperCase() == 'TRUE'
    : false;

function registerStatisticsRoutes(app) {
    app.get(['/api/UserMap', '/api/UserMapData'], asyncRoute(getUserMap));
    app.get('/api/Statistics', asyncRoute(getStatistics));
}

async function getUserMap(req, res) {
    const sourceIP = tools.getIPFromRequest(req);
    const rawUrl = tools.getRawURLFromRequest(req);
    const uuid = req.query.uuid || '';

    if (telemetryUserCheck == true) {
        const isTelemetryUser = await cache.getOrSet(
            `IsTelemetryUser_UUID:${uuid}`,
            () => {
                return repo.isTelemetryUser(uuid);
            },
            30
        );

        if (!isTelemetryUser) {
            res.send({ coords: [], error: { telemetryUser: false } });
            log.info('{apiPath}: UserMap NOT delivered, reason: no telemetry user!', {
                apiPath: 'UserMap',
                sourceIP,
                rawUrl,
                useragent: req.useragent,
                rateLimit: req.rateLimit,
            });
            return;
        }
    }

    const userMapData =
        (await cache.getOrSet(
            'UserMap',
            () => {
                return repo.getUserMapData();
            },
            30
        )) ?? [];

    log.info('{apiPath}: UserMap ({count} user) successfully delivered', {
        apiPath: 'UserMap',
        count: userMapData.length,
        sourceIP,
        rawUrl,
        useragent: req.useragent,
        rateLimit: req.rateLimit,
    });
    res.send({ coords: userMapData });
}

async function getStatistics(req, res) {
    const sourceIP = tools.getIPFromRequest(req);
    const rawUrl = tools.getRawURLFromRequest(req);
    const uuid = req.query.uuid || '';

    if (telemetryUserCheck == true) {
        const isTelemetryUser = await cache.getOrSet(
            `IsTelemetryUser_UUID:${uuid}`,
            () => {
                return repo.isTelemetryUser(uuid);
            },
            30
        );

        if (!isTelemetryUser) {
            res.send({ error: { telemetryUser: false } });
            log.info('{apiPath}: Statistics NOT delivered, reason: no telemetry user!', {
                apiPath: 'Statistics',
                sourceIP,
                rawUrl,
                useragent: req.useragent,
                rateLimit: req.rateLimit,
            });
            return;
        }
    }

    const { statistics: result = {}, latestVersion } =
        (await cache.getOrSet(
            'Statistics',
            async () => {
                const releasesArray =
                    (await cache.getOrSet(
                        'Releases',
                        () => {
                            return gitRepo.getGitReleases();
                        },
                        600
                    )) ?? [];
                const officialBuilds =
                    (await cache.getOrSet(
                        'OfficialBuilds',
                        () => {
                            return gitRepo.getOfficialBuilds();
                        },
                        600
                    )) ?? [];
                const statistics = await repo.getStatistics();
                tools.cleanStats(releasesArray, statistics, officialBuilds);
                return {
                    statistics,
                    latestVersion: releasesArray.find(release => release.version)?.version,
                };
            },
            30
        )) ?? {};

    const versionView = req.query.versionView === 'full' ? 'full' : 'compact';
    const response = versionView === 'compact' && Array.isArray(result.versionStats)
        ? { ...result, versionStats: compactVersionStats(result.versionStats, latestVersion) }
        : result;
    log.info('Statistics delivered with {versionRows} version rows in {versionView} view, request {requestId}', {
        sourceIP,
        requestId: req.requestId,
        versionView,
        versionRows: response.versionStats?.length ?? 0,
    });
    res.send(response);
}

function compactVersionStats(versionStats, latestVersion) {
    // cleanStats appends the unrecognized bucket after the published versions.
    const rankedVersions = versionStats.slice(0, -1).sort((a, b) => b.count - a.count);
    const visibleVersions = rankedVersions.slice(0, 8);
    const remainingVersions = rankedVersions.slice(8);
    const latestIndex = remainingVersions.findIndex(entry => entry.version === latestVersion);
    if (latestIndex !== -1) {
        const [latest] = remainingVersions.splice(latestIndex, 1);
        visibleVersions.push(latest);
    }
    visibleVersions.sort(compareFirmwareVersions);
    const otherCount = remainingVersions.reduce((total, entry) => total + entry.count, 0);
    if (otherCount > 0) {
        visibleVersions.push({ version: 'Other versions', count: otherCount });
    }
    const unrecognized = versionStats.at(-1);
    if (unrecognized?.count > 0) {
        visibleVersions.push(unrecognized);
    }
    return visibleVersions;
}

function compareFirmwareVersions(a, b) {
    const first = semver.parse(a.version);
    const second = semver.parse(b.version);
    if (first && second) {
        return second.compare(first);
    }
    if (first || second) {
        return first ? -1 : 1;
    }
    return b.version.localeCompare(a.version, 'en', { numeric: true });
}

module.exports = registerStatisticsRoutes;
