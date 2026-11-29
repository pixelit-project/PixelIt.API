const screenKeys = new Set(['text', 'bitmap', 'bitmaps', 'bitmapAnimation', 'bar', 'bars', 'clock', 'switchAnimation']);
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const normalizeFont = 'msg.text.bigFont = msg.text.bigFont === true || msg.text.bigFont === "true";\nreturn msg;';

function validValue(value, depth = 0) {
    if (depth > 10) return false;
    if (value === null || typeof value !== 'object') {
        return typeof value !== 'number' || Number.isFinite(value);
    }
    return Object.entries(value).every(([key, child]) => !unsafeKeys.has(key) && validValue(child, depth + 1));
}

function object(value) {
    return value && typeof value === 'object' && !Array.isArray(value);
}

function integer(value, low, high) {
    return Number.isInteger(value) && value >= low && value <= high;
}

function validPosition(position) {
    return position === undefined || (object(position)
        && Object.values(position).every(value => integer(value, -32768, 32767)));
}

function validFrame(size, pixels) {
    return object(size) && integer(size.width, 1, 32) && integer(size.height, 1, 8)
        && Array.isArray(pixels) && pixels.length === size.width * size.height
        && pixels.every(value => integer(value, 0, 65535));
}

function validBar(bar) {
    return object(bar) && object(bar.position)
        && ['x', 'y', 'x2', 'y2'].every(key => integer(bar.position[key], -32768, 32767))
        && Math.abs(bar.position.x2 - bar.position.x) <= 64
        && Math.abs(bar.position.y2 - bar.position.y) <= 16;
}

function validScreen(screen) {
    if (!object(screen) || !Object.keys(screen).length || !validValue(screen)
        || Object.keys(screen).some(key => !screenKeys.has(key))
        || Buffer.byteLength(JSON.stringify({ setScreen: screen, forcedDuration: 86400000 })) > 12288) return false;
    if (Object.entries(screen).some(([key, value]) => !['bars', 'bitmaps'].includes(key)
        && (!object(value) || !validPosition(value.position)))) return false;
    if (screen.clock && Object.keys(screen).some(key => !['clock', 'switchAnimation'].includes(key))) return false;
    if (screen.text && (typeof screen.text.textString !== 'string' || !screen.text.textString.trim()
        || screen.text.textString.length > 255)) return false;
    if ('bitmaps' in screen && (!Array.isArray(screen.bitmaps) || !screen.bitmaps.length)) return false;
    const bitmaps = [...(screen.bitmap ? [screen.bitmap] : []), ...(screen.bitmaps || [])];
    if (bitmaps.some(bitmap => !object(bitmap) || !validPosition(bitmap.position) || !validFrame(bitmap.size, bitmap.data))
        || bitmaps.reduce((sum, bitmap) => sum + bitmap.data.length, 0) > 256) return false;
    if ('bars' in screen && (!Array.isArray(screen.bars) || !screen.bars.length)) return false;
    const bars = [...(screen.bar ? [screen.bar] : []), ...(screen.bars || [])];
    if (bars.length > 32 || !bars.every(validBar)) return false;
    const animation = screen.bitmapAnimation;
    if (animation && (!Array.isArray(animation.data) || !animation.data.length
        || !integer(animation.animationDelay, 1, 65535)
        || !animation.data.every(frame => validFrame(animation.size ?? { width: 8, height: 8 }, frame)))) return false;
    const transition = screen.switchAnimation;
    if (transition?.aktiv && transition.animation === 'bitmapWipe'
        && !validFrame({ width: transition.width, height: 8 }, transition.data)) return false;
    return Object.keys(screen).length > 1 || !transition || transition.aktiv === true;
}

