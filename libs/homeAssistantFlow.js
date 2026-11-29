const yaml = require('js-yaml');

const display = 'light.pixelit';
const entityPattern = /^light\.[a-z0-9_]+$/;
const hexColor = /^#[a-f0-9]{6}$/i;
const includesTemplate = /{{|{%|{#/;

function fields(value, allowed) {
    return value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).every(key => allowed.includes(key));
}

function validateTree(value, depth, seen, budget) {
    if (depth > 16 || --budget.remaining < 0) return false;
    if (value === null || ['string', 'boolean'].includes(typeof value)) return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    return Object.entries(value).every(([key, child]) =>
        !['__proto__', 'constructor', 'prototype'].includes(key)
        && validateTree(child, depth + 1, seen, budget));
}

function name(value, limit = 64) {
    return typeof value === 'string' && value.trim().length > 0
        && value.length <= limit && !includesTemplate.test(value);
}

function inRange(value, low, high) {
    return Number.isInteger(value) && value >= low && value <= high;
}

function expression(value) {
    return typeof value === 'string' && value.trim().match(/^{{\s*([^{}]+?)\s*}}$/s)?.[1];
}

function safeConditionTemplate(value) {
    const body = expression(value);
    return Boolean(body && body.split(/\s+and\s+/).every(clause => {
        const time = clause.match(/^now\(\)\.(month|day|hour|minute|second)\s*(==|<=|>=|<|>)\s*(\d{1,2})$/);
        if (time) {
            const bounds = { month: [1, 12], day: [1, 31], hour: [0, 23], minute: [0, 59], second: [0, 59] };
            return inRange(Number(time[3]), ...bounds[time[1]]);
        }
        const repeat = clause.match(/^repeat\.index\s*<=\s*(\d{1,2})$/);
        return Boolean(repeat && inRange(Number(repeat[1]), 1, 60));
    }));
}

function safeColor(value) {
    if (typeof value !== 'string') return false;
    if (hexColor.test(value)) return true;
    const list = expression(value)?.match(/^\[([^\]]+)\]\s*\|\s*random$/)?.[1];
    return Boolean(list && list.split(',').every(color => /^\s*(['"])#[a-f0-9]{6}\1\s*$/i.test(color)));
}

function safeMessage(value) {
    if (!name(value, 255)) {
        const body = expression(value);
        return Boolean(body && /^(['"])%02d\1\s*\|\s*format\(\s*60\s*-\s*now\(\)\.second\s*\)$/.test(body));
    }
    return true;
}

function validDelay(delay) {
    return fields(delay, ['seconds']) && inRange(delay.seconds, 1, 3600);
}

function conditionList(conditions, state) {
    return Array.isArray(conditions) && conditions.length <= 16 && conditions.every(condition => {
        if (condition?.condition === 'template') {
            return fields(condition, ['condition', 'value_template']) && safeConditionTemplate(condition.value_template);
        }
        if (condition?.condition === 'state') {
            return fields(condition, ['condition', 'entity_id', 'state'])
                && ['on', 'off'].includes(condition.state) && replaceDisplay(condition, state);
        }
        return fields(condition, ['condition', 'id']) && condition.condition === 'trigger'
            && name(condition.id) && state.triggers.has(condition.id);
    });
}

function replaceDisplay(target, state) {
    const id = target?.entity_id;
    if (typeof id !== 'string' || !entityPattern.test(id) || (state.entity && id !== state.entity)) return false;
    state.entity = id;
    target.entity_id = display;
    return true;
}

function sequence(actions, state, nesting = 0, inRepeat = false) {
    if (!Array.isArray(actions) || !actions.length || actions.length > 24 || nesting > 4) return false;
    return actions.every(action => {
        if (fields(action, ['delay', 'note']) && validDelay(action.delay)) {
            return saveNote(action, state);
        }
        if (fields(action, ['repeat', 'note']) && fields(action.repeat, ['while', 'sequence'])) {
            const repeat = action.repeat;
            state.repeats = true;
            return !inRepeat && Array.isArray(repeat.sequence) && conditionList(repeat.while, state)
                && repeat.while.some(condition => condition.condition === 'template'
                    && /(?:^|\s+and\s+)repeat\.index\s*<=\s*(?:[1-9]|[1-5]\d|60)$/.test(expression(condition.value_template) || ''))
                && validDelay(repeat.sequence.at(-1)?.delay)
                && sequence(repeat.sequence, state, nesting + 1, true) && saveNote(action, state);
        }
        if (fields(action, ['choose', 'default']) && Array.isArray(action.choose) && action.choose.length
            && action.choose.length <= 8) {
            return action.choose.every(option => branch(option, state, nesting + 1, inRepeat))
                && (action.default === undefined || sequence(action.default, state, nesting + 1, inRepeat));
        }
        const data = action?.data;
        if (!fields(action, ['action', 'target', 'data']) || action.action !== 'pixelit.show_alert'
            || !fields(action.target, ['entity_id']) || !fields(data, ['message', 'duration', 'color', 'scroll'])
            || !safeMessage(data.message) || !inRange(data.duration, 1, 86400)
            || (data.color !== undefined && !safeColor(data.color))
            || (data.scroll !== undefined && !['auto', 'off', 'always'].includes(data.scroll))
            || !replaceDisplay(action.target, state)) return false;
        state.alerts++;
        return true;
    });
}

function saveNote(node, state) {
    if (node.note === undefined) return true;
    if (!name(node.note, 1000)) return false;
    state.notes.push(node.note);
    delete node.note;
    return true;
}

function branch(option, state, nesting, inRepeat) {
    if (!fields(option, ['conditions', 'sequence', 'alias', 'note'])
        || (option.alias !== undefined && !name(option.alias))
        || (option.note !== undefined && !name(option.note, 1000))
        || !conditionList(option.conditions, state) || !sequence(option.sequence, state, nesting, inRepeat)) return false;
    return saveNote(option, state);
}

function automation(document, state) {
    if (!fields(document, ['alias', 'description', 'triggers', 'trigger', 'conditions', 'condition', 'actions', 'action', 'mode'])
        || (document.alias !== undefined && !name(document.alias))
        || (document.description !== undefined && document.description !== '' && !name(document.description, 1000))
        || (document.mode !== undefined && document.mode !== 'single')) return false;
    const triggers = document.triggers ?? document.trigger;
    if (!Array.isArray(triggers) || !triggers.length || triggers.length > 8
        || !triggers.every(trigger => {
            if (!fields(trigger, ['trigger', 'platform', 'at', 'id'])
                || (trigger.trigger ?? trigger.platform) !== 'time'
                || typeof trigger.at !== 'string'
                || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(trigger.at)
                || (trigger.id !== undefined && !name(trigger.id))) return false;
            if (trigger.id) state.triggers.add(trigger.id);
            return true;
        })) return false;
    return conditionList(document.conditions ?? document.condition ?? [], state)
        && sequence(document.actions ?? document.action, state);
}

function importHomeAssistant(source) {
    if (typeof source !== 'string' || Buffer.byteLength(source) > 65536) return null;
    let document;
    try {
        document = yaml.load(source, { schema: yaml.JSON_SCHEMA });
    } catch {
        return null;
    }
    if (!validateTree(document, 0, new WeakSet(), { remaining: 1200 })) return null;
    const state = { entity: null, alerts: 0, repeats: false, triggers: new Set(), notes: [] };
    const isBranch = Array.isArray(document?.sequence) && Array.isArray(document?.conditions);
    if (isBranch) {
        // The parent automation supplies the named triggers referenced by a choose branch.
        document.conditions.forEach(condition => {
            if (condition?.condition === 'trigger' && name(condition.id)) state.triggers.add(condition.id);
        });
    }
    const valid = isBranch ? branch(document, state, 0) : automation(document, state);
    if (!valid || !state.alerts) return null;
    const comment = state.notes.flatMap(note => note.trim().split(/\r?\n/))
        .map(line => '# ' + line + '\n').join('');
    const exported = yaml.dump(document, { schema: yaml.JSON_SCHEMA, noRefs: true, lineWidth: 96 });
    return {
        screen: {},
        duration: 0,
        animated: state.repeats,
        recipe: { platform: 'home-assistant', kind: isBranch ? 'choose' : 'automation', yaml: comment + exported },
    };
}

module.exports = { importHomeAssistant };
