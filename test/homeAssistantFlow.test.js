const { test } = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const { importHomeAssistant } = require('../libs/homeAssistantFlow');

const countdown = `
conditions:
  - condition: trigger
    id: countdown
  - condition: template
    value_template: '{{ now().month == 12 and now().day == 31 }}'
sequence:
  - repeat:
      while:
        - condition: state
          entity_id: light.buro_pixelit_192_168_0_40_display
          state: 'on'
        - condition: template
          value_template: >-
            {{ now().month == 12 and now().day == 31 and now().hour == 23 and
            now().minute == 59 and repeat.index <= 60 }}
      sequence:
        - action: pixelit.show_alert
          target:
            entity_id: light.buro_pixelit_192_168_0_40_display
          data:
            message: '{{ ''%02d'' | format(60 - now().second) }}'
            duration: 2
            color: '{{ [''#FF3030'',''#22FF66'',''#3399FF'',''#FFFF00'',''#FF44EC''] | random }}'
            scroll: 'off'
        - delay:
            seconds: 1
      note: ''
alias: Silvester-Endcountdown
`.replace("      note: ''", '    note: Ends when the display is off.');

test('imports the countdown Choose option and replaces display IDs', () => {
    const flow = importHomeAssistant(countdown);
    assert.equal(flow.recipe.kind, 'choose');
    assert.equal(flow.recipe.platform, 'home-assistant');
    assert.equal(flow.animated, true);
    assert.doesNotMatch(flow.recipe.yaml, /buro_pixelit|192_168/);
    const option = yaml.load(flow.recipe.yaml, { schema: yaml.JSON_SCHEMA });
    assert.equal(option.conditions[0].id, 'countdown');
    assert.equal(option.sequence[0].repeat.while[0].entity_id, 'light.pixelit');
    assert.equal(option.sequence[0].repeat.sequence[0].target.entity_id, 'light.pixelit');
    assert.equal(option.sequence[0].repeat.sequence[0].data.message, "{{ '%02d' | format(60 - now().second) }}");
    assert.equal(importHomeAssistant(flow.recipe.yaml).recipe.kind, 'choose');
});

test('imports a full time automation with a nested countdown choice', () => {
    const option = yaml.load(countdown, { schema: yaml.JSON_SCHEMA });
    delete option.sequence[0].note;
    const document = {
        alias: 'Silvester',
        triggers: [{ trigger: 'time', at: '23:59:00', id: 'countdown' }],
        actions: [{ choose: [option] }],
    };
    const flow = importHomeAssistant(JSON.stringify(document));
    assert.equal(flow.recipe.kind, 'automation');
    assert.deepEqual(yaml.load(flow.recipe.yaml).triggers, document.triggers);
    document.triggers[0].id = 'wrong';
    assert.equal(importHomeAssistant(JSON.stringify(document)), null);
});

test('rejects other services, multiple displays, arbitrary templates and unbounded repeats', () => {
    for (const [from, to] of [
        ['pixelit.show_alert', 'light.turn_off'],
        ['            entity_id: light.buro_pixelit_192_168_0_40_display', '            entity_id: light.other'],
        ['60 - now().second', 'states("sensor.secret")'],
        ['repeat.index <= 60', 'repeat.index <= 99'],
        ['seconds: 1', 'seconds: 0'],
        ['seconds: 1', 'seconds: !secret count'],
    ]) {
        assert.equal(importHomeAssistant(countdown.replace(from, to)), null);
    }
    assert.equal(importHomeAssistant('&root {sequence: [*root]}'), null);
});
