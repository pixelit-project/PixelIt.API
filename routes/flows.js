const asyncRoute = require('../libs/asyncRoute');
const log = require('../libs/logger');
const repo = require('../libs/flowRepo');
const bitmapRepo = require('../libs/pixelItRepo');
const { importHomeAssistant, resolvePortableAlertIcon, withHomeAssistantPreview } = require('../libs/homeAssistantFlow');
const { validScreen, importNodeRed, animatedScreen } = require('../libs/flowValidation');
const { reportLimiter, saveBitmapLimiter, ratingWriteLimiter, adminReadLimiter, adminActionLimiter } = require('../libs/rateLimit');

const uuidPattern = /^[a-f0-9]{40}$/i;

function field(value, maximum) {
    return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maximum
        ? value.trim() : null;
}

function validId(id) {
    return Number.isInteger(id) && id > 0 && id <= 4294967295;
}

function registerFlowRoutes(app) {
    app.get('/api/flows', asyncRoute(async (req, res) => {
        const uuid = req.get('X-PixelIt-Rating-UUID') ?? null;
        const search = req.query.search ?? '';
        const sort = req.query.sort ?? '';
        const offset = Number(req.query.offset ?? 0);
        const motion = req.query.motion ?? '';
        const type = req.query.type ?? '';
        if ((uuid !== null && !uuidPattern.test(uuid))
            || typeof search !== 'string' || search.length > 64 || typeof sort !== 'string'
            || !['', 'animated', 'static'].includes(motion)
            || !['', 'universal', 'node-red', 'home-assistant'].includes(type)
            || !Number.isInteger(offset) || offset < 0 || offset > 1000000) {
            return res.status(400).json({ error: 'Invalid gallery filters.' });
        }
        res.set('Cache-Control', 'no-store');
        const result = await repo.list({ search, sort, offset, uuid, type, motion: motion ? Number(motion === 'animated') : null });
        res.json({ ...result, flows: result.flows.map(withHomeAssistantPreview) });
    }));

    app.post('/api/flows', saveBitmapLimiter, asyncRoute(async (req, res) => {
        const { nodeRed, homeAssistant, name: rawName, description: rawDescription, author: rawAuthor } = req.body || {};
        const name = field(rawName, 64);
        const description = field(rawDescription, 240);
        const author = field(rawAuthor, 64);
        if (!name || !description || !author) {
            return res.status(400).json({ error: 'Enter a name, author and description within the stated limits.' });
        }
        if (homeAssistant !== undefined && (nodeRed !== undefined || req.body.screen !== undefined)) {
            return res.status(400).json({ error: 'Submit one source per flow.' });
        }
        let content = homeAssistant !== undefined ? importHomeAssistant(homeAssistant)
            : nodeRed !== undefined ? importNodeRed(nodeRed)
                : { screen: req.body?.screen, duration: req.body?.duration ?? 0, recipe: null };
        if (content?.icon) {
            content = await resolvePortableAlertIcon(content, bitmapRepo.getBMPByID);
            if (!content) return res.status(400).json({ error: 'That Gallery icon is unavailable or exceeds the portable screen limits.' });
        }
        if (!content || (!content.recipe?.platform && !validScreen(content.screen))
            || !Number.isInteger(content.duration) || content.duration < 0 || content.duration > 86400) {
            const error = homeAssistant !== undefined
                ? 'Use a supported PixelIt screen or alert action, or a complete Home Assistant automation with top-level triggers and actions.'
                : 'Use a supported PixelIt screen or manual Node-RED text alert.';
            return res.status(400).json({ error });
        }
        const status = content.recipe ? 'pending' : 'published';
        const id = await repo.submit({
            ...content, name, description, author, status,
            animated: content.animated ?? animatedScreen(content.screen),
        });
        log.info('Flow {flowId} submitted with status {flowStatus}.', { flowId: id, flowStatus: status });
        res.status(201).json({ id, status });
    }));

    app.post('/api/flows/:id/rating', ratingWriteLimiter, asyncRoute(async (req, res) => {
        const id = Number(req.params.id);
        const uuid = req.get('X-PixelIt-Rating-UUID');
        const stars = req.body?.stars;
        if (!validId(id) || !uuidPattern.test(uuid) || !Number.isInteger(stars) || stars < 1 || stars > 5) {
            return res.status(400).json({ error: 'Invalid rating.' });
        }
        const rating = await repo.rate(id, uuid, stars);
        if (!rating) return res.status(404).json({ error: 'Flow unavailable.' });
        res.set('Cache-Control', 'no-store').json(rating);
    }));

    app.post('/api/flows/:id/report', reportLimiter, asyncRoute(async (req, res) => {
        const id = Number(req.params.id);
        const reason = field(req.body?.reason, 1000);
        if (!validId(id) || !reason) return res.status(400).json({ error: 'Invalid report.' });
        if (!await repo.report(id, reason)) return res.status(404).json({ error: 'Flow unavailable.' });
        log.info('Report accepted for flow {flowId}.', { flowId: id });
        res.status(204).end();
    }));
}

function registerFlowAdminRoutes(app) {
    app.get('/api/admin/flows', adminReadLimiter, asyncRoute(async (req, res) => {
        const after = Number(req.query.after ?? 0);
        if (after !== 0 && !validId(after)) return res.status(400).json({ error: 'Invalid cursor.' });
        res.set('Cache-Control', 'no-store').json(await repo.reviewQueue(Number(req.query.hidden === '1'), after));
    }));
    app.post('/api/admin/flows/:id/:decision', adminActionLimiter, asyncRoute(async (req, res) => {
        const id = Number(req.params.id);
        const { decision } = req.params;
        if (!validId(id) || !['publish', 'block', 'dismiss', 'reject', 'restore'].includes(decision)) {
            return res.status(400).json({ error: 'Invalid decision.' });
        }
        if (!await repo.review(id, decision, req.admin.actor || req.admin.login || 'Administrator')) {
            return res.status(409).json({ error: 'Flow status changed.' });
        }
        log.info('Moderation decision {decision} applied to flow {flowId}.', { decision, flowId: id });
        res.status(204).end();
    }));
}

module.exports = { registerFlowRoutes, registerFlowAdminRoutes };
