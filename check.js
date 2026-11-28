// Run: node check.js  (asserts the card's pure logic; fails loudly if it breaks)
const assert = require('assert');
const { resolve, parseSchedule, normalize, draftFrom, payload, validate, nextMeal, buildLog, buildModel } = require('./aqara-c1-feeder-card.js');

// Finding the feeder's entities and its Zigbee2MQTT topic from the picked device.
const hass = { devices: { d1: { identifiers: [['mqtt', 'zigbee2mqtt_0x00158d0001234567']] } },
  entities: { 'select.bowl_mode': { device_id: 'd1' }, 'sensor.bowl_schedule': { device_id: 'd1' }, 'sensor.other_schedule': { device_id: 'd2' } } };
const r = resolve(hass, { device: 'd1', entities: { feed: 'select.custom' } });
assert.strictEqual(r.E.mode, 'select.bowl_mode'); assert.strictEqual(r.E.schedule, 'sensor.bowl_schedule');
assert.strictEqual(r.E.feed, 'select.custom'); assert.ok(r.missing.includes('error'));
assert.strictEqual(r.topic, 'zigbee2mqtt/0x00158d0001234567/set');
assert.strictEqual(resolve(hass, { device: 'd1', base_topic: 'z2m' }).topic, 'z2m/0x00158d0001234567/set');
assert.strictEqual(resolve(hass, {}).topic, null);                 // fresh card, no feeder picked yet
assert.strictEqual(resolve({}, { device: 'gone' }).topic, null);   // device removed from HA

const RAW = "[{'days': 'everyday', 'hour': 4, 'minute': 15, 'size': 3}, {'days': 'everyday', 'hour': 12, 'minute': 15, 'size': 2}, {'days': 'everyday', 'hour': 16, 'minute': 15, 'size': 3}]";
const sched = parseSchedule(RAW);
assert.deepStrictEqual(sched, [{ time: '04:15', size: 3, days: 'everyday' }, { time: '12:15', size: 2, days: 'everyday' }, { time: '16:15', size: 3, days: 'everyday' }]);
assert.deepStrictEqual(parseSchedule('[]'), []);
assert.strictEqual(parseSchedule('unknown'), null);
assert.strictEqual(parseSchedule('not a list'), null);
assert.strictEqual(parseSchedule("[{'hour': 4, 'minute': 15, 'size': 0}]").length, 0);   // size 0 means off
assert.strictEqual(parseSchedule("[{'hour': 4, 'minute': 15, 'size': 1}]")[0].days, 'everyday');

// A draft with an extra zero row and a different order is still equal to the feeder's schedule.
const E3 = (time, size, days = 'everyday') => ({ time, size, days });
assert.strictEqual(normalize([E3('16:15', 3), E3('04:15', 3), E3('12:15', 2), E3('00:00', 0)]), normalize(sched));
assert.notStrictEqual(normalize([E3('04:15', 4)]), normalize([E3('04:15', 3)]));
assert.notStrictEqual(normalize([E3('04:15', 3, 'weekend')]), normalize([E3('04:15', 3)]));
assert.strictEqual(draftFrom(sched).length, 4);
assert.deepStrictEqual(draftFrom(sched)[3], E3('00:00', 0));

// What gets sent to the feeder. A days value the editor doesn't offer is kept, never rewritten.
assert.deepStrictEqual(payload(draftFrom(sched)).schedule[0], { days: 'everyday', hour: 4, minute: 15, size: 3 });
assert.strictEqual(payload(draftFrom(sched)).schedule.length, 3);
const odd = parseSchedule("[{'days': 'mon-wed-fri-sun', 'hour': 4, 'minute': 15, 'size': 3}]");
assert.deepStrictEqual(payload(draftFrom(odd)).schedule, [{ days: 'mon-wed-fri-sun', hour: 4, minute: 15, size: 3 }]);

