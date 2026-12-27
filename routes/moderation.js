const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { mkdtemp, rm, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { pipeline } = require('node:stream/promises');
const { createGzip } = require('node:zlib');
const backup = require('../libs/backupRepo');
const log = require('../libs/logger');
const { recordActivity, requireActivity, listFlowAudit } = require('../libs/adminActivity');
const tools = require('../libs/tools');
const createTelegramNotifications = require('../libs/telegramNotifications');
const createGithubAuth = require('../libs/githubAuth');
const createCredentials = require('../libs/adminCredentials');
const { reportLimiter, adminLoginLimiter, adminReadLimiter, adminActionLimiter, telegramWebhookLimiter } = require('../libs/rateLimit');

function registerModerationRoutes(
    app,
    repo,
    cache,
    statisticsRepo = require('../libs/pixelItRepo'),
    github = createGithubAuth(process.env),
    telegram = createTelegramNotifications(repo.telegram)
) {
    const sessions = new Map();
    const pendingLogins = new Map();
    const sessionLifetime = 30 * 60 * 1000;
    const maximumSessions = 100;
    const cookieName = '__Host-pixelit_admin';
    const origin = process.env.ADMIN_ORIGIN || '';
    const credentials = initializeCredentials();
    let statisticsRequest;
    let backupInProgress = false;
    let securityWindow = 0;
    let securityEvents = 0;

    async function initializeCredentials() {
        try {
            const verifyPassword = github.configured ? null : await createCredentials({
                ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
                ADMIN_PASSWORD_HASH: process.env.ADMIN_PASSWORD_HASH,
            });
            if ((github.configured ? !github.enabled : !verifyPassword) || !/^https:\/\/[^/]+$/.test(origin)) {
                log.warn('Admin access disabled: configure valid authentication and HTTPS ADMIN_ORIGIN.');
            } else {
                log.info('Admin access configured; session lifetime: {sessionMinutes} minutes.', {
                    sessionMinutes: sessionLifetime / 60000,
                });
            }
            return verifyPassword;
        } catch (error) {
            log.error('Admin credential initialization failed: {errorCode}', { errorCode: getErrorCode(error) });
            return null;
        }
    }

    function activityActor(session) {
        return { actor: session?.actor || 'anonymous', actorLogin: session?.login || null };
    }

    async function startSession(session, res) {
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, session);
        try {
            await requireActivity({ action: 'login', ...activityActor(session), outcome: 'success' });
            return token;
        } catch {
            sessions.delete(token);
            await recordActivity({ action: 'login', ...activityActor(session), outcome: 'failed' });
            res.sendStatus(503);
            return null;
        }
    }

    function recordSecurityRejection(operation) {
        const now = Date.now();
        if (now - securityWindow >= 60000) {
            securityWindow = now;
            securityEvents = 0;
        }
        if (securityEvents < 30) {
            securityEvents++;
            void recordActivity({ action: 'admin_action', operation, outcome: 'denied' });
        }
    }

    function recordRejectedAction(req, res, next) {
        if (req.method !== 'POST') {
            return next();
        }
        const path = req.originalUrl.split('?')[0];
        let targetId = null;
        let operation;
        const setting = path.match(/^\/api\/admin\/(restore|moderators|telegram\/(?:link|disconnect))\/?$/i);
        if (setting) {
            operation = setting[1].toLowerCase().replace('/', '_');
        } else {
            const match = path.match(/^\/api\/admin\/(reports|flows)\/(\d{1,10})\/(approve|reject|restore|block|unblock|publish|dismiss)\/?$/i);
            if (!match) {
                return next();
            }
            targetId = match[2];
            operation = (match[1] + '_' + match[3]).toLowerCase();
        }
        res.once('finish', () => {
            if (res.statusCode >= 400) {
                void recordActivity({
                    action: 'admin_action', ...activityActor(req.admin), targetId, operation,
                    outcome: res.statusCode < 500 ? 'denied' : 'failed',
                });
            }
        });
        next();
    }

    function getRequestContext(req) {
        return {
            sourceIP: tools.getIPFromRequest(req),
            useragent: req.useragent,
            rateLimit: req.rateLimit,
        };
    }

    function getErrorCode(error) {
        return typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'UNKNOWN';
    }

    function handleRequestError(error, req, next, operation) {
        log.error('{operation}: request failed ({errorCode})', {
            ...getRequestContext(req),
            operation,
            errorCode: getErrorCode(error),
        });
        // Database errors can include bound SQL values. Never forward those to logging middleware.
        next(new Error(`${operation} failed`));
    }

    function getSessionToken(req) {
        const cookie = req.headers.cookie || '';
        const match = cookie.match(/(?:^|;\s*)__Host-pixelit_admin=([a-f0-9]{64})(?:;|$)/);
        return match ? match[1] : null;
    }

    function removeExpiredSessions() {
        const now = Date.now();
        for (const [token, session] of sessions) {
            if (session.expiresAt <= now) {
                sessions.delete(token);
            }
        }
    }

    async function checkAdminOrigin(req, res, next) {
        res.set('Cache-Control', 'no-store');
        const verifyPassword = await credentials;
        if ((github.configured ? !github.enabled : !verifyPassword) || !/^https:\/\/[^/]+$/.test(origin)) {
            res.sendStatus(503);
            return;
        }
        if (req.method !== 'GET' && req.get('Origin') !== origin) {
            log.warn('Admin request rejected: origin check failed.', getRequestContext(req));
            recordSecurityRejection('origin_check');
            res.sendStatus(403);
            return;
        }
        next();
    }

    async function requireAdminSession(req, res, next) {
        const token = getSessionToken(req);
        const session = sessions.get(token);
        if (!session || session.expiresAt <= Date.now()) {
            sessions.delete(token);
            log.warn('Admin request rejected: session missing or expired.', getRequestContext(req));
            if (req.method !== 'GET') {
                recordSecurityRejection('session_check');
            }
            res.sendStatus(401);
            return;
        }
        try {
            req.admin = session;
            if (req.admin.id && req.admin.id !== github.ownerId && !(await repo.isModerator(req.admin.id))) {
                sessions.delete(token);
                res.sendStatus(401);
                return;
            }
            next();
        } catch (error) {
            handleRequestError(error, req, next, 'AdminSession');
        }
    }

    function sendAdminPage(req, res) {
        const session = sessions.get(getSessionToken(req));
        const authenticated = session && session.expiresAt > Date.now();
        const fileName = authenticated ? 'admin.html' : 'admin-login.html';
        res.set('Vary', 'Cookie');
        res.type('html').send(fs.readFileSync(path.join(__dirname, '..', 'libs', fileName), 'utf8')
            .replace('<!-- GITHUB_LOGIN -->', github.enabled ? '<a class="primary github-login" href="/api/admin/github/login">Sign in with GitHub</a>' : '')
            .replace('<!-- PASSWORD_HIDDEN -->', github.configured ? 'hidden' : ''));
    }

    function sendAuthCompletePage(req, res) {
        res.set('Referrer-Policy', 'no-referrer');
        res.type('html').send(fs.readFileSync(path.join(__dirname, '..', 'libs', 'admin-auth-complete.html'), 'utf8'));
    }

    function sendAuthCompleteScript(req, res) {
        res.type('js').send(fs.readFileSync(path.join(__dirname, '..', 'libs', 'admin-auth-complete.js'), 'utf8'));
    }

    function sendAdminScript(req, res) {
        const scripts = [
            'prism-core.min.js', 'prism-json.min.js', 'prism-yaml.min.js',
        ].map(file => require.resolve('prismjs/components/' + file));
        scripts.push(path.join(__dirname, '..', 'libs', 'admin-client.js'));
        res.type('js').send(scripts.map(file => fs.readFileSync(file, 'utf8')).join(';\n'));
    }

    function sendLoginScript(req, res) {
        res.type('js').send(fs.readFileSync(path.join(__dirname, '..', 'libs', 'admin-login.js'), 'utf8'));
    }

    function sendAdminStyles(req, res) {
        res.type('css').send(fs.readFileSync(path.join(__dirname, '..', 'libs', 'admin.css'), 'utf8'));
    }

    async function createReport(req, res, next) {
        const { iconId, reason } = req.body || {};
        const validIconId = Number.isSafeInteger(iconId) && iconId > 0;
        const validReason = typeof reason === 'string' && reason.trim().length > 0 && reason.length <= 1000;
        if (!validIconId || !validReason) {
            log.warn('CreateReport: invalid request body.', getRequestContext(req));
            res.sendStatus(400);
            return;
        }
        try {
            const iconExists = await repo.report(iconId, reason.trim());
            if (!iconExists) {
                log.warn('CreateReport: icon {iconId} not found.', { ...getRequestContext(req), iconId });
                res.sendStatus(404);
                return;
            }
            log.info('CreateReport: report accepted for icon {iconId}.', { ...getRequestContext(req), iconId });
            res.sendStatus(202);
        } catch (error) {
            handleRequestError(error, req, next, 'CreateReport');
        }
    }

    async function login(req, res, next) {
        if (github.configured) {
            res.sendStatus(404);
            return;
        }
        const password = req.body?.password;
        if (typeof password !== 'string' || password.length > 1024) {
            log.warn('AdminLogin: invalid request body.', getRequestContext(req));
            await recordActivity({ action: 'login', outcome: 'denied' });
            res.sendStatus(400);
            return;
        }
        try {
            const verifyPassword = await credentials;
            if (!verifyPassword || !(await verifyPassword(password))) {
                log.warn('AdminLogin: authentication failed.', getRequestContext(req));
                await recordActivity({ action: 'login', outcome: 'denied' });
                res.sendStatus(401);
                return;
            }
            removeExpiredSessions();
            // Replace this browser's old session before checking the capacity.
            sessions.delete(getSessionToken(req));
            if (sessions.size >= maximumSessions) {
                log.warn('AdminLogin: active session limit reached.', getRequestContext(req));
                await recordActivity({ action: 'login', outcome: 'denied' });
                res.sendStatus(503);
                return;
            }
            const token = await startSession({
                expiresAt: Date.now() + sessionLifetime, role: 'admin', actor: 'admin',
            }, res);
            if (!token) {
                return;
            }
            res.set(
                'Set-Cookie',
                `${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${sessionLifetime / 1000}`
            );
            log.info('AdminLogin: administrator signed in.', getRequestContext(req));
            res.sendStatus(204);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminLogin');
        }
    }

    async function logout(req, res) {
        sessions.delete(getSessionToken(req));
        res.set('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
        log.info('AdminLogout: administrator signed out.', getRequestContext(req));
        await recordActivity({ action: 'logout', ...activityActor(req.admin), outcome: 'success' });
        res.sendStatus(204);
    }

    async function getIconPreview(req, res, next) {
        const iconId = Number(req.params.id);
        if (!Number.isSafeInteger(iconId) || iconId < 1) {
            log.warn('AdminIconPreview: invalid icon ID.', getRequestContext(req));
            res.sendStatus(400);
            return;
        }
        try {
            const icon = await repo.preview(iconId);
            if (!icon) {
                log.warn('AdminIconPreview: icon {iconId} not found.', { ...getRequestContext(req), iconId });
                res.sendStatus(404);
                return;
            }
            log.info('AdminIconPreview: icon {iconId} delivered.', { ...getRequestContext(req), iconId });
            res.json(icon);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminIconPreview');
        }
    }

    async function getIconPreviews(req, res, next) {
        const ids = typeof req.query.ids === 'string' ? req.query.ids.split(',').map(Number) : [];
        if (!ids.length || ids.length > 8 || ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
            log.warn('AdminIconPreviews: invalid icon IDs.', getRequestContext(req));
            return res.sendStatus(400);
        }
        try {
            const icons = await repo.previews([...new Set(ids)]);
            log.info('AdminIconPreviews: {count} previews delivered.', { ...getRequestContext(req), count: icons.length });
            res.json(icons);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminIconPreviews');
        }
    }

    async function getReports(req, res, next) {
        const before = req.query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query.before);
        if (!Number.isSafeInteger(before) || before < 1) {
            log.warn('AdminReports: invalid pagination cursor.', getRequestContext(req));
            res.sendStatus(400);
            return;
        }
        try {
            const reports = await repo.list(before);
            log.info('AdminReports: {count} reports delivered.', { ...getRequestContext(req), count: reports.length });
            if (req.query.includeCounts === '1') {
                return res.json({ reports, counts: await repo.reportCounts() });
            }
            res.json(reports);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminReports');
        }
    }

    function loadStatistics() {
        if (!statisticsRequest) {
            const request = statisticsRepo.getAdminStatistics().finally(() => {
                if (statisticsRequest === request) {
                    statisticsRequest = null;
                }
            });
            statisticsRequest = request;
        }
        return statisticsRequest;
    }

    async function getStatistics(req, res, next) {
        try {
            const statistics = await cache.getOrSet('AdminStatistics', loadStatistics, 60);
            log.info('AdminStatistics: aggregated telemetry delivered; {activeDevices} active devices in 30 days.', {
                ...getRequestContext(req),
                activeDevices: statistics.active30d,
            });
            res.json(statistics);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminStatistics');
        }
    }

    async function getIconDownloads(req, res, next) {
        const days = req.query.days ?? '30';
        if (days !== '7' && days !== '30') {
            return res.sendStatus(400);
        }
        try {
            const result = await cache.getOrSet(`AdminIconDownloads_${days}`, () => statisticsRepo.getIconDownloads(Number(days)), 60);
            res.json(result);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminIconDownloads');
        }
    }

    async function getIconRatingStatistics(req, res, next) {
        const days = req.query.days ?? '30';
        if (days !== '7' && days !== '30') {
            return res.sendStatus(400);
        }
        try {
            const result = await cache.getOrSet(`AdminIconRatings_${days}`, () => statisticsRepo.getAdminIconRatings(Number(days)), 60);
            log.info('AdminIconRatings: aggregated ratings delivered; {voteCount} stored votes.', {
                ...getRequestContext(req),
                voteCount: result.total,
            });
            res.json(result);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminIconRatings');
        }
    }

    async function getFlowStatistics(req, res, next, ratings) {
        const days = req.query.days ?? '30';
        if (days !== '7' && days !== '30') {
            log.warn('AdminFlowStatistics: invalid period.', getRequestContext(req));
            return res.sendStatus(400);
        }
        const operation = ratings ? 'AdminFlowRatings' : 'AdminFlowDownloads';
        try {
            const result = await cache.getOrSet(operation + '_' + days, () => ratings
                ? statisticsRepo.getAdminFlowRatings(Number(days))
                : statisticsRepo.getFlowDownloads(Number(days)), 60);
            log.info('{operation}: delivered statistics for {days} days.', {
                ...getRequestContext(req), operation, days,
            });
            res.json(result);
        } catch (error) {
            handleRequestError(error, req, next, operation);
        }
    }

    async function decideReport(req, res, next) {
        const reportId = Number(req.params.id);
        const action = req.params.action;
        const validAction = ['approve', 'reject', 'restore', 'block', 'unblock'].includes(action);
        if (!Number.isSafeInteger(reportId) || reportId < 1 || !validAction) {
            log.warn('AdminDecision: invalid report ID or action.', getRequestContext(req));
            res.sendStatus(400);
            return;
        }
        try {
            const updated = await repo.decide(reportId, action, req.admin.actor, req.admin.login || null);
            if (!updated) {
                log.warn('AdminDecision: report {reportId}, action {action} rejected due to state conflict.', {
                    ...getRequestContext(req),
                    reportId,
                    action,
                });
                res.sendStatus(409);
                return;
            }
            cache.invalidateBitmaps();
            log.info('AdminDecision: report {reportId}, action {action} committed; bitmap caches invalidated.', {
                ...getRequestContext(req),
                reportId,
                action,
                actor: req.admin.actor,
            });
            res.sendStatus(204);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminDecision');
        }
    }

    function githubLogin(req, res) {
        if (!github.enabled) {
            res.sendStatus(503);
            return;
        }
        for (const [key, value] of pendingLogins) {
            if (value.expiresAt <= Date.now()) {
                pendingLogins.delete(key);
            }
        }
        if (pendingLogins.size >= 100) {
            res.sendStatus(503);
            return;
        }
        const state = crypto.randomBytes(32).toString('hex');
        const verifier = crypto.randomBytes(32).toString('base64url');
        pendingLogins.set(state, { verifier, expiresAt: Date.now() + 5 * 60 * 1000 });
        res.cookie('__Host-pixelit_oauth', state, {
            httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 300000,
        });
        res.redirect(github.authorize(state, crypto.createHash('sha256').update(verifier).digest('base64url')));
    }

    async function githubCallback(req, res, next) {
        const state = req.query.state;
        const cookie = (req.headers.cookie || '').match(/(?:^|;\s*)__Host-pixelit_oauth=([a-f0-9]{64})(?:;|$)/);
        const pending = typeof state === 'string' ? pendingLogins.get(state) : null;
        if (!github.enabled || !pending || !cookie || cookie[1] !== state || pending.expiresAt <= Date.now()) {
            log.warn('GitHubLogin: invalid or expired state.', getRequestContext(req));
            await recordActivity({ action: 'login', outcome: 'denied' });
            res.sendStatus(403);
            return;
        }
        pendingLogins.delete(state);
        res.clearCookie('__Host-pixelit_oauth', { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
        if (typeof req.query.code !== 'string' || req.query.code.length > 512) {
            await recordActivity({ action: 'login', outcome: 'denied' });
            res.status(400).send('Sign-in cancelled. Please open /admin/ again.');
            return;
        }
        try {
            const user = await github.identify(req.query.code, pending.verifier);
            const role = user.id === github.ownerId ? 'admin' : 'moderator';
            if (role !== 'admin' && !(await repo.isModerator(user.id))) {
                log.warn('GitHubLogin: account {githubId} denied.', { ...getRequestContext(req), githubId: user.id });
                await recordActivity({ action: 'login', actor: 'github:' + user.id, actorLogin: user.login, outcome: 'denied' });
                res.status(403).send('This GitHub account does not have access.');
                return;
            }
            await repo.rememberIdentity(user.id, user.login);
            removeExpiredSessions();
            sessions.delete(getSessionToken(req));
            if (sessions.size >= maximumSessions) {
                await recordActivity({ action: 'login', actor: 'github:' + user.id, outcome: 'denied' });
                res.sendStatus(503);
                return;
            }
            const token = await startSession({
                ...user, role, actor: 'github:' + user.id, expiresAt: Date.now() + sessionLifetime,
            }, res);
            if (!token) {
                return;
            }
            res.cookie(cookieName, token, {
                httpOnly: true, secure: true, sameSite: 'strict', path: '/', maxAge: sessionLifetime,
            });
            log.info('GitHubLogin: account {githubId} signed in as {role}.', {
                ...getRequestContext(req), githubId: user.id, role,
            });
            // Finish the cross-site redirect on a public page before a same-site navigation.
            res.set('Referrer-Policy', 'no-referrer');
            res.redirect('/admin/auth-complete');
        } catch (error) {
            await recordActivity({ action: 'login', outcome: 'failed' });
            handleRequestError(error, req, next, 'GitHubLogin');
        }
    }

    function requireOwner(req, res, next) {
        if (req.admin.role !== 'admin') {
            log.warn('Admin-only request denied.', { ...getRequestContext(req), actor: req.admin.actor });
            if (req.method === 'GET') {
                void recordActivity({ action: 'admin_action', ...activityActor(req.admin), operation: 'owner_check', outcome: 'denied' });
            }
            res.sendStatus(403);
            return;
        }
        next();
    }

    async function runBackupOperation(req, res, next, operation, callback) {
        if (backupInProgress) {
            log.warn('{operation}: another backup operation is running.', { ...getRequestContext(req), operation });
            if (req.method === 'GET') {
                void recordActivity({ action: 'admin_action', ...activityActor(req.admin), operation: 'backup', outcome: 'denied' });
            }
            return res.status(409).send('Another backup operation is running');
        }
        backupInProgress = true;
        try {
            await callback();
        } catch (error) {
            if (req.method === 'GET') {
                void recordActivity({ action: 'admin_action', ...activityActor(req.admin), operation: 'backup', outcome: 'failed' });
            }
            const errors = {
                INVALID_BACKUP: [400, 'Invalid or incompatible backup file'],
                BACKUP_RECORD_TOO_LARGE: [413, 'A single database record exceeds 64 MiB'],
                ENOSPC: [507, 'Insufficient disk space for the backup'],
                UNSUPPORTED_BACKUP_SCHEMA: [409, 'Database schema does not support this operation'],
            };
            const errorCode = error.code || error.type;
            if (!res.headersSent && !res.destroyed && Object.hasOwn(errors, errorCode)) {
                const [status, message] = errors[errorCode];
                log.warn('{operation}: rejected ({errorCode}).', { ...getRequestContext(req), operation, errorCode });
                res.status(status).send(message);
            } else {
                handleRequestError(error, req, next, operation);
            }
        } finally {
            backupInProgress = false;
        }
    }

    function downloadBackup(req, res, next) {
        return runBackupOperation(req, res, next, 'AdminBackup', async () => {
            await requireActivity({ action: 'backup_requested', ...activityActor(req.admin), outcome: 'success' });
            const date = new Date().toISOString().slice(0, 10);
            res.set('X-Accel-Buffering', 'no');
            res.attachment(`pixelit-api-backup-${date}.jsonl.gz`);
            await pipeline(backup.createBackup(), createGzip(), res);
            void recordActivity({ action: 'backup', ...activityActor(req.admin), outcome: 'success' });
            log.info('AdminBackup: {actor} completed a database export.', {
                ...getRequestContext(req), actor: req.admin.actor,
            });
        });
    }

    function uploadBackup(req, res, next) {
        return runBackupOperation(req, res, next, 'AdminRestore', async () => {
            if (req.get('X-PixelIt-Confirm-Restore') !== 'replace') {
                log.warn('AdminRestore: missing confirmation.', getRequestContext(req));
                return res.status(400).send('Restore confirmation required');
            }
            const encoding = req.get('Content-Encoding');
            if (!req.is('application/octet-stream') || (encoding && encoding !== 'identity')) {
                return res.status(415).send('Upload the original backup file');
            }
            const directory = await mkdtemp(path.join(tmpdir(), 'pixelit-api-restore-'));
            const file = path.join(directory, 'backup');
            let bytes;
            try {
                await pipeline(req.iterator({ destroyOnReturn: false }), fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }));
                bytes = (await stat(file)).size;
                if (!bytes) {
                    return res.status(400).send('Select a backup file');
                }
                await backup.restoreBackup(file, activityActor(req.admin));
            } finally {
                await rm(directory, { recursive: true, force: true }).catch((error) => {
                    log.error('AdminRestore: temporary file cleanup failed ({errorCode}).', { errorCode: getErrorCode(error) });
                });
            }
            cache.invalidateAll();
            statisticsRequest = null;
            const sessionToken = getSessionToken(req);
            for (const token of sessions.keys()) {
                if (token !== sessionToken) {
                    sessions.delete(token);
                }
            }
            pendingLogins.clear();
            log.info('AdminRestore: {actor} restored {bytes} bytes.', {
                ...getRequestContext(req), actor: req.admin.actor, bytes,
            });
            res.sendStatus(204);
        });
    }

    async function getModerators(req, res, next) {
        try {
            res.json(await repo.listModerators());
        } catch (error) {
            handleRequestError(error, req, next, 'ListModerators');
        }
    }

    async function updateModerator(req, res, next) {
        const { githubId: suppliedId, githubLogin, enabled } = req.body || {};
        let githubId = suppliedId;
        let login = null;
        const hasLogin = githubLogin !== undefined;
        const validLogin = typeof githubLogin === 'string' && /^@?[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(githubLogin);
        const validId = typeof githubId === 'string' && /^[1-9][0-9]{0,19}$/.test(githubId);
        if (typeof enabled !== 'boolean' || (hasLogin ? !validLogin || suppliedId !== undefined : !validId)) {
            log.warn('ModeratorManagement: invalid request.', getRequestContext(req));
            res.sendStatus(400);
            return;
        }
        try {
            if (hasLogin) {
                let user;
                try {
                    user = await github.lookupUser(githubLogin.replace(/^@/, ''));
                } catch (error) {
                    log.warn('ModeratorManagement: GitHub lookup unavailable.', getRequestContext(req));
                    res.sendStatus(503);
                    return;
                }
                if (!user) {
                    res.sendStatus(404);
                    return;
                }
                githubId = user.id;
                login = user.login;
            }
            if (githubId === github.ownerId) {
                log.warn('ModeratorManagement: owner modification rejected.', getRequestContext(req));
                res.sendStatus(400);
                return;
            }
            if (!(await repo.setModerator(githubId, enabled, req.admin.actor, login, req.admin.login || null))) {
                res.sendStatus(409);
                return;
            }
            // Removal revokes this process's sessions immediately; other processes recheck membership.
            if (!enabled) {
                for (const [token, session] of sessions) {
                    if (session.id === githubId) {
                        sessions.delete(token);
                    }
                }
            }
            log.info('ModeratorManagement: account {githubId}, enabled {enabled}, actor {actor}.', {
                ...getRequestContext(req), githubId, enabled, actor: req.admin.actor,
            });
            res.sendStatus(204);
        } catch (error) {
            handleRequestError(error, req, next, 'UpdateModerator');
        }
    }

    async function getModerationHistory(req, res, next) {
        const { scope, before } = req.query;
        const match = typeof before === 'string' && /^(\d{1,10})\.(icon|flow)\.([1-9]\d{0,19})$/.exec(before);
        if (!['all', 'icons', 'flows'].includes(scope) || (before !== undefined && (
            !match || Number(match[1]) > 2147483647 || BigInt(match[3]) > 18446744073709551615n
            || (scope !== 'all' && scope !== match[2] + 's')
        ))) {
            log.warn('AdminAudit: invalid moderation filter or cursor.', getRequestContext(req));
            return res.sendStatus(400);
        }
        const cursor = match ? { seconds: Number(match[1]), type: match[2], id: match[3] } : null;
        try {
            const page = await repo.listModerationHistory(scope, cursor);
            log.info('AdminAudit: moderation log delivered, scope {scope}, entries {count}.', {
                ...getRequestContext(req), actor: req.admin.actor, scope, count: page.entries.length,
            });
            res.json(page);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminAudit');
        }
    }

    async function getAudit(req, res, next, kind) {
        if (kind === 'moderation' && req.query.scope !== undefined) {
            return getModerationHistory(req, res, next);
        }
        const before = req.query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query.before);
        if (!Number.isSafeInteger(before) || before < 1) {
            log.warn('AdminAudit: invalid pagination cursor.', getRequestContext(req));
            res.sendStatus(400);
            return;
        }
        try {
            let entries;
            if (kind === 'admin') {
                entries = await repo.listAdminAudit(before);
            } else if (kind === 'flow') {
                entries = await listFlowAudit(before);
            } else {
                entries = await repo.listModerationAudit(before);
            }
            log.info('AdminAudit: {kind} log delivered, entries {count}.', {
                ...getRequestContext(req), kind, count: entries.length, actor: req.admin.actor,
            });
            res.json(entries);
        } catch (error) {
            handleRequestError(error, req, next, 'AdminAudit');
        }
    }

    function requireTelegramAccount(req, res, next) {
        if (!req.admin.id) {
            res.sendStatus(503);
            return;
        }
        next();
    }

    async function telegramStatus(req, res, next) {
        try {
            res.json(await telegram.status(req.admin.id));
        } catch (error) {
            handleRequestError(error, req, next, 'TelegramStatus');
        }
    }

    async function telegramLink(req, res, next) {
        if (!telegram.enabled) {
            res.sendStatus(503);
            return;
        }
        try {
            const link = await telegram.link(req.admin.id);
            if (!link) {
                res.sendStatus(403);
                return;
            }
            log.info('TelegramLink: account {githubId} requested link.', {
                ...getRequestContext(req), githubId: req.admin.id,
            });
            res.json(link);
        } catch (error) {
            handleRequestError(error, req, next, 'TelegramLink');
        }
    }

    async function telegramDisconnect(req, res, next) {
        try {
            await telegram.disconnect(req.admin.id);
            log.info('TelegramDisconnect: account {githubId} disconnected.', {
                ...getRequestContext(req), githubId: req.admin.id,
            });
            res.sendStatus(204);
        } catch (error) {
            handleRequestError(error, req, next, 'TelegramDisconnect');
        }
    }

    async function telegramWebhook(req, res, next) {
        res.set('Cache-Control', 'no-store');
        if (!telegram.authorized(req.get('X-Telegram-Bot-Api-Secret-Token'))) {
            log.warn('TelegramWebhook: authentication failed.', getRequestContext(req));
            res.sendStatus(403);
            return;
        }
        try {
            const reply = await telegram.update(req.body);
            if (reply) {
                res.json(reply);
            } else {
                res.sendStatus(204);
            }
        } catch (error) {
            handleRequestError(error, req, next, 'TelegramWebhook');
        }
    }

    // Public reporting is limited independently from uploads and administrator access.
    app.get(/^\/admin$/, (req, res) => res.redirect('/admin/'));
    app.get('/admin/', checkAdminOrigin, sendAdminPage);
    app.get('/admin/auth-complete', checkAdminOrigin, sendAuthCompletePage);
    app.get('/admin/auth-complete.js', checkAdminOrigin, sendAuthCompleteScript);
    app.get('/admin/app.js', checkAdminOrigin, requireAdminSession, sendAdminScript);
    app.get('/admin/login.js', checkAdminOrigin, sendLoginScript);
    app.get('/admin/style.css', checkAdminOrigin, sendAdminStyles);
    app.get('/admin/logo.png', (req, res) => res.sendFile(path.join(__dirname, '..', 'libs', 'pixelit-logo.png')));
    app.post('/api/telegram/webhook', telegramWebhookLimiter, telegramWebhook);
    app.post('/api/reports', reportLimiter, createReport);

    // Login is limited before origin/session checks, so rejected attempts count too.
    app.post('/api/admin/login', adminLoginLimiter, checkAdminOrigin, login);
    app.get('/api/admin/github/login', adminLoginLimiter, checkAdminOrigin, githubLogin);
    app.get('/api/admin/github/callback', adminLoginLimiter, checkAdminOrigin, githubCallback);
    app.use('/api/admin', checkAdminOrigin, requireAdminSession, recordRejectedAction);
    app.get('/api/admin/me', adminReadLimiter, (req, res) => res.json({ role: req.admin.role, login: req.admin.login || 'Administrator', id: req.admin.id || null }));
    app.get('/api/admin/telegram', adminReadLimiter, telegramStatus);
    app.post('/api/admin/telegram/link', adminActionLimiter, requireTelegramAccount, telegramLink);
    app.post('/api/admin/telegram/disconnect', adminActionLimiter, requireTelegramAccount, telegramDisconnect);
    app.get('/api/admin/audit/moderation', adminReadLimiter, (req, res, next) => getAudit(req, res, next, 'moderation'));
    app.get('/api/admin/audit/flow', adminReadLimiter, (req, res, next) => getAudit(req, res, next, 'flow'));
    app.get('/api/admin/audit/admin', adminReadLimiter, requireOwner, (req, res, next) => getAudit(req, res, next, 'admin'));
    app.get('/api/admin/backup', adminReadLimiter, requireOwner, downloadBackup);
    app.post('/api/admin/restore', adminActionLimiter, requireOwner, uploadBackup);
    app.get('/api/admin/moderators', adminReadLimiter, requireOwner, getModerators);
    app.post('/api/admin/moderators', adminActionLimiter, requireOwner, updateModerator);
    app.get('/api/admin/icons', adminReadLimiter, getIconPreviews);
    app.get('/api/admin/icons/:id', adminReadLimiter, getIconPreview);
    app.get('/api/admin/reports', adminReadLimiter, getReports);
    app.get('/api/admin/statistics/flows', adminReadLimiter, (req, res, next) => getFlowStatistics(req, res, next, false));
    app.get('/api/admin/statistics/flow-ratings', adminReadLimiter, (req, res, next) => getFlowStatistics(req, res, next, true));
    app.get('/api/admin/statistics/icons', adminReadLimiter, getIconDownloads);
    app.get('/api/admin/statistics/icon-ratings', adminReadLimiter, getIconRatingStatistics);
    app.get('/api/admin/statistics', adminReadLimiter, getStatistics);
    app.post('/api/admin/logout', adminActionLimiter, logout);
    app.post('/api/admin/reports/:id/:action', adminActionLimiter, decideReport);
    return telegram;
}

module.exports = registerModerationRoutes;
