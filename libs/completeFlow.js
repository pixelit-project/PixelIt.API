const { createHash } = require('node:crypto');
const yaml = require('js-yaml');

const maxBytes = 65536;
const secretFields = /^(?:credentials|password|passwd|token|access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|authorization)$/i;

function sanitize(value, budget, depth = 0) {
    if (--budget.remaining < 0 || depth > 32) throw new Error('Flow is too complex.');
    if (value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value)) return value;
    if (!value || typeof value !== 'object' || budget.seen.has(value)) throw new Error('Unsupported flow value or YAML alias.');
    budget.seen.add(value);
    if (Array.isArray(value)) return value.map(item => sanitize(item, budget, depth + 1));
    return Object.fromEntries(Object.entries(value)
        .filter(([key]) => !secretFields.test(key))
        .map(([key, child]) => {
            if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsupported flow key.');
            return [key, sanitize(child, budget, depth + 1)];
        }));
}

function nodeRedExport(nodes) {
    if (!Array.isArray(nodes) || !nodes.length || Buffer.byteLength(JSON.stringify(nodes)) > maxBytes) {
        throw new Error('Use a Node-RED JSON export of up to 64 KB.');
    }
    const ids = new Set();
    for (const node of nodes) {
        if (typeof node?.id !== 'string' || !node.id || typeof node.type !== 'string' || !node.type || ids.has(node.id)) {
            throw new Error('Each Node-RED node needs a unique ID and a type.');
        }
        ids.add(node.id);
        if (node.type === 'Core') {
            node.ip = '';
            node.uuid = '';
            node.masterTopic = 'pixelit';
        }
        if (node.type === 'http request' && typeof node.url === 'string' && /^https?:\/\/[^/]+\/api\/screen(?:[?#].*)?$/i.test(node.url)) {
            node.url = 'http://pixelit.local/api/screen';
        }
    }
    return JSON.stringify(nodes, null, 2);
}

function replacePixelItTargets(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof (value.action ?? value.service) === 'string' && /^pixelit\./.test(value.action ?? value.service)) {
        delete value.entity_id;
        if (value.data && typeof value.data === 'object') delete value.data.entity_id;
        value.target = { entity_id: 'light.pixelit' };
    }
    Object.values(value).forEach(replacePixelItTargets);
}

function homeAssistantExport(document) {
    const triggers = document?.triggers ?? document?.trigger;
    const actions = document?.actions ?? document?.action;
    const isBlock = block => block && typeof block === 'object'
        && (Array.isArray(block) ? block.every(item => item && typeof item === 'object' && !Array.isArray(item)) : true);
    if (!isBlock(triggers) || !isBlock(actions)) {
        throw new Error('Use a complete Home Assistant automation with top-level triggers and actions.');
    }
    delete document.id;
    replacePixelItTargets(document);
    return yaml.dump(document, { schema: yaml.JSON_SCHEMA, noRefs: true, lineWidth: 96 });
}

function parseAutomation(source) {
    try {
        return yaml.load(source, { schema: yaml.JSON_SCHEMA });
    } catch {
        throw new Error('Check the Home Assistant YAML or JSON syntax.');
    }
}

function readCompleteExport(nodeRed, homeAssistant) {
    const platform = nodeRed === undefined ? 'home-assistant' : 'node-red';
    if (platform === 'home-assistant' && (typeof homeAssistant !== 'string' || Buffer.byteLength(homeAssistant) > maxBytes)) {
        throw new Error('Use a Home Assistant YAML or JSON automation of up to 64 KB.');
    }
    const document = platform === 'node-red' ? nodeRed : parseAutomation(homeAssistant);
    const sanitized = sanitize(document, { remaining: 12000, seen: new WeakSet() });
    const source = platform === 'node-red' ? nodeRedExport(sanitized) : homeAssistantExport(sanitized);
    if (Buffer.byteLength(source) > maxBytes) throw new Error('The prepared export exceeds 64 KB.');
    const confirmation = createHash('sha256').update(source).digest('hex');
    return { platform, version: 1, source, confirmation, document: sanitized };
}

module.exports = { readCompleteExport };