assert.strictEqual(validate([E3('04:15', 3), E3('04:15', 1)]), 'Two meals share the same time.');
assert.strictEqual(validate([E3('04:15', 3), E3('04:15', 0)]), null);   // off rows don't collide
assert.strictEqual(validate([E3('', 3)]), 'Set a time for each meal.');
assert.strictEqual(validate([E3('04:15', 1, 'workdays'), E3('04:15', 1, 'weekend')]), null);
assert.strictEqual(validate([E3('04:15', 1, 'workdays'), E3('04:15', 1, 'mon')]), 'Two meals share the same time.');
assert.strictEqual(validate([E3('04:15', 1, 'tue-thu-sat'), E3('04:15', 1, 'sat')]), 'Two meals share the same time.');
// Home Assistant drops any state over 255 characters, which would make the schedule unreadable.
assert.match(validate(['01:00', '02:00', '03:00', '04:00'].map(t => E3(t, 10, 'mon-wed-fri-sun'))), /too long/);
assert.strictEqual(validate(['11:00', '12:00', '13:00', '14:00'].map(t => E3(t, 10, 'workdays'))), null);

const at = (h, m) => new Date(2026, 10, 2, h, m);   // a Monday
assert.strictEqual(nextMeal(sched, at(10, 0)), '12:15 PM');
assert.strictEqual(nextMeal(sched, at(12, 15)), '4:15 PM');      // a meal at exactly now has already run
assert.strictEqual(nextMeal(sched, at(20, 0)), '4:15 AM tomorrow');
assert.strictEqual(nextMeal([], at(8, 0)), null);
assert.strictEqual(nextMeal([E3('04:15', 1, 'sat')], at(10, 0)), '4:15 AM Saturday');
assert.strictEqual(nextMeal([E3('04:15', 1, 'weekend'), E3('18:00', 1, 'workdays')], at(10, 0)), '6:00 PM');
assert.strictEqual(nextMeal([E3('04:15', 1, 'mon')], at(10, 0)), '4:15 AM Monday');   // a week away
assert.strictEqual(nextMeal([E3('04:15', 1, 'someday')], at(10, 0)), null);            // unknown days: don't guess

// Feeding log from the daily counter, using the shape seen in real history (0 -> 3 -> 5 -> 8 -> reset to 0).
const T = h => Date.UTC(2026, 9, 29, h);
let log = buildLog({
  portions: [{ s: '0', t: T(9) }, { s: '3', t: T(10) }, { s: '5', t: T(18) }, { s: '8', t: T(22) }, { s: '0', t: T(30) }],
  source: [{ s: 'schedule', t: T(9) }],
});
assert.deepStrictEqual(log.map(l => l.portions), [3, 2, 3].reverse());   // newest first
assert.strictEqual(log[0].source, 'Schedule');
// Counter that wasn't reported at 0: 8 -> 3 means it reset and then fed 3.
log = buildLog({ portions: [{ s: '8', t: 1 }, { s: '3', t: 2 }], source: [] });
assert.deepStrictEqual(log.map(l => l.portions), [3]);
assert.deepStrictEqual(buildLog({ portions: [{ s: 'unknown', t: 1 }, { s: '3', t: 2 }], source: [] }), []);   // first valid point has no baseline

const E = { mode: 'select.f_mode', schedule: 'sensor.f_schedule', error: 'binary_sensor.f_error', feed: 'select.f_feed', serving: 'number.f_serving_size',
  weight: 'number.f_portion_weight', portions: 'sensor.f_portions_per_day', grams: 'sensor.f_weight_per_day', source: 'sensor.f_feeding_source',
  lock: 'switch.f_child_lock', led: 'switch.f_led_indicator', camera: 'camera.pet' };
const states = (over = {}) => Object.assign({
  [E.mode]: { state: 'schedule' }, [E.error]: { state: 'off' }, [E.schedule]: { state: RAW, last_reported: '2026-11-02T03:13:08Z' },
  [E.portions]: { state: '8' }, [E.grams]: { state: '56' }, [E.weight]: { state: '7', attributes: { min: 1, max: 20, step: 1 } },
  [E.lock]: { state: 'off' }, [E.led]: { state: 'off' }, [E.camera]: { state: 'recording', attributes: { entity_picture: '/api/camera_proxy/x?token=t' } },
}, over);
const ctx = (over = {}) => Object.assign({ now: at(13, 0), draft: null, feedN: 2, busy: false, verify: 'idle', log: [] }, over);

