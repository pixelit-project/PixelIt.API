const { test } = require('node:test');
const assert = require('node:assert/strict');
const { importNodeRed, validScreen } = require('../libs/flowValidation');

function example() {
    return [
        { id: 'tab', type: 'tab' },
        { id: 'inject', type: 'inject', z: 'tab', props: [{ p: 'payload' }], payloadType: 'str', payload: 'Hello PixelIt!', once: false, wires: [['init']] },
        { id: 'init', type: 'Screen Init', z: 'tab', induration: '5', wires: [['text']] },
        { id: 'text', type: 'Text', z: 'tab', intextString: '{{msg.payload}}', inbigFont: 'false', inscrollText: 'auto', incenterText: 'true', inposY: '1', incolorHex: '#FFFFFF', wires: [['font']] },
        { id: 'font', type: 'function', z: 'tab', func: 'msg.text.bigFont = msg.text.bigFont === true || msg.text.bigFont === "true";\nreturn msg;', outputs: 1, wires: [['alert']] },
        { id: 'alert', type: 'Alert Screen', z: 'tab', wires: [['core']] },
        { id: 'core', type: 'Core', z: 'tab', ip: '192.0.2.4', uuid: 'local-setup', masterTopic: 'private-topic', wires: [['debug']] },
        { id: 'debug', type: 'debug', z: 'tab', wires: [] },
    ];
}

test('imports the native five-second text alert and discards Core settings', () => {
    const flow = importNodeRed(example());
    assert.equal(flow.duration, 5);
    assert.equal(flow.screen.text.textString, 'Hello PixelIt!');
    assert.equal(flow.screen.text.bigFont, false);
    assert.deepEqual(flow.recipe, { usesPayload: true, payload: 'Hello PixelIt!', normalizeFont: true });
    assert.doesNotMatch(JSON.stringify(flow), /192\.0\.2\.4|local-setup|private-topic/);
    assert.equal(validScreen(flow.screen), true);
});

test('rejects active triggers and arbitrary function bodies', () => {
    const scheduled = example();
    scheduled[1].once = true;
    assert.equal(importNodeRed(scheduled), null);
    const scripted = example();
    scripted[4].func = 'return msg;';
    assert.equal(importNodeRed(scripted), null);
});

test('rejects commands and malformed or oversized pixel data', () => {
    assert.equal(validScreen({ sleepMode: true }), false);
    assert.equal(validScreen({ bitmap: { size: { width: 1, height: 1 }, data: [99999] } }), false);
    assert.equal(validScreen({ bars: {} }), false);
    assert.equal(validScreen({ text: { textString: 'x'.repeat(300) } }), false);
    assert.equal(validScreen(JSON.parse('{"clock":{"__proto__":{"invalid":true}}}')), false);
});

test('imports a generated manual HTTP template without retaining the URL', () => {
    const nodes = [
        { id: 'tab', type: 'tab' },
        { id: 'start', type: 'inject', z: 'tab', props: [{ p: 'payload' }], payloadType: 'json', payload: '{"clock":{}}', wires: [['http']] },
        { id: 'http', type: 'http request', z: 'tab', method: 'POST', url: 'http://192.0.2.4/api/screen' },
    ];
    assert.deepEqual(importNodeRed(nodes), { screen: { clock: {} }, duration: 0, recipe: null });
});

test('manual Node-RED alerts using fixed text are portable', () => {
    const nodes = example();
    nodes.find(node => node.type === 'Text').intextString = 'Laundry done';
    const flow = importNodeRed(nodes);
    assert.equal(flow.recipe, null);
    assert.equal(flow.duration, 5);
    assert.equal(flow.screen.text.textString, 'Laundry done');
});