function importGeneratedFlow(nodes, byType) {
    const tab = byType.get('tab');
    const inject = byType.get('inject');
    const http = byType.get('http request');
    const alert = byType.get('Alert Screen');
    const core = byType.get('Core');
    const empty = { recipe: null };
    const wiredTo = (node, next) => JSON.stringify(node.wires) === JSON.stringify([[next.id]]);
    if (!tab || !inject || tab.disabled || inject.repeat || inject.crontab || inject.once
        || nodes.some(node => node !== tab && node.z !== tab.id)) return null;
    try {
        if (http && nodes.length === 3 && wiredTo(inject, http) && http.method === 'POST'
            && inject.payloadType === 'json' && JSON.stringify(inject.props) === '[{"p":"payload"}]') {
            return { ...empty, screen: JSON.parse(inject.payload), duration: 0 };
        }
        if (!alert || !core || nodes.length !== 4 || !wiredTo(inject, alert) || !wiredTo(alert, core)
            || !Array.isArray(inject.props) || !inject.props.every(prop => object(prop) && prop.vt === 'json'
                && typeof prop.v === 'string' && (screenKeys.has(prop.p) || ['duration', 'screenName'].includes(prop.p)))
            || new Set(inject.props.map(prop => prop.p)).size !== inject.props.length) return null;
        const { duration, screenName, ...screen } = Object.fromEntries(inject.props.map(prop => [prop.p, JSON.parse(prop.v)]));
        return { ...empty, screen, duration };
    } catch {
        return null;
    }
}

function importNodeRed(nodes) {
    if (!Array.isArray(nodes) || nodes.length > 12 || nodes.some(node =>
        !node || typeof node.id !== 'string' || typeof node.type !== 'string')) return null;
    const types = ['tab', 'inject', 'Screen Init', 'Text', 'function', 'Alert Screen', 'Core', 'debug', 'comment', 'http request'];
    if (nodes.some(node => !types.includes(node.type))
        || new Set(nodes.map(node => node.id)).size !== nodes.length
        || new Set(nodes.map(node => node.type)).size !== nodes.length) return null;
    const byType = new Map(nodes.map(node => [node.type, node]));
    if (!byType.has('Screen Init')) return importGeneratedFlow(nodes, byType);
    if (byType.has('http request')) return null;
    const tab = byType.get('tab');
    const inject = byType.get('inject');
    const init = byType.get('Screen Init');
    const text = byType.get('Text');
    const fn = byType.get('function');
    const alert = byType.get('Alert Screen');
    const core = byType.get('Core');
    const debug = byType.get('debug');
    if (!tab || !inject || !init || !text || !alert || !core || tab.disabled
        || nodes.some(node => node !== tab && node.z !== tab.id)) return null;
    const chain = [inject, init, text, fn, alert, core, debug].filter(Boolean);
    if (chain.some((node, index) => index < chain.length - 1
        && JSON.stringify(node.wires) !== JSON.stringify([[chain[index + 1].id]]))) return null;
    if (inject.once || inject.repeat || inject.crontab || inject.payloadType !== 'str'
        || JSON.stringify(inject.props) !== '[{"p":"payload"}]'
        || (fn && (fn.func !== normalizeFont || fn.initialize || fn.finalize || fn.libs?.length || fn.outputs !== 1))) return null;
    const duration = Number(init.induration);
    const delay = Number(text.inscrollTextDelay || 110);
    const x = Number(text.inposX || 0);
    const y = Number(text.inposY || 0);
    const usesPayload = text.intextString === '{{msg.payload}}';
    const message = usesPayload ? inject.payload : text.intextString;
    const color = text.incolorHex;
    if (!Number.isInteger(duration) || duration < 1 || duration > 86400
        || !Number.isInteger(delay) || delay < 10 || delay > 10000
        || ![x, y].every(value => Number.isInteger(value) && value >= -32 && value <= 32)
        || typeof message !== 'string' || !message.trim() || message.length > 255
        || typeof inject.payload !== 'string' || inject.payload.length > 255
        || (!usesPayload && /{{/.test(message))
        || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)
        || !['auto', 'true', 'false'].includes(text.inscrollText)
        || !['true', 'false'].includes(text.inbigFont)
        || !['true', 'false'].includes(text.incenterText)) return null;
    return {
        screen: {
            text: {
                textString: message,
                bigFont: text.inbigFont === 'true',
                scrollText: text.inscrollText === 'auto' ? 'auto' : text.inscrollText === 'true',
                scrollTextDelay: delay,
                centerText: text.incenterText === 'true',
                position: { x, y },
                hexColor: color,
            },
        },
        duration,
        recipe: usesPayload ? { usesPayload, payload: inject.payload, normalizeFont: Boolean(fn) } : null,
    };
}

function animatedScreen(screen) {
    return Boolean(screen.bitmapAnimation || screen.switchAnimation?.aktiv
        || screen.text?.scrollText === true || screen.text?.scrollText === 'auto'
        || [screen.text, screen.bar, ...(Array.isArray(screen.bars) ? screen.bars : [])]
            .some(block => block?.gradientCycleMs));
}

module.exports = { validScreen, importNodeRed, animatedScreen };
