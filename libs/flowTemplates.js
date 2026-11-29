const { parser } = require('nunjucks');

const functions = new Set([
    'states', 'state_attr', 'is_state', 'is_state_attr', 'has_value', 'is_number',
    'now', 'utcnow', 'as_timestamp', 'as_datetime', 'iif', 'float', 'int', 'round', 'min', 'max',
]);
const filters = new Set([
    'float', 'int', 'round', 'abs', 'string', 'format', 'default', 'replace', 'trim',
    'lower', 'upper', 'title', 'capitalize', 'random', 'min', 'max', 'length', 'count',
    'join', 'first', 'last', 'sum', 'timestamp_custom', 'timestamp_local', 'timestamp_utc',
]);
const tests = new Set(['number', 'integer', 'float', 'string', 'defined', 'undefined', 'none', 'boolean']);
const dateFields = new Set(['year', 'month', 'day', 'hour', 'minute', 'second', 'weekday']);
const binary = new Set(['Add', 'Sub', 'Mul', 'Div', 'FloorDiv', 'Mod', 'Concat', 'And', 'Or', 'In']);
const unsafeKey = /^(?:__.*|constructor|prototype)$/;
const comparison = new Set(['==', '!=', '<', '<=', '>', '>=', '===', '!==']);

function ungroup(node) {
    while (node?.typename === 'Group' && node.children.length === 1) {
        node = node.children[0];
    }
    return node;
}

function validateNode(node, depth, budget) {
    if (!node || depth > 24 || --budget.remaining < 0) return false;
    const visit = child => validateNode(child, depth + 1, budget);
    const all = children => Array.isArray(children) && children.every(visit);
    if (binary.has(node.typename)) return visit(node.left) && visit(node.right);
    switch (node.typename) {
        case 'Root':
        case 'Output':
        case 'Group':
        case 'Array':
        case 'Dict':
        case 'NodeList':
            return all(node.children);
        case 'KeywordArgs':
            return node.children.every(pair => pair.key.typename === 'Symbol'
                && !unsafeKey.test(pair.key.value) && visit(pair.value));
        case 'TemplateData':
            return typeof node.value === 'string';
        case 'Literal':
            return node.value === null || typeof node.value === 'string'
                || typeof node.value === 'boolean' || Number.isFinite(node.value);
        case 'Pair':
            return node.key.typename === 'Literal' && typeof node.key.value === 'string'
                && !unsafeKey.test(node.key.value) && visit(node.value);
        case 'InlineIf':
            return visit(node.cond) && visit(node.body) && (!node.else_ || visit(node.else_));
        case 'Compare':
            return visit(node.expr) && node.ops.every(op => comparison.has(op.type) && visit(op.expr));
        case 'Is':
            return visit(node.left) && node.right.typename === 'Symbol' && tests.has(node.right.value);
        case 'Not':
        case 'Neg':
        case 'Pos':
            return visit(node.target);
        case 'Filter':
            return node.name.typename === 'Symbol' && filters.has(node.name.value) && visit(node.args);
        case 'FunCall':
            if (node.name.typename === 'Symbol') return functions.has(node.name.value) && visit(node.args);
            return node.name.typename === 'LookupVal' && node.name.val.typename === 'Literal'
                && node.name.val.value === 'get' && ungroup(node.name.target).typename === 'Dict'
                && visit(node.name.target) && visit(node.args);
        case 'LookupVal': {
            const target = ungroup(node.target);
            return node.val.typename === 'Literal' && dateFields.has(node.val.value)
                && target.typename === 'FunCall' && target.name.typename === 'Symbol'
                && ['now', 'utcnow'].includes(target.name.value) && visit(target);
        }
        default:
            return false;
    }
}

function parseFlowTemplate(value) {
    if (typeof value !== 'string' || value.length > 4096 || !value.includes('{{')) return null;
    try {
        const tree = parser.parse(value);
        if (!validateNode(tree, 0, { remaining: 256 })) return null;
        const parts = tree.children.flatMap(output => output.children);
        return parts.some(part => part.typename !== 'TemplateData') ? parts : null;
    } catch {
        return null;
    }
}

function outputIds(node) {
    const value = ungroup(node);
    if (!value) return [];
    if (value.typename === 'Literal') return [value.value];
    if (value.typename === 'InlineIf') return [...outputIds(value.body), ...outputIds(value.else_)];
    if (value.typename === 'FunCall' && value.name.typename === 'LookupVal') {
        const entries = ungroup(value.name.target).children;
        return [...outputIds(value.args.children[1]), ...entries.flatMap(entry => outputIds(entry.value))];
    }
    if (value.typename === 'Filter' && value.name.value === 'random') {
        const list = ungroup(value.args.children[0]);
        if (list?.typename === 'Array') return list.children.flatMap(outputIds);
    }
    return [];
}

function templateIconValues(parts) {
    const expressions = parts.filter(part => part.typename !== 'TemplateData' || part.value.trim());
    return expressions.length === 1
        ? [...new Set(outputIds(expressions[0]))]
        : null;
}

function samplePart(node) {
    const value = ungroup(node);
    if (value.typename === 'TemplateData' || value.typename === 'Literal') return String(value.value ?? '');
    if (value.typename === 'Concat') return samplePart(value.left) + samplePart(value.right);
    if (value.typename === 'InlineIf') return samplePart(value.body);
    return '42';
}

function templateSample(parts) {
    return parts.map(samplePart).join('').trim().slice(0, 255) || '42';
}

module.exports = { parseFlowTemplate, templateIconValues, templateSample };
