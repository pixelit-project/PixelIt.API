const { test } = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const { importHomeAssistant, resolvePortableAlertIcon, withHomeAssistantPreview } = require('../libs/homeAssistantFlow');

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

function completeCountdown(option = yaml.load(countdown, { schema: yaml.JSON_SCHEMA })) {
    return {
        alias: 'Silvester',
        triggers: [{ trigger: 'time', at: '23:59:00', id: 'countdown' }],
        actions: [{ choose: [option] }],
    };
}

test('rejects countdown fragments with or without a trigger condition', () => {
    const option = yaml.load(countdown, { schema: yaml.JSON_SCHEMA });
    assert.equal(importHomeAssistant(countdown), null);
    option.conditions.shift();
    assert.equal(importHomeAssistant(yaml.dump(option)), null);
    const document = completeCountdown(option);
    delete document.triggers;
    assert.equal(importHomeAssistant(yaml.dump(document)), null);
});

test('imports a complete time automation and replaces display IDs', () => {
    const option = yaml.load(countdown, { schema: yaml.JSON_SCHEMA });
    option.conditions.shift();
    const document = {
        alias: option.alias,
        triggers: [{ trigger: 'time', at: '23:59:00' }],
        conditions: option.conditions,
        actions: option.sequence,
    };
    const flow = importHomeAssistant(yaml.dump(document));
    assert.equal(flow.recipe.kind, 'automation');
    assert.equal(flow.recipe.platform, 'home-assistant');
    assert.equal(flow.animated, true);
    assert.doesNotMatch(flow.recipe.yaml, /buro_pixelit|192_168/);
    const result = yaml.load(flow.recipe.yaml, { schema: yaml.JSON_SCHEMA });
    assert.deepEqual(result.triggers, document.triggers);
    assert.equal(result.actions[0].repeat.while[0].entity_id, 'light.pixelit');
    assert.equal(result.actions[0].repeat.sequence[0].target.entity_id, 'light.pixelit');
    assert.equal(result.actions[0].repeat.sequence[0].data.message, "{{ '%02d' | format(60 - now().second) }}");
    assert.equal(importHomeAssistant(flow.recipe.yaml).recipe.kind, 'automation');
});

test('validates Choose trigger references against the outer automation', () => {
    const document = completeCountdown();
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
        ['60 - now().second', 'service_call("sensor.secret")'],
        ['repeat.index <= 60', 'repeat.index <= 99'],
        ['seconds: 1', 'seconds: 0'],
    ]) {
        const option = yaml.load(countdown.replace(from, to), { schema: yaml.JSON_SCHEMA });
        assert.equal(importHomeAssistant(JSON.stringify(completeCountdown(option))), null);
    }
    assert.equal(importHomeAssistant(countdown.replace('seconds: 1', 'seconds: !secret count')), null);
    assert.equal(importHomeAssistant('&root {sequence: [*root]}'), null);
});

const newYearAction = `
action: pixelit.set_screen
data:
  name: nr_New_Year
  duration: 15
  transition: pixel_dissolve
  message: >-
    {{ (((31 - now().day) | string) if (31 - now().day) > 0 else '%02d:%02d' |
    format((23 - now().hour), (59 - now().minute))) }}
  color: '#0B2DF3'
  icon: 405
  icon_animation_delay: 110
  icon_limit_loops: 0
  scroll: 'off'
  show: '{{ now().month == 12 }}'
alias: Screen speichern · Silvester-Countdown
note: Der Screen bleibt am selben Platz und spielt nur im vorgesehenen Zeitraum.
target:
  entity_id: '{{pixelit_display}}'
`;

