const { readCompleteExport } = require('../libs/completeFlow');
const asyncRoute = require('../libs/asyncRoute');
const log = require('../libs/logger');
const repo = require('../libs/flowRepo');
const bitmapRepo = require('../libs/pixelItRepo');
const { importHomeAssistant, deriveAutomationExample, resolvePortableAlertIcon, withHomeAssistantPreview } = require('../libs/homeAssistantFlow');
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

async function readFlowSource(body) {
    const { nodeRed, homeAssistant, screen, duration } = body;
    if ([nodeRed, homeAssistant, screen].filter(value => value !== undefined).length !== 1) {
        return { error: 'Submit one source per flow.' };
    }
    if (body.complete === true) {
        if (screen !== undefined || (body.exampleScreen !== undefined && !validScreen(body.exampleScreen))) {
            return { error: 'Use a Node-RED or Home Assistant export and an optional valid PixelIt example screen.' };
        }
        let prepared;
        try {
            prepared = readCompleteExport(nodeRed, homeAssistant);
        } catch (error) {
            return { error: error.message };
        }
        const { confirmation, document, ...recipe } = prepared;
        let derived = null;
        if (body.exampleScreen === undefined) {
            try {
                derived = nodeRed === undefined ? deriveAutomationExample(document) : importNodeRed(document);
            } catch {
                // Native flows can contain types and settings outside the portable preview format.
            }
        }
        if (derived?.icon) derived = await resolvePortableAlertIcon(derived, bitmapRepo.getBMPByID);
        const example = body.exampleScreen ?? (validScreen(derived?.screen) ? derived.screen : null);
        return {
            confirmation,
            content: {
                screen: example,
                duration: 0,
                recipe: { ...recipe, kind: 'complete', ...(!example && derived?.recipe?.preview ? { preview: derived.recipe.preview } : {}) },
            },
        };
    }
    let content = homeAssistant !== undefined ? importHomeAssistant(homeAssistant)
        : nodeRed !== undefined ? importNodeRed(nodeRed)
            : { screen, duration: duration ?? 0, recipe: null };
    if (content?.icon) {
        content = await resolvePortableAlertIcon(content, bitmapRepo.getBMPByID);
        if (!content) return { error: 'That Gallery icon is unavailable or exceeds the portable screen limits.' };
    }
    if (!content || (!content.recipe?.platform && !validScreen(content.screen))
        || !Number.isInteger(content.duration) || content.duration < 0 || content.duration > 86400) {
        return {
            error: homeAssistant !== undefined
                ? 'Use a supported PixelIt screen or alert action, or a complete Home Assistant automation with top-level triggers and actions.'
                : 'Use a supported PixelIt screen or manual Node-RED text alert.',
        };
    }
    if (body.exampleScreen !== undefined && (!content.recipe || !validScreen(body.exampleScreen))) {
        return { error: 'Only native flows accept a separate PixelIt example screen.' };
    }
    return { content: body.exampleScreen ? { ...content, previewScreen: body.exampleScreen } : content };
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
        const result = await repo.list({ search, sort, offset, uuid, type, complete: req.query.complete === '1', motion: motion ? Number(motion === 'animated') : null });
        res.json({ ...result, flows: result.flows.map(withHomeAssistantPreview) });
    }));

    app.get('/api/flows/:id/export', asyncRoute(async (req, res) => {
        const id = Number(req.params.id);
        const recipe = validId(id) ? await repo.completeExport(id) : null;
        if (!recipe) return res.status(404).json({ error: 'Flow export unavailable.' });
        if (req.method === 'GET') {
            res.once('finish', async function countExport() {
                if (res.statusCode !== 200) {
                    return;
                }
                try {
                    await repo.recordFlowDownload(id);
                } catch {
                    log.error('Flow export counter failed for flow {flowId}.', { flowId: id });
                }
            });
        }
        res.set('Cache-Control', 'no-store').json(recipe);
    }));

    app.post('/api/flows/preview', asyncRoute(async (req, res) => {
        const { content, confirmation, error } = await readFlowSource(req.body || {});
        if (error) return res.status(400).json({ error });
        if (confirmation) {
            const { source, ...recipe } = content.recipe;
            return res.set('Cache-Control', 'no-store').json({
                flow: content.screen || recipe.preview ? { screen: content.screen, recipe } : null,
                prepared: { source, platform: recipe.platform, confirmation },
            });
        }
        if (content.previewScreen) {
            return res.set('Cache-Control', 'no-store').json({ flow: { screen: content.previewScreen } });
        }
        const preview = content.recipe?.platform === 'home-assistant'
            ? (content.recipe.preview ? { recipe: { platform: 'home-assistant', preview: content.recipe.preview } } : null)
            : { screen: content.screen };
        const native = req.body?.includePreviewOptions === true && Boolean(content.recipe);
        res.set('Cache-Control', 'no-store').json({ flow: preview, ...(native ? { native: true } : {}) });
    }));

    app.post('/api/flows', saveBitmapLimiter, asyncRoute(async (req, res) => {
        const { name: rawName, description: rawDescription, author: rawAuthor } = req.body || {};
        const name = field(rawName, 64);
        const description = field(rawDescription, 240);
        const author = field(rawAuthor, 64);
        if (!name || !description || !author) {
            return res.status(400).json({ error: 'Enter a name, author and description within the stated limits.' });
        }
        const { content, confirmation, error } = await readFlowSource(req.body || {});
        if (error) return res.status(400).json({ error });
        if (confirmation && req.body.confirmation !== confirmation) {
            return res.status(400).json({ error: 'Review and confirm the prepared flow before publishing.' });
        }
        const id = await repo.submit({
            ...content, name, description, author,
            animated: content.animated ?? animatedScreen(content.screen ?? {}),
        });
        log.info('Flow {flowId} published.', { flowId: id });
        res.status(201).json({ id, status: 'published' });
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
        const result = await repo.reviewQueue(Number(req.query.hidden === '1'), after);
        if (req.query.includeCounts === '1') {
            result.counts = await repo.reviewCounts();
        }
        res.set('Cache-Control', 'no-store').json(result);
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
