const yaml = require('js-yaml');
const { validScreen } = require('./flowValidation');
const { parseFlowTemplate, templateIconValues, templateSample } = require('./flowTemplates');

const display = 'light.pixelit';
const entityPattern = /^light\.[a-z0-9_]+$/;
const hexColor = /^#[a-f0-9]{6}$/i;
const includesTemplate = /{{|{%|{#/;
const screenTransitions = new Set([
    'none', 'random', 'fade', 'colored_bar_wipe', 'coloredBarWipe', 'zigzag_wipe', 'zigzagWipe',
    'curtain', 'pixel_dissolve', 'pixelDissolve', 'slide', 'blinds', 'crt', 'glitch', 'vertical_slide', 'verticalSlide',
]);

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
    return typeof value === 'string' ? value.trim().match(/^{{\s*([^{}]+?)\s*}}$/s)?.[1] : undefined;
}

function safeConditionTemplate(value, allowRepeat = true) {
    const body = expression(value);
    return Boolean(body && body.split(/\s+and\s+/).every(clause => {
        const time = clause.match(/^now\(\)\.(month|day|hour|minute|second)\s*(==|<=|>=|<|>)\s*(\d{1,2})$/);
        if (time) {
            const bounds = { month: [1, 12], day: [1, 31], hour: [0, 23], minute: [0, 59], second: [0, 59] };
            return inRange(Number(time[3]), ...bounds[time[1]]);
        }
        const repeat = clause.match(/^repeat\.index\s*<=\s*(\d{1,2})$/);
        return Boolean(allowRepeat && repeat && inRange(Number(repeat[1]), 1, 60));
    }));
}

function safeColor(value) {
    if (typeof value !== 'string') return false;
    if (hexColor.test(value) || parseFlowTemplate(value)) return true;
    const list = expression(value)?.match(/^\[([^\]]+)\]\s*\|\s*random$/)?.[1];
    return Boolean(list && list.split(',').every(color => /^\s*(['"])#[a-f0-9]{6}\1\s*$/i.test(color)));
}

function dayChoice(value) {
    const body = expression(value);
    const match = body && body.replace(/\s+/g, '').match(/^(.+)if\((\d{1,2})-now\(\)\.day\)>0else(.+)$/);
    if (!match || !inRange(Number(match[2]), 1, 31)) return null;
    return { before: match[1], day: match[2], after: match[3] };
}

function daysRemainingMessage(value) {
    const choice = dayChoice(value);
    return Boolean(choice && choice.before === `(${choice.day}-now().day)`
        && /^(['"])[a-z0-9_.-]{1,24}\1$/i.test(choice.after));
}

function iconIds(value) {
    if (inRange(value, 1, 2147483647)) return [value];
    const choice = dayChoice(value);
    if (choice && [choice.before, choice.after].every(id => /^\d{1,10}$/.test(id)
        && inRange(Number(id), 1, 2147483647))) return [...new Set([Number(choice.before), Number(choice.after)])];

    if (typeof value !== 'string' || value.length > 4096) return [];
    // Recognize a literal state-to-icon map. Never evaluate the template or resolve a Home Assistant entity.
    const map = value.trim().match(/^{{\s*\(\s*{([^{}]+)}\s*\)\.get\(\s*states\(\s*(['"])(?:weather|sensor|input_select)\.[a-z0-9_]+\2\s*,?\s*\)\s*,\s*(\d{1,10})\s*,?\s*\)\s*}}$/s);
    if (!map) return [];
    const ids = [Number(map[3])];
    const entries = map[1].trim().replace(/,$/, '').split(',');
    if (entries.length > 32) return [];
    for (const entry of entries) {
        const pair = entry.trim().match(/^(['"])[a-z0-9_. -]{1,64}\1\s*:\s*(\d{1,10})$/i);
        if (!pair) return [];
        ids.push(Number(pair[2]));
    }
    return ids.every(id => inRange(id, 1, 2147483647)) ? [...new Set(ids)] : [];
}

function temperatureMessage(value) {
    return Boolean(expression(value)?.match(/^states\(\s*(['"])sensor\.[a-z0-9_]+\1\s*,?\s*\)\s*~\s*(['"])°(?:[CF])?\2$/));
}

function weatherWindAttribute(source) {
    return /^state_attr\(\s*(['"])weather\.[a-z0-9_]+\1\s*,\s*(['"])wind_(?:speed|gust_speed)\2\s*,?\s*\)$/.test(source);
}

function numericReading(source) {
    return /^states\(\s*(['"])sensor\.[a-z0-9_]+\1\s*,?\s*\)$/.test(source) || weatherWindAttribute(source);
}

function speedMessageUnit(value) {
    const match = expression(value)?.match(/^\(\s*(.+?)\s*(?:\|\s*float(?:\(\s*0\s*\))?\s*)?(?:\|\s*round\(\s*0\s*\)\s*)?\|\s*int(?:\(\s*0\s*\))?\s*\)\s*~\s*(['"])(kmh|km\/h)\2$/s);
    return match && numericReading(match[1]) ? match[3] : null;
}

function numericSensorCondition(value) {
    const source = expression(value)?.match(/^is_number\(\s*(.+?)\s*\)$/s)?.[1];
    return source !== undefined && numericReading(source);
}

function safeMessage(value) {
    if (name(value, 255)) return true;
    if (typeof value !== 'string' || value.length > 4096) return false;
    return Boolean(parseFlowTemplate(value)) || temperatureMessage(value);
}

function safeIcon(value) {
    if (iconIds(value).length) return true;
    const parts = parseFlowTemplate(value);
    const candidates = parts && templateIconValues(parts);
    return Boolean(candidates && candidates.every(id => inRange(id, 1, 2147483647)));
}

function safeVisibility(value) {
    return value === undefined || typeof value === 'boolean' || safeConditionTemplate(value, false)
        || numericSensorCondition(value) || Boolean(parseFlowTemplate(value));
}

function screenAction(action, state, isAlert) {
    if (!fields(action, ['action', 'target', 'data', 'alias', 'note'])
        || (action.alias !== undefined && !name(action.alias))) return false;
    const data = action.data;
    if (data?.screen !== undefined) {
        return fields(data, ['screen', 'duration', ...(isAlert ? [] : ['name', 'show'])])
            && (isAlert || name(data.name))
            && validScreen(data.screen)
            && !includesTemplate.test(JSON.stringify(data.screen))
            && (data.duration === undefined || inRange(data.duration, 1, 86400))
            && safeVisibility(data.show)
            && actionTarget(action, state);
    }
    if (!fields(data, [
        'duration', 'transition', 'message', 'color', 'icon', 'icon_animation_delay', 'icon_limit_loops',
        'scroll', ...(isAlert ? [] : ['name', 'show']),
    ]) || (!isAlert && !name(data.name))
        || (data.message === undefined && data.icon === undefined)
        || (data.message !== undefined && !safeMessage(data.message))
        || (data.duration !== undefined && !inRange(data.duration, 1, 86400))
        || (data.transition !== undefined && !screenTransitions.has(data.transition))
        || (data.color !== undefined && !safeColor(data.color))
        || (data.icon !== undefined && !safeIcon(data.icon))
        || (data.icon_animation_delay !== undefined && !inRange(data.icon_animation_delay, 10, 60000))
        || (data.icon_limit_loops !== undefined && !inRange(data.icon_limit_loops, 0, 2147483647))
        || (data.scroll !== undefined && !['auto', 'off', 'always'].includes(data.scroll))
        || !safeVisibility(data.show)) return false;
    return actionTarget(action, state);
}

function actionTarget(action, state) {
    if (!fields(action.target, ['entity_id'])) return false;
    if (expression(action.target.entity_id) === 'pixelit_display') action.target.entity_id = display;
    return replaceDisplay(action.target, state) && saveNote(action, state);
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
        || (document.mode !== undefined && document.mode !== 'single')
        || [['trigger', 'triggers'], ['condition', 'conditions'], ['action', 'actions']]
            .some(([singular, plural]) => Object.hasOwn(document, singular) && Object.hasOwn(document, plural))) return false;
    const triggers = document.triggers ?? document.trigger;
    if (!Array.isArray(triggers) || !triggers.length || triggers.length > 8
        || !triggers.every(trigger => {
            if (!fields(trigger, ['trigger', 'platform', 'at', 'id'])
                || (Object.hasOwn(trigger, 'trigger') && Object.hasOwn(trigger, 'platform'))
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

function screenExample(data) {
    if (data.screen) return { screen: data.screen };
    const example = {};
    if (data.message !== undefined) {
        const template = expression(data.message);
        let textString = data.message;
        if (includesTemplate.test(data.message)) {
            const speedUnit = speedMessageUnit(data.message);
            if (speedUnit) textString = '18' + speedUnit;
            else if (temperatureMessage(data.message)) textString = '21' + expression(data.message).match(/°[CF]?/)[0];
            else if (daysRemainingMessage(data.message)) textString = '5';
            else if (template?.includes("now().day") && template.includes('%02d:%02d')) textString = '02:15';
            else {
                const parts = parseFlowTemplate(data.message);
                textString = parts ? templateSample(parts) : '42';
            }
        }
        example.text = {
            textString,
            hexColor: data.color?.match(/#[a-f0-9]{6}/i)?.[0] ?? '#FFFFFF',
            scrollText: { auto: 'auto', always: true, off: false }[data.scroll ?? 'auto'],
            centerText: true,
            position: { x: 0, y: 1 },
        };
    }
    if (data.icon !== undefined) {
        let candidates = iconIds(data.icon);
        if (!candidates.length) {
            const parts = parseFlowTemplate(data.icon);
            if (parts) candidates = templateIconValues(parts) || [];
        }
        if (candidates.length) example.iconId = candidates[0];
        else example.iconRequested = true;
        if (candidates.length > 1) example.iconIds = candidates;
        example.iconAnimationDelay = data.icon_animation_delay ?? 100;
        example.iconLimitLoops = data.icon_limit_loops ?? 0;
    }
    return example;
}

function portableAlert(data) {
    if ([data.message, data.color, data.icon].some(value => typeof value === 'string' && includesTemplate.test(value))) return null;
    if (data.screen) return { screen: data.screen, duration: data.duration ?? 10, recipe: null };
    const { text, iconId, iconAnimationDelay, iconLimitLoops } = screenExample(data);
    const screen = text ? { text } : {};
    if (data.transition !== undefined) {
        const animation = data.transition.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
        screen.switchAnimation = animation === 'none' ? { aktiv: false } : { aktiv: true, animation };
        if (animation === 'zigzagWipe') screen.switchAnimation.hexColor = data.color ?? '#FFFFFF';
    }
    return {
        screen,
        duration: data.duration ?? 10,
        recipe: null,
        ...(iconId === undefined ? {} : { icon: { id: iconId, animationDelay: iconAnimationDelay, limitLoops: iconLimitLoops } }),
    };
}

async function resolvePortableAlertIcon(content, getBitmap) {
    const { icon, screen, ...flow } = content;
    if (!icon) return content;
    const item = await getBitmap(icon.id);
    const width = Number(item?.sizeX);
    const pixels = item?.rgB565Array;
    if (![8, 32].includes(width) || Number(item.sizeY) !== 8 || typeof pixels !== 'string' || pixels.length > 12288) return null;

    let frames;
    try {
        frames = JSON.parse(`[${pixels.trim().replace(/,$/, '')}]`);
    } catch {
        return null;
    }
    if (frames.length * width * 8 > 1792) return null;
    const bitmap = { position: { x: 0, y: 0 }, size: { width, height: 8 } };
    const embedded = frames.length === 1
        ? { bitmap: { ...bitmap, data: frames[0] } }
        : { bitmapAnimation: { ...bitmap, data: frames, animationDelay: icon.animationDelay, limitLoops: icon.limitLoops } };
    const withIcon = { ...screen, ...embedded };
    if (screen.text) withIcon.text = { ...screen.text, position: { x: width + 1, y: 1 } };
    return validScreen(withIcon) ? { ...flow, screen: withIcon } : null;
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
    const isAlert = document?.action === 'pixelit.show_alert';
    const isScreenAction = document?.action === 'pixelit.set_screen' || isAlert;
    const valid = isScreenAction ? screenAction(document, state, isAlert) : automation(document, state) && state.alerts;
    if (!valid) return null;
    if (isAlert) {
        const portable = portableAlert(document.data);
        if (portable) return portable;
    }
    const comment = state.notes.flatMap(note => note.trim().split(/\r?\n/))
        .map(line => '# ' + line + '\n').join('');
    const exported = yaml.dump(document, { schema: yaml.JSON_SCHEMA, noRefs: true, lineWidth: 96 });
    return {
        screen: {},
        duration: 0,
        animated: state.repeats,
        recipe: {
            platform: 'home-assistant',
            kind: isScreenAction ? 'action' : 'automation',
            yaml: comment + exported,
            ...(isScreenAction ? { preview: screenExample(document.data) } : {}),
        },
    };
}

function deriveAutomationExample(document) {
    const actions = [];
    function collect(value) {
        if (!value || typeof value !== 'object') return;
        if (['pixelit.set_screen', 'pixelit.show_alert'].includes(value.action ?? value.service)) {
            actions.push(value);
            return;
        }
        Object.values(value).forEach(collect);
    }
    collect(document.actions ?? document.action);
    if (actions.length !== 1) return null;
    const { service, ...action } = actions[0];
    return importHomeAssistant(JSON.stringify({ ...action, action: action.action ?? service }));
}

function withHomeAssistantPreview(flow) {
    const { recipe } = flow;
    if (recipe?.platform !== 'home-assistant' || recipe.kind !== 'action') return flow;
    const hasLegacyIcon = recipe.preview?.iconId && !recipe.preview.iconIds
        && /^icon:[ \t]*(?:['"]?{{|[>|])/m.test(recipe.yaml);
    if (recipe.preview && !hasLegacyIcon) return flow;
    const preview = importHomeAssistant(recipe.yaml)?.recipe.preview;
    return preview ? { ...flow, recipe: { ...recipe, preview } } : flow;
}

module.exports = { importHomeAssistant, deriveAutomationExample, resolvePortableAlertIcon, withHomeAssistantPreview };