test('imports the standalone set_screen action as a native and portable template', () => {
    const flow = importHomeAssistant(newYearAction);
    assert.equal(flow.recipe.kind, 'action');
    assert.equal(flow.recipe.preview.iconId, 405);
    assert.equal(flow.recipe.preview.iconAnimationDelay, 110);
    assert.equal(flow.recipe.preview.text.textString, '02:15');
    assert.equal(flow.recipe.preview.text.hexColor, '#0B2DF3');
    const { preview, ...oldRecipe } = flow.recipe;
    assert.deepEqual(withHomeAssistantPreview({ recipe: oldRecipe }).recipe.preview, preview);
    const action = yaml.load(flow.recipe.yaml, { schema: yaml.JSON_SCHEMA });
    const original = yaml.load(newYearAction, { schema: yaml.JSON_SCHEMA });
    assert.deepEqual(action.data, original.data);
    assert.equal(action.alias, original.alias);
    assert.equal(action.target.entity_id, 'light.pixelit');
    assert.equal(action.note, undefined);
    assert.match(flow.recipe.yaml, /^# Der Screen bleibt/);
    assert.equal(importHomeAssistant(JSON.stringify(action)).recipe.kind, 'action');
});

test('rejects arbitrary templates and unsupported targets for standalone actions', () => {
    for (const [from, to] of [
        ['pixelit.set_screen', 'light.turn_off'],
        ['{{pixelit_display}}', '{{ states("sensor.secret") }}'],
        ['now().month == 12', 'repeat.index <= 5'],
        ['format((23 - now().hour)', 'format((23 - service_call("sensor.secret"))'],
        ['icon_animation_delay: 110', 'icon_animation_delay: 0'],
    ]) {
        assert.equal(importHomeAssistant(newYearAction.replace(from, to)), null);
    }
});

test('preserves Christmas countdown templates and previews the icon before Christmas', () => {
    const action = yaml.load(newYearAction, { schema: yaml.JSON_SCHEMA });
    action.data.name = 'nr_Xmas_Countdown';
    action.data.message = "{{ (24 - now().day) if (24 - now().day) > 0 else 'Xmas' }}";
    action.data.icon = '{{ 798 if (24 - now().day) > 0 else 430 }}';
    action.data.show = '{{ now().month == 12 and now().day <= 26 }}';
    action.data.icon_animation_delay = 300;
    const flow = importHomeAssistant(yaml.dump(action));
    assert.equal(flow.recipe.kind, 'action');
    assert.equal(flow.recipe.preview.iconId, 798);
    assert.equal(flow.recipe.preview.text.textString, '5');
    assert.deepEqual(yaml.load(flow.recipe.yaml).data, action.data);
    action.data.icon = '{{ 798 if (24 - now().day) > 0 else states("sensor.icon") | int }}';
    assert.equal(importHomeAssistant(yaml.dump(action)).recipe.preview.iconId, 798);
    action.data.icon = '{{ 798 if (24 - now().day) > 0 else 2147483648 }}';
    assert.equal(importHomeAssistant(yaml.dump(action)), null);
});

test('static Home Assistant alerts are portable and embed the actual Gallery icon', async () => {
    const source = {
        action: 'pixelit.show_alert',
        target: { entity_id: 'light.pixelit' },
        data: { message: 'Waschmaschine fertig', duration: 5, icon: 42, transition: 'pixel_dissolve' },
    };
    const imported = importHomeAssistant(JSON.stringify(source));
    assert.equal(imported.recipe, null);
    const flow = await resolvePortableAlertIcon(imported, id => {
        assert.equal(id, 42);
        return { sizeX: 8, sizeY: 8, rgB565Array: JSON.stringify(Array(64).fill(63488)) };
    });
    assert.equal(flow.duration, 5);
    assert.equal(flow.screen.text.textString, 'Waschmaschine fertig');
    assert.deepEqual(flow.screen.text.position, { x: 9, y: 1 });
    assert.equal(flow.screen.bitmap.data[0], 63488);
    assert.equal(flow.screen.switchAnimation.animation, 'pixelDissolve');
    assert.equal(await resolvePortableAlertIcon(imported, () => null), null);
});

test('alerts with runtime templates and named screen saves retain native behavior', () => {
    const target = { entity_id: 'light.pixelit' };
    const alert = { action: 'pixelit.show_alert', target, data: { message: "{{ '%02d' | format(60 - now().second) }}", duration: 5 } };
    const save = { action: 'pixelit.set_screen', target, data: { name: 'Example', screen: { clock: {} }, duration: 15 } };
    for (const action of [alert, save]) {
        const flow = importHomeAssistant(JSON.stringify(action));
        assert.equal(flow.recipe.kind, 'action');
        assert.deepEqual(yaml.load(flow.recipe.yaml).data, action.data);
    }
});

const weatherAction = `
action: pixelit.set_screen
target:
  entity_id: '{{pixelit_display}}'
data:
  name: nr_weather_temp
  duration: 5
  transition: pixel_dissolve
  message: '{{ states(''sensor.tr_sensor_temphum_temperature'',) ~ ''°'' }}'
  icon: >-
    {{
    ({'sunny':2503,'clear-night':560,'partlycloudy':552,'cloudy':554,'rainy':556,'pouring':555,'lightning':557,'lightning-rainy':557,'snowy':558,'snowy-rainy':558,'fog':559}).get(states('weather.forecast_home'),
    554) }}
  icon_animation_delay: 200
  icon_limit_loops: 0
  scroll: 'off'
  show: '{{ is_number(states(''sensor.tr_sensor_temphum_temperature'')) }}'
alias: Screen speichern · Temperatur mit Wettersymbol
`;

test('preserves a weather map and extracts only literal icon IDs', () => {
    const result = importHomeAssistant(weatherAction);
    assert.equal(result.recipe.kind, 'action');
    assert.equal(result.recipe.preview.text.textString, '21°');
    assert.equal(result.recipe.preview.iconId, 554);
    assert.deepEqual(result.recipe.preview.iconIds, [554, 2503, 560, 552, 556, 555, 557, 558, 559]);
    assert.deepEqual(yaml.load(result.recipe.yaml).data, yaml.load(weatherAction).data);
    assert.equal(importHomeAssistant(weatherAction.replace('2503', 'service_call("sensor.icon")')), null);
    assert.equal(importHomeAssistant(weatherAction.replace('554) }}', '0) }}')), null);
    assert.equal(importHomeAssistant('action: pixelit.set_screen\ntarget: {entity_id: light.pixelit}\ndata: {name: test, message: hello, show: 5}'), null);
});

const windAction = `
action: pixelit.set_screen
target:
  entity_id: '{{pixelit_display}}'
data:
  name: weather_wind
  duration: 5
  transition: pixel_dissolve
  message: >-
    {{ (state_attr('weather.forecast_home', 'wind_speed') | float(0) | round(0)
    | int) ~ 'kmh' }}
  icon: 65
  icon_animation_delay: 120
  icon_limit_loops: 1
  scroll: 'off'
  show: '{{ is_number(state_attr(''weather.forecast_home'', ''wind_speed'')) }}'
alias: Screen speichern · Windgeschwindigkeit
`;

test('preserves the weather wind action and derives a static example', () => {
    const result = importHomeAssistant(windAction);
    assert.equal(result.recipe.kind, 'action');
    assert.equal(result.recipe.preview.text.textString, '18kmh');
    assert.equal(result.recipe.preview.iconId, 65);
    assert.equal(result.recipe.preview.iconAnimationDelay, 120);
    assert.equal(result.recipe.preview.iconLimitLoops, 1);
    assert.deepEqual(yaml.load(result.recipe.yaml).data, yaml.load(windAction).data);
    assert.equal(importHomeAssistant(windAction.replace('state_attr(', 'service_call(')), null);
    assert.equal(importHomeAssistant(windAction.replace('round(0)', 'unknown_filter')), null);
});

test('integer speed previews accept fixed km/h units without a specific conversion chain', () => {
    for (const [message, sample] of [
        ["{{ (states('sensor.wind_speed') | int(0)) ~ 'kmh' }}", '18kmh'],
        ["{{ (state_attr('weather.home', 'wind_gust_speed') | int) ~ 'km/h' }}", '18km/h'],
        ["{{ (state_attr('weather.home', 'wind_speed') | float | int) ~ 'kmh' }}", '18kmh'],
    ]) {
        const action = yaml.load(windAction, { schema: yaml.JSON_SCHEMA });
        action.data.message = message;
        const result = importHomeAssistant(JSON.stringify(action));
        assert.equal(result.recipe.preview.text.textString, sample);
        assert.equal(yaml.load(result.recipe.yaml).data.message, message);
    }
});

test('accepts new combinations of supported template expressions and samples them without evaluation', () => {
    const action = yaml.load(newYearAction, { schema: yaml.JSON_SCHEMA });
    action.data.message = "Wind: {{ state_attr('weather.office', 'wind_gust_speed') | round(1) }} km/h";
    action.data.show = "{{ has_value('sensor.wind') and is_state('binary_sensor.open', 'off') }}";
    action.data.icon = "{{ 65 if states('sensor.wind') | int(default=0) > 10 else 42 }}";
    const flow = importHomeAssistant(JSON.stringify(action));
    assert.deepEqual(yaml.load(flow.recipe.yaml).data, action.data);
    assert.equal(flow.recipe.preview.text.textString, 'Wind: 42 km/h');
    assert.deepEqual(flow.recipe.preview.iconIds, [65, 42]);
    action.data.icon = "{{ states('sensor.selected_icon') | int }}";
    const fallback = importHomeAssistant(JSON.stringify(action)).recipe.preview;
    assert.equal(fallback.iconRequested, true);
    assert.equal(fallback.iconId, undefined);
});

test('rejects template statements, arbitrary calls and unknown filters', () => {
    for (const message of [
        "{% include 'example' %}{{ 42 }}",
        "{{ states('sensor.a').__class__ }}",
        "{{ states('sensor.a') | unknown_filter }}",
        "{{ unknown_function('sample') }}",
        "{{ 42 + }}",
    ]) {
        const action = yaml.load(newYearAction, { schema: yaml.JSON_SCHEMA });
        action.data.message = message;
        assert.equal(importHomeAssistant(JSON.stringify(action)), null);
    }
});