let m = buildModel(states(), E, ctx());
assert.strictEqual(m.status.tone, 'ok');
assert.strictEqual(m.status.text, 'Schedule on, next meal 4:15 PM');
assert.deepStrictEqual([m.progress.fed, m.progress.planned, m.progress.grams, m.progress.pct], [8, 8, 56, 100]);
assert.strictEqual(m.feed.grams, 14);           // 2 portions x 7 g
assert.strictEqual(m.feed.disabled, false);
assert.strictEqual(m.schedule.dirty, false);
assert.strictEqual(m.cam, true);
assert.strictEqual(buildModel(states(), { ...E, camera: undefined }, ctx()).cam, false);   // camera is optional
m = buildModel(states(), { ...E, camera: 'camera.renamed_away' }, ctx());   // configured but gone: say so
assert.strictEqual(m.cam, false); assert.ok(m.banners.some(b => /camera\.renamed_away wasn't found/.test(b.text)));
// "Planned today" only counts meals that run today (Monday).
assert.strictEqual(buildModel(states({ [E.schedule]: { state: "[{'days': 'weekend', 'hour': 4, 'minute': 15, 'size': 3}, {'days': 'workdays', 'hour': 5, 'minute': 0, 'size': 2}]" } }), E, ctx()).progress.planned, 2);

// Manual mode silently stops scheduled feeding: must be loud.
m = buildModel(states({ [E.mode]: { state: 'manual' } }), E, ctx());
assert.strictEqual(m.status.tone, 'warn');
assert.strictEqual(m.banners[0].action, 'toSchedule');

// Error and unavailable block remote feeding.
m = buildModel(states({ [E.error]: { state: 'on' } }), E, ctx());
assert.strictEqual(m.feed.disabled, true); assert.strictEqual(m.status.tone, 'bad');
m = buildModel(states({ [E.mode]: { state: 'unavailable' } }), E, ctx());
assert.strictEqual(m.feed.disabled, true); assert.strictEqual(m.status.text, 'Feeder unavailable');

// A feeder whose error entity wasn't found is not treated as unavailable.
assert.strictEqual(buildModel(states(), { ...E, error: undefined }, ctx()).status.tone, 'ok');

// A newly paired feeder that hasn't reported its mode can still feed, and says what it's waiting for.
m = buildModel(states({ [E.mode]: { state: 'unknown' } }), E, ctx());
assert.strictEqual(m.feed.disabled, false); assert.strictEqual(m.status.tone, 'warn'); assert.match(m.status.text, /Waiting/);

// Editing makes the draft dirty; editing it back does not.
const d = draftFrom(sched); d[0].size = 4;
assert.strictEqual(buildModel(states(), E, ctx({ draft: d })).schedule.dirty, true);
d[0].size = 3;
assert.strictEqual(buildModel(states(), E, ctx({ draft: d })).schedule.dirty, false);
// A feeder that hasn't reported a schedule yet can still be given one.
const fresh = draftFrom(null); fresh[0] = E3('07:00', 2);
assert.strictEqual(buildModel(states({ [E.schedule]: { state: 'unknown' } }), E, ctx({ draft: fresh })).schedule.dirty, true);
// A fifth meal already on the feeder is kept, not dropped on the next save.
assert.strictEqual(payload(draftFrom([1, 2, 3, 4, 5].map(h => E3(`0${h}:00`, 1, 'mon')))).schedule.length, 5);
// Unreadable onboard schedule is flagged and never reported as stored.
m = buildModel(states({ [E.schedule]: { state: 'unknown' } }), E, ctx());
assert.strictEqual(m.schedule.unreadable, true); assert.ok(m.banners.some(b => /can't be read/.test(b.text)));
// No meals on the feeder in schedule mode is a warning, not "Schedule on".
assert.strictEqual(buildModel(states({ [E.schedule]: { state: '[]' } }), E, ctx()).status.tone, 'warn');
console.log('ok');
