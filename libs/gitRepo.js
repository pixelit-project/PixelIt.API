const axios = require('axios').default;
const ini = require('ini');
const log = require('./logger');
const requestTimeout = 10000;
const releasesUrl = 'https://api.github.com/repos/pixelit-project/PixelIt/releases';

function upstreamError(error) {
    const failure = new Error('GitHub request failed');
    failure.status = ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code) ? 504 : 502;
    return failure;
}

async function getGitReleases() {

    const authConf = { timeout: requestTimeout };
    if (process.env.GITHUB_TOKEN) {
        authConf.headers = { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` };
    }

    const gitReleases = [];
    try {
        const releases = [];
        let page = 1;
        let response;
        do {
            response = await axios.get(releasesUrl, {
                ...authConf,
                params: { per_page: 100, page },
            });
            releases.push(...response.data.filter(release => !release.draft));
            page += 1;
        } while (/;\s*rel="next"/.test(response.headers.link ?? ''));

        log.info('GitAPIRateLimit: Limit: {rateLimitLimit}, Remaining: {rateLimitRemaining}, Used: {rateLimitUsed}, Reset at {rateLimitReset}', {
            rateLimitLimit: response.headers['x-ratelimit-limit'],
            rateLimitRemaining: response.headers['x-ratelimit-remaining'],
            rateLimitUsed: response.headers['x-ratelimit-used'],
            rateLimitReset: new Date(response.headers['x-ratelimit-reset'] * 1000).toLocaleString()
        });

        for (const release of releases) {
            const version = release.name || release.tag_name || '';
            const date = (release.published_at || '').split('T')[0];
            const assets = release.assets || [];
            const data = {
                version,
                prerelease: release.prerelease,
                date,
                downloads: assets.reduce((result, x) => result + x.download_count, 0),
                downloadURL: release.html_url,
                fwdownloads: [],
                releaseNoteArray: (release.body || '').replaceAll("-", "").split(/\r?\n/),
                readmeLink: `https://github.com/pixelit-project/PixelIt#${version.replaceAll(".", "")}-${date}`,
            };
            for (const asset of assets) {
                let fwdownload;
                // New filename format https://github.com/pixelit-project/PixelIt/pull/153
                // firmware_v3.3.3_wemos_d1_mini32.bin
                if (asset.name.includes("firmware_v")) {
                    fwdownload = {
                        name: asset.name.substring(asset.name.indexOf(asset.name.split("_")[2])),
                        downloads: asset.download_count,
                    };
                    // Old filename format
                    // firmware_wemos_d1_mini32.bin
                } else {
                    fwdownload = {
                        name: asset.name.substring(asset.name.indexOf(asset.name.split("_")[1])),
                        downloads: asset.download_count,
                    };
                }
                fwdownload.fileName = asset.name;
                fwdownload.downloadURL = asset.browser_download_url;
                fwdownload.name = fwdownload.name.replace(".bin", "").replaceAll("_", " ").toUpperCase();
                data.fwdownloads.push(fwdownload);
            }
            gitReleases.push(data);
        }
        return (gitReleases);
    } catch (error) {
        log.error('getGitReleases: error {error}', { error: error.message });
        throw upstreamError(error);
    }
}

async function getOfficialBuilds() {
    try {
        const res = await axios.get('https://raw.githubusercontent.com/pixelit-project/PixelIt/main/platformio.ini', { timeout: requestTimeout });
        const config = ini.parse(res.data)
        const officialBuilds = Object.values(config).map(x => x?.['-DBUILD_SECTION']).filter(x => x != undefined)
        return officialBuilds;
    } catch (error) {
        log.error('getOfficialBuilds: error {error}', { error: error.message });
        throw upstreamError(error);
    }


}

module.exports = {
    getGitReleases,
    getOfficialBuilds,
}
