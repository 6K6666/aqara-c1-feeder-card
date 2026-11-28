/* Aqara C1 feeder card: status, feed now, onboard schedule, camera, feeding log and settings for the
   Aqara Smart Pet Feeder C1 (ZNCWWSQ01LM) on Zigbee2MQTT.
   One file, no dependencies, no build step. Everything you might want to change is near the top:
   DEFAULTS (options), SUFFIX (which entities the card looks for), the limits, and STYLE further down.
   The feeder's own schedule is the source of truth; the card only sends changes to it. */
(function () {
  'use strict';

  const TYPE = 'aqara-c1-feeder-card';
  // Sections can sit on the summary or on the details page. Feeder settings always have their own page behind the gear button.
  const SECTIONS = { today: 'Today', feed: 'Feed now', schedule: 'Schedule', camera: 'Camera', log: 'Recent feedings' };
  const DEFAULTS = { title: 'Pet feeder', summary: ['today', 'feed'], details: ['schedule', 'camera', 'log'], feed_max: 4, accent: 'neutral', look: 'ha', base_topic: 'zigbee2mqtt' };
  // Each feeder entity is found on the picked device by its domain and the end of its entity id. Override any of them with `entities:` in YAML.
  const SUFFIX = {
    mode: ['select', '_mode'],
    schedule: ['sensor', '_schedule'],                // onboard schedule as reported by the feeder (Python-style list string)
    error: ['binary_sensor', '_error'],
    feed: ['select', '_feed'],
    serving: ['number', '_serving_size'],
    weight: ['number', '_portion_weight'],
    portions: ['sensor', '_portions_per_day'],        // rises on every feeding, resets near midnight
    grams: ['sensor', '_weight_per_day'],
    source: ['sensor', '_feeding_source'],
    lock: ['switch', '_child_lock'],
    led: ['switch', '_led_indicator'],
  };
  const MEALS = 4;         // four meals is what fits in Home Assistant's 255-character state limit
  const MEAL_MAX = 10;     // portions per meal
  const STATE_MAX = 255;
  const SOURCES = { schedule: 'Schedule', manual: 'Feed button', remote: 'Home Assistant' };
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  // Zigbee2MQTT's `days` values -> weekday numbers (0 is Sunday). The last two are kept if the feeder has them but not offered in the editor.
  const DAYSETS = { everyday: [0, 1, 2, 3, 4, 5, 6], workdays: [1, 2, 3, 4, 5], weekend: [0, 6], mon: [1], tue: [2], wed: [3], thu: [4], fri: [5], sat: [6], sun: [0],
    'mon-wed-fri-sun': [1, 3, 5, 0], 'tue-thu-sat': [2, 4, 6] };
  const DAY_LABELS = { everyday: 'Every day', workdays: 'Weekdays', weekend: 'Weekends', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

  const pad = n => String(n).padStart(2, '0');
  const bad = v => v === 'unavailable' || v === 'unknown' || v === undefined || v === null;
  const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let H24 = false;   // set from the Home Assistant profile's time format when the card gets `hass`
  const clock = hhmm => { const [h, m] = hhmm.split(':').map(Number); return H24 ? `${pad(h)}:${pad(m)}` : `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`; };
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const mins = m => +m.time.slice(0, 2) * 60 + +m.time.slice(3);

  // With no device configured, use the first C1 feeder Home Assistant knows about, so a bare card works in a one-feeder home.
  const findFeeder = hass => Object.keys(hass.devices || {}).find(id => /ZNCWWSQ01LM|pet feeder c1/i.test(`${hass.devices[id].model_id} ${hass.devices[id].model}`)) || null;

  // config + hass -> { device, E: { key: entity_id }, topic: Zigbee2MQTT set topic or null, missing: [keys with no entity] }
  function resolve(hass, config) {
    const device = config.device || findFeeder(hass);
    const dev = device && hass.devices ? hass.devices[device] : null;
    const ids = device ? Object.keys(hass.entities || {}).filter(id => hass.entities[id].device_id === device) : [];
    const E = { camera: config.camera }, missing = [];
    for (const k of Object.keys(SUFFIX)) {
      const [domain, suffix] = SUFFIX[k];
      E[k] = (config.entities && config.entities[k]) || ids.find(id => id.startsWith(`${domain}.`) && id.endsWith(suffix));
      if (!E[k]) missing.push(k);
    }
    // Zigbee2MQTT registers the device as zigbee2mqtt_<ieee address>, and accepts that address as a topic, so renames don't matter.
    const z2m = ((dev && dev.identifiers) || []).find(i => i[0] === 'mqtt' && /^zigbee2mqtt_0x/.test(i[1]));
    return { device, E, missing, topic: z2m ? `${config.base_topic || DEFAULTS.base_topic}/${z2m[1].slice(12)}/set` : null };
  }

  // "[{'days': 'everyday', 'hour': 4, 'minute': 15, 'size': 3}, ...]" -> [{ time: '04:15', size: 3, days: 'everyday' }] sorted; null if unreadable.
  function parseSchedule(str) {
    if (bad(str)) return null;
    try {
      const list = JSON.parse(String(str).replace(/'/g, '"'));
      if (!Array.isArray(list)) return null;
      return list.map(m => ({ time: `${pad(+m.hour)}:${pad(+m.minute)}`, size: Math.round(+m.size), days: m.days || 'everyday' }))
        .filter(m => m.size > 0).sort((a, b) => a.time.localeCompare(b.time));
    } catch (e) { return null; }
  }
  // Order- and zero-row-insensitive form used to compare the draft with the feeder.
  const normalize = rows => rows.filter(r => r.size > 0).map(r => `${r.time}*${r.size}*${r.days}`).sort().join(',');
  const draftFrom = sched => Array.from({ length: Math.max(MEALS, sched ? sched.length : 0) }, (_, i) => (sched && sched[i]) ? { ...sched[i] } : { time: '00:00', size: 0, days: 'everyday' });
  // What is sent to Zigbee2MQTT.
  const payload = draft => ({ schedule: draft.filter(r => r.size > 0).map(r => ({ days: r.days, hour: +r.time.slice(0, 2), minute: +r.time.slice(3), size: r.size })) });
  // The schedule as Home Assistant will show it in the sensor state, to check it against the state length limit.
  const reported = draft => `[${payload(draft).schedule.map(m => `{'days': '${m.days}', 'hour': ${m.hour}, 'minute': ${m.minute}, 'size': ${m.size}}`).join(', ')}]`;
  // Unknown day values are treated as overlapping everything, so a clash is never missed.
  const overlap = (a, b) => !DAYSETS[a] || !DAYSETS[b] || DAYSETS[a].some(d => DAYSETS[b].includes(d));
  function validate(draft) {
    if (draft.some(r => !/^\d\d:\d\d$/.test(r.time))) return 'Set a time for each meal.';
    const on = draft.filter(r => r.size > 0);
    if (on.some((a, i) => on.some((b, j) => j > i && a.time === b.time && overlap(a.days, b.days)))) return 'Two meals share the same time.';
    return reported(draft).length > STATE_MAX ? 'That schedule is too long for Home Assistant to show. Use fewer meals or simpler day choices.' : null;
  }
  const runsOn = (m, day) => !!DAYSETS[m.days] && DAYSETS[m.days].includes(day);
  function nextMeal(sched, now) {
    const cur = now.getHours() * 60 + now.getMinutes();
    for (let d = 0; d <= 7; d++) {
      const day = (now.getDay() + d) % 7;
      const m = (sched || []).find(x => runsOn(x, day) && (d > 0 || mins(x) > cur));   // sched is sorted by time
      if (m) return clock(m.time) + (d === 0 ? '' : d === 1 ? ' tomorrow' : ` ${WEEKDAYS[day]}`);
    }
    return null;
  }
  const dayLabel = (t, now) => {
    const d0 = new Date(now); d0.setHours(0, 0, 0, 0);
    const days = Math.round((d0 - new Date(new Date(t).setHours(0, 0, 0, 0))) / 864e5);
    return days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : WEEKDAYS[new Date(t).getDay()];
  };

  // hist: { portions: [{ s, t }], source: [{ s, t }] } (t in ms, oldest first). Each rise of the daily counter is one feeding.
  function buildLog(hist) {
    const out = [];
    let prev = null;
    for (const p of hist.portions || []) {
      const n = parseFloat(p.s);
      if (!isFinite(n)) continue;
      // A drop to a smaller non-zero value means the counter reset at midnight and then fed n portions.
      const got = prev === null ? 0 : n > prev ? n - prev : n < prev && n > 0 ? n : 0;
      if (got > 0) {
        const src = (hist.source || []).filter(x => x.t <= p.t + 2000).pop();
        out.push({ t: p.t, portions: got, source: src ? (SOURCES[src.s] || src.s) : null });
      }
      prev = n;
    }
    return out.reverse();
  }

  // Pure mapping from entity states + UI context to what the card shows. E is resolve().E; s: { entity_id: { state, attributes, last_reported } }.
  function buildModel(s, E, ctx) {
    const st = id => (s[id] ? s[id].state : 'unavailable');
    const attr = (id, k) => (s[id] && s[id].attributes ? s[id].attributes[k] : undefined);
    const now = ctx.now;
    const mode = st(E.mode), err = st(E.error) === 'on';
    // 'unknown' only means nothing was reported yet (a newly paired feeder), so it doesn't block feeding. A feeder with no error entity is not down.
    const down = mode === 'unavailable' || (!!E.error && st(E.error) === 'unavailable');
    const onboard = parseSchedule(st(E.schedule));
    const planned = onboard ? onboard.filter(m => runsOn(m, now.getDay())).reduce((a, m) => a + m.size, 0) : null;
    const fedN = parseFloat(st(E.portions));
    const fed = isFinite(fedN) ? fedN : null;
    const gramsN = parseFloat(st(E.grams));
    const weight = parseFloat(st(E.weight));
    const next = nextMeal(onboard, now);

    let status;
    if (down) status = { tone: 'bad', text: 'Feeder unavailable' };
    else if (err) status = { tone: 'bad', text: 'Feeder reports an error' };
    else if (bad(mode)) status = { tone: 'warn', text: 'Waiting for the feeder to report its mode' };
    else if (mode === 'manual') status = { tone: 'warn', text: 'Manual mode, schedule paused' };
    else if (onboard && !onboard.length) status = { tone: 'warn', text: 'No meals on the feeder' };
    else status = { tone: 'ok', text: next ? `Schedule on, next meal ${next}` : 'Schedule on' };

    const banners = [];
    if (mode === 'manual' && !down) banners.push({ text: 'The feeder is in manual mode, so scheduled meals will not run.', action: 'toSchedule', label: 'Switch to schedule mode' });
    if (onboard === null && !down) banners.push({ text: "The feeder's schedule can't be read. Check it in Zigbee2MQTT before relying on it." });
    // A renamed camera would otherwise just vanish from the card.
    if (E.camera && !s[E.camera]) banners.push({ text: `The camera ${E.camera} wasn't found. If it was renamed, pick it again in the card editor.` });

    const onboardDraft = draftFrom(onboard);
    const rows = (ctx.draft || onboardDraft).map(r => ({ ...r }));
    const dirty = !!ctx.draft && normalize(ctx.draft) !== normalize(onboard || []);   // an unread schedule counts as empty, so a new feeder can be set up
    const problem = ctx.draft ? validate(ctx.draft) : null;

    return {
      status, banners, down,
      progress: { fed, planned, grams: isFinite(gramsN) ? Math.round(gramsN) : null, pct: fed !== null && planned ? Math.min(100, Math.round(fed / planned * 100)) : 0 },
      feed: { n: ctx.feedN, grams: isFinite(weight) ? Math.round(ctx.feedN * weight) : null, disabled: down || err || !!ctx.busy, blocked: down ? 'The feeder is unavailable.' : err ? 'Fix the feeder error before feeding.' : null },
      schedule: { rows, dirty, problem, verify: ctx.verify, unreadable: onboard === null, onboardKnown: onboard !== null },
      log: ctx.log === null ? null : ctx.log.slice(0, 6).map(l => ({ when: `${dayLabel(l.t, now)} ${clock(`${pad(new Date(l.t).getHours())}:${pad(new Date(l.t).getMinutes())}`)}`, amount: plural(l.portions, 'portion'), source: l.source })),
      cam: !!attr(E.camera, 'entity_picture'),
      settings: {
        lock: st(E.lock), led: st(E.led),
        weight: isFinite(weight) ? { v: weight, min: attr(E.weight, 'min') || 1, max: attr(E.weight, 'max') || 20, step: attr(E.weight, 'step') || 1 } : null,
      },
    };
  }

  if (typeof customElements === 'undefined') {   // loaded by node for the logic check
    if (typeof module !== 'undefined') module.exports = { DEFAULTS, resolve, parseSchedule, normalize, draftFrom, payload, validate, nextMeal, buildLog, buildModel, clock };
    return;
  }

  // Design tokens. `look: arc` uses these as they are (inspired by uiarc.dev); `look: ha` remaps them to your Home Assistant theme below.
  const ACCENTS = ['neutral', 'violet', 'blue', 'green', 'amber', 'orange', 'coral', 'rose'];
  const STYLE = `
    :host {
      color-scheme: light;
      --background: oklch(100% 0 0); --surface: oklch(100% 0 0); --surface-muted: oklch(97.8% 0 0);
      --foreground: oklch(15% 0 0); --text-secondary: oklch(46% 0 0); --text-muted: oklch(59% 0 0);
      --border: oklch(93.5% 0 0); --border-subtle: oklch(96.5% 0 0); --border-strong: oklch(82% 0 0);
      --accent: oklch(33% 0 0); --accent-strong: oklch(24% 0 0);
      --control-on: oklch(23% 0 0); --control-track: oklch(89.5% 0 0); --control-track-hover: oklch(86% 0 0);
      --control-thumb: oklch(100% 0 0); --control-thumb-on: oklch(100% 0 0);
      --control-thumb-shadow: 0 0 0 .5px oklch(0% 0 0 / .07), 0 1px 2px oklch(0% 0 0 / .14), 0 2px 6px oklch(0% 0 0 / .06);
      --success: oklch(50% .12 162); --warning: oklch(55% .12 68); --danger: oklch(53% .18 10);
      --space-1: .25rem; --space-2: .5rem; --space-3: .75rem; --space-4: 1rem; --space-6: 1.5rem;
      --radius-control: 1.125rem; --radius-surface: 2.125rem; --radius-pill: 9999px;
      --control-height-md: 2.75rem;
      --font-display: var(--font-geist, "Geist Variable", "Geist"), var(--paper-font-body1_-_font-family, system-ui), sans-serif;
      --font-body: var(--font-inter, "Inter Variable", "Inter"), var(--paper-font-body1_-_font-family, system-ui), sans-serif;
      --text-xs: .75rem; --text-sm: .875rem; --text-base: 1rem; --text-xl: 1.375rem; --text-3xl: 2.25rem;
      --tracking-display: -.03em; --tracking-body: -.01em; --leading-display: 1.1; --leading-body: 1.4;
      --ease-standard: cubic-bezier(.22,1,.36,1);
      --ease-spring: linear(0, 0.0213, 0.0739, 0.1443, 0.2235, 0.305, 0.3849, 0.4606, 0.5305, 0.594, 0.6508, 0.7011, 0.7452, 0.7836, 0.8168, 0.8454, 0.8699, 0.8907, 0.9084, 0.9234, 0.9361, 0.9467, 0.9557, 0.9632, 0.9694, 0.9747, 0.979, 0.9826, 0.9857, 0.9882, 0.9902, 0.992, 0.9934, 0.9946, 0.9955, 0.9963, 1);
      --duration-instant: 120ms; --duration-fast: 160ms; --duration-standard: 240ms; --duration-spring: 580ms;
      display: block; max-width: 480px; margin: 0 auto; font: 400 var(--text-base)/var(--leading-body) var(--font-body); letter-spacing: var(--tracking-body); color: var(--foreground);
    }
    :host([data-theme=dark]) {
      color-scheme: dark;
      --background: oklch(19% 0 0); --surface: oklch(21.5% 0 0); --surface-muted: oklch(26% 0 0);
      --foreground: oklch(96% 0 0); --text-secondary: oklch(77% 0 0); --text-muted: oklch(64% 0 0);
      --border: oklch(29% 0 0); --border-subtle: oklch(25% 0 0); --border-strong: oklch(40% 0 0);
      --accent: oklch(80% 0 0); --accent-strong: oklch(91% 0 0);
      --control-on: oklch(93% 0 0); --control-track: oklch(33% 0 0); --control-track-hover: oklch(37% 0 0);
      --control-thumb: oklch(97% 0 0); --control-thumb-on: oklch(19% 0 0);
      --control-thumb-shadow: 0 0 0 .5px oklch(0% 0 0 / .3), 0 1px 2px oklch(0% 0 0 / .35), 0 2px 6px oklch(0% 0 0 / .2);
      --success: oklch(79% .14 162); --warning: oklch(83% .12 78); --danger: oklch(71% .155 8);
    }
    :host([data-accent=violet]) { --accent: #7747ff; --accent-strong: #5528ce; --control-on: #7747ff; --control-thumb-on: #fff; }
    :host([data-accent=blue]) { --accent: #0562ef; --accent-strong: #074db7; --control-on: #0562ef; --control-thumb-on: #fff; }
    :host([data-accent=green]) { --accent: #0db879; --accent-strong: #087c54; --control-on: #10a870; --control-thumb-on: #fff; }
    :host([data-accent=amber]) { --accent: #f3ad20; --accent-strong: #9c6300; --control-on: #eda11a; --control-thumb-on: #fff; }
    :host([data-accent=orange]) { --accent: #f48120; --accent-strong: #aa4700; --control-on: #f07818; --control-thumb-on: #fff; }
    :host([data-accent=coral]) { --accent: #f15f55; --accent-strong: #b92c27; --control-on: #ec564b; --control-thumb-on: #fff; }
    :host([data-accent=rose]) { --accent: #ed4e9d; --accent-strong: #ae2570; --control-on: #e64494; --control-thumb-on: #fff; }
    :host([data-theme=dark][data-accent=violet]) { --accent: #a78bff; --accent-strong: #c7b7ff; --control-on: #8a66ff; }
    :host([data-theme=dark][data-accent=blue]) { --accent: #6ba3ff; --accent-strong: #a4c7ff; --control-on: #3b82f6; }
    :host([data-theme=dark][data-accent=green]) { --accent: #53dca6; --accent-strong: #93efd0; --control-on: #1fae78; }
    :host([data-theme=dark][data-accent=amber]) { --accent: #ffcb62; --accent-strong: #ffe0a1; --control-on: #e8a52a; }
    :host([data-theme=dark][data-accent=orange]) { --accent: #ffad5e; --accent-strong: #ffd0a0; --control-on: #ef873a; }
    :host([data-theme=dark][data-accent=coral]) { --accent: #ff9386; --accent-strong: #ffc1ba; --control-on: #ec6a60; }
    :host([data-theme=dark][data-accent=rose]) { --accent: #ff8bc5; --accent-strong: #ffc0df; --control-on: #e457a0; }
    /* look: ha. Same layout, colors and corners taken from the active Home Assistant theme. */
    :host([data-look=ha]) {
      --background: var(--card-background-color, #fff); --surface: var(--ha-card-background, var(--card-background-color, #fff)); --surface-muted: var(--secondary-background-color, #f5f5f5);
      --foreground: var(--primary-text-color, #212121); --text-secondary: var(--secondary-text-color, #727272); --text-muted: var(--secondary-text-color, #727272);
      --border: var(--divider-color, #e0e0e0); --border-subtle: var(--divider-color, #e0e0e0); --border-strong: var(--secondary-text-color, #727272);
      --accent: var(--primary-color, #03a9f4); --accent-strong: var(--primary-color, #03a9f4);
      --control-on: var(--primary-color, #03a9f4); --control-track: var(--divider-color, #e0e0e0); --control-track-hover: var(--divider-color, #e0e0e0); --control-thumb: #fff; --control-thumb-on: #fff;
      --success: var(--success-color, #43a047); --warning: var(--warning-color, #ffa600); --danger: var(--error-color, #db4437);
      --radius-surface: var(--ha-card-border-radius, 12px); --radius-control: 10px;
      --tracking-display: normal; --tracking-body: normal;
    }
    :host([data-look=ha]) .ctl.primary { background: var(--primary-color, #03a9f4); border-color: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    button, input, select { font: inherit; letter-spacing: inherit; color: inherit; }
    button { border: 0; background: none; cursor: pointer; touch-action: manipulation; }
    /* Card: 34px surface radius, 16px padding, so inner controls sit concentric at 18px. Rests on a border, no shadow. */
    .card { container-type: inline-size; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-surface); padding: var(--space-4); }
    .name { font: 500 var(--text-xl)/var(--leading-body) var(--font-body); margin: 0; min-width: 0; overflow-wrap: anywhere; }
    .head { display: flex; align-items: center; gap: var(--space-2); }
    .head .name { flex: 1; }
    .icon { display: grid; place-items: center; width: var(--control-height-md); height: var(--control-height-md); margin: calc(var(--space-2) * -1) calc(var(--space-2) * -1) calc(var(--space-2) * -1) 0; border-radius: var(--radius-pill); color: var(--text-secondary); flex: 0 0 auto; transition: background var(--duration-fast) var(--ease-standard); }
    .icon svg { width: 22px; height: 22px; fill: currentColor; }
    .back { display: inline-flex; align-items: center; gap: var(--space-1); min-height: var(--control-height-md); margin: calc(var(--space-2) * -1) 0 calc(var(--space-2) * -1) calc(var(--space-2) * -1); padding: 0 var(--space-3) 0 var(--space-2); border-radius: var(--radius-pill); color: var(--text-secondary); font-size: var(--text-sm); font-weight: 500; flex: 0 0 auto; }
    .back svg, .more svg { width: 20px; height: 20px; fill: currentColor; flex: 0 0 auto; }
    @media (hover: hover) and (pointer: fine) { .icon:hover, .back:hover { background: var(--surface-muted); color: var(--foreground); } }
    .ctl.more { width: 100%; justify-content: space-between; margin-top: var(--space-4); }
    /* Summary: the same sections, packed tighter, and without the "Feed now" heading the button already says. */
    .summary section { margin-top: var(--space-4); padding-top: 0; border-top: 0; }
    .summary section[aria-label="Feed now"] h3 { display: none; }
    .summary .big { font-size: var(--text-xl); }
    .settings section { margin-top: var(--space-3); padding-top: 0; border-top: 0; }
    .settings section h3 { display: none; }
    .status { display: flex; align-items: center; gap: var(--space-2); margin: var(--space-1) 0 0; color: var(--text-secondary); font-size: var(--text-sm); }
    .dot { width: 8px; height: 8px; border-radius: var(--radius-pill); flex: 0 0 auto; background: var(--text-muted); }
    .dot.ok { background: var(--success); } .dot.warn { background: var(--warning); } .dot.bad { background: var(--danger); }
    section { margin-top: var(--space-6); padding-top: var(--space-6); border-top: 1px solid var(--border-subtle); }
    h3 { font-size: var(--text-base); font-weight: 500; margin: 0 0 var(--space-3); display: flex; justify-content: space-between; align-items: baseline; gap: var(--space-2); }
    h3 small { font-size: var(--text-xs); font-weight: 400; color: var(--text-muted); text-align: right; }
    .big { font: 500 var(--text-3xl)/var(--leading-display) var(--font-display); letter-spacing: var(--tracking-display); font-variant-numeric: tabular-nums; }
    .big span { font: 400 var(--text-sm)/var(--leading-body) var(--font-body); letter-spacing: var(--tracking-body); color: var(--text-secondary); }
    .sub { color: var(--text-secondary); font-size: var(--text-sm); margin-top: var(--space-1); font-variant-numeric: tabular-nums; }
    .bar { height: 6px; border-radius: var(--radius-pill); background: var(--surface-muted); margin-top: var(--space-3); overflow: hidden; }
    .bar i { display: block; height: 100%; background: var(--accent); border-radius: inherit; transition: width var(--duration-spring) var(--ease-spring); }
    .banner { margin: var(--space-4) 0 0; padding: var(--space-3); border: 1px solid color-mix(in oklab, var(--warning) 55%, var(--border)); background: color-mix(in oklab, var(--warning) 5%, var(--surface)); border-radius: var(--radius-control); font-size: var(--text-sm); }
    .banner p { margin: 0; }
    /* Buttons follow Arc button: 44px, 18px radius, 14px medium. Primary is foreground on background. */
    .ctl { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2); min-height: var(--control-height-md); padding: 0 var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); color: var(--foreground); font-size: var(--text-sm); font-weight: 500; white-space: nowrap; transition: background var(--duration-fast) var(--ease-standard), border-color var(--duration-fast) var(--ease-standard), opacity var(--duration-fast) var(--ease-standard), transform var(--duration-spring) var(--ease-spring); }
    .ctl.primary { background: var(--foreground); border-color: var(--foreground); color: var(--background); }
    .ctl:active:not(:disabled) { transform: scale(.97); background: var(--surface-muted); }
    .ctl.primary:active:not(:disabled) { background: var(--foreground); opacity: .84; }
    .ctl:disabled { cursor: not-allowed; background: var(--surface-muted); color: var(--text-muted); }
    .ctl.primary:disabled { opacity: .52; background: var(--foreground); color: var(--background); }
    @media (hover: hover) and (pointer: fine) { .ctl:hover:not(:disabled) { background: var(--surface-muted); } .ctl.primary:hover:not(:disabled) { background: var(--foreground); opacity: .91; } }
    .banner .ctl { margin-top: var(--space-3); width: 100%; }
    /* Stepper follows Arc number field: hairline shell, 3px inset, 18px radius, value in medium tabular numerals. */
    .step { display: inline-flex; align-items: center; gap: 2px; padding: 3px; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); flex: 0 0 auto; }
    .step button { display: grid; place-items: center; width: 36px; height: 36px; border-radius: calc(var(--radius-control) - 3px - 1px); color: var(--text-secondary); font-size: var(--text-base); transition: background var(--duration-fast) var(--ease-standard), color var(--duration-fast) var(--ease-standard); }
    .step button:active:not(:disabled) { background: color-mix(in oklab, var(--foreground) 10%, var(--surface)); color: var(--foreground); }
    .step button:disabled { opacity: .35; cursor: not-allowed; }
    .step output { min-width: 40px; text-align: center; font-weight: 500; font-variant-numeric: tabular-nums; }
    @media (hover: hover) and (pointer: fine) { .step button:hover:not(:disabled) { background: var(--surface-muted); color: var(--foreground); } }
    .feedrow { display: flex; gap: var(--space-2); align-items: center; }
    .feedrow .ctl { flex: 1; min-width: 0; }
    .confirm { margin-top: var(--space-3); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface-muted); font-size: var(--text-sm); }
    .confirm p { margin: 0; } .confirm .row { display: flex; gap: var(--space-2); } .confirm .ctl { flex: 1; margin-top: var(--space-3); }
    .note { margin: var(--space-2) 0 0; font-size: var(--text-sm); color: var(--text-secondary); }
    .note.bad { color: var(--danger); } .note.ok { color: var(--success); } .note.warn { color: var(--warning); }
    .meal { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: var(--space-2); align-items: center; margin-top: var(--space-2); }
    .meal.off .time { color: var(--text-muted); }
    .time { width: 100%; min-height: var(--control-height-md); padding: 0 var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); font-size: var(--text-base); font-variant-numeric: tabular-nums; transition: border-color var(--duration-fast) var(--ease-standard); }
    .time:focus { outline: none; border-color: var(--foreground); }
    select.time { appearance: none; -webkit-appearance: none; text-overflow: ellipsis; }
    @media (hover: hover) and (pointer: fine) { .time:hover { border-color: var(--border-strong); } }
    .actions { display: flex; gap: var(--space-2); } .actions .ctl { flex: 1; margin-top: var(--space-3); }
    .cam { display: block; width: 100%; padding: 0; border-radius: var(--radius-control); overflow: hidden; background: var(--surface-muted); aspect-ratio: 16 / 9; }
    .cam img { display: block; width: 100%; height: 100%; object-fit: cover; }
    ul { list-style: none; margin: 0; padding: 0; }
    li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1) var(--space-3); padding: var(--space-3) 0; border-top: 1px solid var(--border-subtle); font-size: var(--text-sm); overflow-wrap: anywhere; }
    li:first-child { border-top: 0; padding-top: 0; }
    li b { display: block; font-weight: 500; font-size: var(--text-base); font-variant-numeric: tabular-nums; }
    li span { color: var(--text-secondary); }
    li div { min-width: 0; }
    li span.when { text-align: right; font-variant-numeric: tabular-nums; }
    .setrow { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); min-height: var(--control-height-md); font-size: var(--text-sm); }
    .setrow + .setrow { border-top: 1px solid var(--border-subtle); }
    /* Switch follows Arc switch: 42 by 24 track, 18px thumb, track fills with the control color, thumb never overshoots. */
    .sw { position: relative; display: flex; align-items: center; width: 42px; height: 24px; padding: 3px; border-radius: var(--radius-pill); background: var(--control-track); flex: 0 0 auto; isolation: isolate; transition: background-color var(--duration-fast) var(--ease-standard); }
    .sw::before { content: ''; position: absolute; inset: 0; z-index: -1; border-radius: inherit; background: var(--control-on); opacity: 0; transition: opacity var(--duration-standard) var(--ease-standard); }
    .sw i { width: 18px; height: 18px; border-radius: var(--radius-pill); background: var(--control-thumb); box-shadow: var(--control-thumb-shadow); transition: transform var(--duration-spring) var(--ease-spring), background-color var(--duration-standard) var(--ease-standard); }
    .sw[aria-checked=true]::before { opacity: 1; }
    .sw[aria-checked=true] i { transform: translateX(18px); background: var(--control-thumb-on); }
    .sw:disabled { opacity: .5; cursor: not-allowed; }
    @media (hover: hover) and (pointer: fine) { .sw[aria-checked=false]:hover:not(:disabled) { background: var(--control-track-hover); } }
    /* Keyboard focus only: pointer focus never draws a ring. */
    button:focus:not(:focus-visible) { outline: none; }
    button:focus-visible { outline: 2px solid color-mix(in oklab, var(--accent-strong) 72%, transparent); outline-offset: 2px; }
    @media (prefers-reduced-motion: reduce) {
      .ctl, .step button, .time, .bar i, .sw, .sw::before, .sw i { transition: none; }
      .ctl:active:not(:disabled) { transform: none; }
    }
    /* Narrow cards: the time picker icon goes, so time, days and portions still fit on one row. */
    @container (max-width: 420px) { .time { padding: 0 var(--space-2); font-size: var(--text-sm); } .time::-webkit-calendar-picker-indicator { display: none; } .step button { width: 32px; } .step output { min-width: 28px; } }
    /* Very narrow cards: days drop to their own row under the time. */
    @container (max-width: 290px) { .meal { grid-template-columns: minmax(0, 1fr) auto; } .meal select { grid-row: 2; grid-column: 1 / -1; } .meal + .meal { margin-top: var(--space-3); } }
    @media (max-width: 340px) {
      .card { padding: var(--space-3); }
      .time { padding: 0 var(--space-2); }
      .step button { width: 32px; } .step output { min-width: 32px; }
      .feedrow .ctl { padding: 0 var(--space-2); }
    }
  `;

  const VERIFY_TEXT = {
    saving: ['Sending the schedule to the feeder', 'warn'],
    verifying: ['Sent. Waiting for the feeder to accept it.', 'warn'],
    confirmed: ['Saved. The feeder accepted this schedule.', 'ok'],
    unconfirmed: ["Sent, but the feeder still reports its old schedule. Check it before relying on it.", 'warn'],
    failed: ["That wasn't fully sent. Check the schedule before relying on it.", 'bad'],
  };


  class AqaraC1FeederCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this.shadowRoot.innerHTML = `<style>${STYLE}</style><div id="root"></div>`;
      this.rootEl = this.shadowRoot.getElementById('root');
      this.config = { ...DEFAULTS };
      this.page = 'summary';   // summary, details or settings; not saved, so the card always opens on the summary
      this.draft = null; this.feedN = 1; this.pending = null; this.busy = false; this.msg = null;
      this.verify = { state: 'idle' }; this.logRows = null; this.camSrc = ''; this.last = '';
      this.rootEl.addEventListener('click', ev => this.onClick(ev));
      this.rootEl.addEventListener('change', ev => this.onChange(ev));
      // The time or days field being edited. Tracked by focus events because the browser reports no active element while moving from hours to minutes.
      this.editing = null;
      this.rootEl.addEventListener('focusin', ev => { if (ev.target.classList.contains('time')) this.editing = ev.target; });
      this.rootEl.addEventListener('focusout', ev => { if (ev.target === this.editing) this.editing = null; });
    }

    // Options. The visual editor is built by Home Assistant from getConfigForm; add an option there and in DEFAULTS.
    setConfig(c) {
      const cfg = { ...DEFAULTS, ...Object.fromEntries(Object.entries(c || {}).filter(([, v]) => v != null && v !== '')) };   // the editor sends cleared fields as undefined
      for (const k of ['summary', 'details']) cfg[k] = (Array.isArray(cfg[k]) ? cfg[k] : DEFAULTS[k]).filter(x => SECTIONS[x]);
      cfg.feed_max = Math.min(MEAL_MAX, Math.max(1, Math.round(+cfg.feed_max) || DEFAULTS.feed_max));
      this.config = cfg; this.R = null; this.logKey = null; this.camSrc = ''; this.last = '';
      this.feedN = Math.min(this.feedN, cfg.feed_max);
      this.setAttribute('data-look', cfg.look === 'arc' ? 'arc' : 'ha');
      if (cfg.look === 'arc' && ACCENTS.includes(cfg.accent)) this.setAttribute('data-accent', cfg.accent); else this.removeAttribute('data-accent');
      if (this._hass) this.hass = this._hass;
    }
    static getStubConfig(hass) {
      const device = findFeeder(hass || {});
      return { ...(device ? { device } : {}), title: DEFAULTS.title };
    }
    static getConfigForm() {
      const pick = o => ({ select: { mode: 'dropdown', options: Object.keys(o).map(value => ({ value, label: o[value] })) } });
      const labels = { device: 'Feeder', title: 'Title', camera: 'Camera (optional)', summary: 'Summary shows', details: 'Details page shows', feed_max: 'Most portions "Feed now" can send',
        look: 'Look', accent: 'Accent (Arc look only)', base_topic: 'Zigbee2MQTT base topic' };
      return {
        schema: [
          { name: 'device', selector: { device: { filter: [{ integration: 'mqtt', manufacturer: 'Aqara' }] } } },
          { name: 'title', selector: { text: {} } },
          { name: 'camera', selector: { entity: { domain: 'camera' } } },
          ...['summary', 'details'].map(name => ({ name, selector: { select: { multiple: true, reorder: true, options: Object.keys(SECTIONS).map(value => ({ value, label: SECTIONS[value] })) } } })),
          { name: 'feed_max', selector: { number: { min: 1, max: MEAL_MAX, mode: 'box' } } },
          { name: 'look', selector: pick({ ha: 'Match my Home Assistant theme', arc: 'Arc' }) },
          { name: 'accent', selector: pick(Object.fromEntries(ACCENTS.map(a => [a, a[0].toUpperCase() + a.slice(1)]))) },
          { name: 'base_topic', selector: { text: {} } },
        ],
        computeLabel: s => labels[s.name],
      };
    }
    getCardSize() { return 4; }

    connectedCallback() { this.camTimer = setInterval(() => this.refreshCam(), 15000); }
    disconnectedCallback() { clearInterval(this.camTimer); clearTimeout(this.logTimer); }
    set hass(hass) {
      this._hass = hass;
      this.setAttribute('data-theme', hass.themes && hass.themes.darkMode ? 'dark' : 'light');
      const tf = hass.locale && hass.locale.time_format;
      H24 = tf === '24' || (tf !== '12' && /^h2/.test(new Intl.DateTimeFormat(tf === 'language' ? hass.locale.language : undefined, { hour: 'numeric' }).resolvedOptions().hourCycle));
      if (!this.R || hass.entities !== this._ents || hass.devices !== this._devs) { this._ents = hass.entities; this._devs = hass.devices; this.R = resolve(hass, this.config); }
      const p = hass.states[this.R.E.portions];
      const key = p ? `${p.state}|${p.last_reported || p.last_updated}` : '';
      if (key !== this.logKey) { this.logKey = key; clearTimeout(this.logTimer); this.logTimer = setTimeout(() => this.loadLog(), this.logRows ? 1500 : 0); }
      this.refreshCam(true);
      this.render();
    }

    refreshCam(initial) {
      const cam = this._hass && this.R && this._hass.states[this.R.E.camera];
      const pic = cam && cam.attributes && cam.attributes.entity_picture;
      if (!pic) return;
      if (initial && this.camSrc) return;
      this.camSrc = `${pic}${pic.includes('?') ? '&' : '?'}_=${Date.now()}`;
      const img = this.rootEl.querySelector('.cam img');
      if (img) img.src = this.camSrc;
    }

    async loadLog() {
      const E = this.R && this.R.E;
      if (!this._hass || !E || !E.portions) return;
      const end = new Date(), start = new Date(end - 3 * 864e5);
      try {
        const r = await this._hass.callWS({ type: 'history/history_during_period', start_time: start.toISOString(), end_time: end.toISOString(),
          entity_ids: [E.portions, E.source].filter(Boolean), minimal_response: true, no_attributes: true });
        const pts = id => (r[id] || []).map(p => { const t = p.lu ?? p.lc ?? p.last_updated ?? p.last_changed; return { s: p.s ?? p.state, t: typeof t === 'number' ? t * 1000 : Date.parse(t) }; });
        this.logRows = buildLog({ portions: pts(E.portions), source: pts(E.source) });
      } catch (e) { this.logRows = null; }
      this.render(true);
    }

    call(domain, service, data) { return Promise.resolve(this._hass.callService(domain, service, data)); }
    fail(text) { this.msg = { text, tone: 'bad' }; this.busy = false; this.render(true); }
    ensureDraft() { const s = this._hass.states[this.R.E.schedule]; if (!this.draft) this.draft = draftFrom(parseSchedule(s && s.state)); }

    onChange(ev) {
      const el = ev.target.closest('[data-time],[data-days]');
      if (!el) return;
      this.ensureDraft(); this.verify = { state: 'idle' };
      if (el.dataset.time !== undefined) this.draft[+el.dataset.time].time = el.value || '00:00';
      else this.draft[+el.dataset.days].days = el.value;
      this.render(true);
    }

    onClick(ev) {
      const el = ev.target.closest('[data-act]');
      if (!el || !this._hass) return;
      const act = el.dataset.act, i = +el.dataset.i, E = this.R.E;
      if (this.editing) { this.editing.blur(); this.editing = null; }   // Safari doesn't move focus to a clicked button, and a field being edited holds back the redraw
      this.msg = null;
      if (act === 'feedDec' || act === 'feedInc') this.feedN = Math.min(this.config.feed_max, Math.max(1, this.feedN + (act === 'feedInc' ? 1 : -1)));
      else if (act === 'page') { this.page = el.dataset.page; this.pending = null; this.navFocus = true; }
      else if (act === 'feed') this.pending = 'feed';
      else if (act === 'cancel') this.pending = null;
      else if (act === 'ok') { this.pending = null; this.doFeed(); }
      else if (act === 'mealDec' || act === 'mealInc') {
        this.ensureDraft(); this.verify = { state: 'idle' };
        this.draft[i].size = Math.min(MEAL_MAX, Math.max(0, this.draft[i].size + (act === 'mealInc' ? 1 : -1)));
      } else if (act === 'discard') { this.draft = null; this.verify = { state: 'idle' }; }
      else if (act === 'save') this.doSave();
      else if (act === 'toSchedule') this.call('select', 'select_option', { entity_id: E.mode, option: 'schedule' }).catch(() => this.fail("That wasn't sent. The mode is unchanged."));
      else if (act === 'toggle') this.call('switch', 'toggle', { entity_id: el.dataset.id }).catch(() => this.fail("That wasn't sent."));
      else if (act === 'wDec' || act === 'wInc') {
        const w = this._model.settings.weight;
        if (w) this.call('number', 'set_value', { entity_id: E.weight, value: Math.min(w.max, Math.max(w.min, w.v + (act === 'wInc' ? w.step : -w.step))) }).catch(() => this.fail("That wasn't sent."));
      } else if (act === 'cam') this.dispatchEvent(new CustomEvent('hass-more-info', { bubbles: true, composed: true, detail: { entityId: E.camera } }));
      this.render(true);
    }

    async doFeed() {
      this.busy = true; this.render(true);
      try {
        await this.call('number', 'set_value', { entity_id: this.R.E.serving, value: this.feedN });
        await this.call('select', 'select_option', { entity_id: this.R.E.feed, option: 'START' });
        this.msg = { text: `Sent. Dispensing ${plural(this.feedN, 'portion')}.`, tone: 'ok' };
      } catch (e) { this.msg = { text: "That wasn't sent. Nothing was dispensed.", tone: 'bad' }; }
      this.busy = false; this.render(true);
    }

    // The schedule has no entity that can be set, so it goes to Zigbee2MQTT directly over MQTT.
    async doSave() {
      const d = this.draft, { E, topic } = this.R;
      if (!d || validate(d) || !topic) return;
      this.verify = { state: 'saving' }; this.render(true);
      try {
        await this.call('mqtt', 'publish', { topic, payload: JSON.stringify(payload(d)) });
        const mode = this._hass.states[E.mode];
        if (mode && mode.state !== 'schedule') await this.call('select', 'select_option', { entity_id: E.mode, option: 'schedule' });
        // Zigbee2MQTT only updates its schedule after the write to the feeder succeeds, so the schedule sensor matching the draft is the signal.
        this.verify = { state: 'verifying' };
        clearTimeout(this.verifyTimer);
        this.verifyTimer = setTimeout(() => { if (this.verify.state === 'verifying') { this.verify = { state: 'unconfirmed' }; this.render(true); } }, 20000);
      } catch (e) { this.verify = { state: 'failed' }; }
      this.render(true);
    }

    render(force) {
      if (!this._hass || !this.R) return;
      const { E, topic, missing, device } = this.R, cfg = this.config;
      if (!device) {
        this.last = '';
        this.rootEl.innerHTML = `<div class="card"><h2 class="name">${esc(cfg.title)}</h2><p class="note">Pick a feeder in the card editor. The card works with the Aqara Smart Pet Feeder C1 on Zigbee2MQTT.</p></div>`;
        return;
      }
      const states = this._hass.states;
      const sched = states[E.schedule];
      if ((this.verify.state === 'verifying' || this.verify.state === 'unconfirmed') && sched && this.draft) {   // a late confirmation still counts
        const onboard = parseSchedule(sched.state);
        if (onboard && normalize(onboard) === normalize(this.draft)) { this.verify = { state: 'confirmed' }; this.draft = null; }
      }
      const m = this._model = buildModel(states, E, { now: new Date(), draft: this.draft, feedN: this.feedN, busy: this.busy, verify: this.verify.state, log: this.logRows });
      if (this.draft && !m.schedule.dirty && this.verify.state === 'idle') this.draft = null;   // edited back to what the feeder has
      if (missing.length) m.banners.unshift({ text: `These feeder entities weren't found: ${missing.map(k => `${k} (${SUFFIX[k][0]}.*${SUFFIX[k][1]})`).join(', ')}. Set them under "entities" in the card's YAML.` });
      const v = this.verify.state, vt = VERIFY_TEXT[v];
      // Schedule changes made on the details page and not yet settled stay visible from the other pages.
      if (this.page !== 'details' && this.draft && (m.schedule.dirty || v !== 'idle'))
        m.banners.push({ text: v === 'idle' ? 'You have unsaved schedule changes.' : vt[0], action: 'page', page: 'details', label: v === 'idle' ? 'Review changes' : 'Open schedule' });
      const sig = JSON.stringify([m, this.page, this.pending, this.msg, this.draft, v, cfg, topic]);
      if (!force && sig === this.last) return;
      this.last = sig;

      const p = m.progress;
      const dayOpts = cur => Object.keys(DAY_LABELS).concat(DAY_LABELS[cur] ? [] : [cur]).map(v => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(DAY_LABELS[v] || v)}</option>`).join('');
      const meals = m.schedule.rows.map((r, i) => `<div class="meal${r.size ? '' : ' off'}">
        <input class="time" type="time" step="60" value="${esc(r.time)}" data-time="${i}" aria-label="Meal ${i + 1} time">
        <select class="time" data-days="${i}" aria-label="Meal ${i + 1} days">${dayOpts(r.days)}</select>
        <div class="step" role="group" aria-label="Meal ${i + 1} portions"><button data-act="mealDec" data-i="${i}" aria-label="Fewer portions"${r.size ? '' : ' disabled'}>−</button>
        <output>${r.size ? r.size : 'Off'}</output><button data-act="mealInc" data-i="${i}" aria-label="More portions"${r.size < MEAL_MAX ? '' : ' disabled'}>+</button></div></div>`).join('');
      const schedNote = !topic ? ["This feeder's Zigbee2MQTT address wasn't found, so the schedule can't be changed from here.", 'warn']
        : m.schedule.problem ? [m.schedule.problem, 'bad'] : vt ? vt : m.schedule.dirty ? ['Unsaved changes. The feeder still has its old schedule.', 'warn']
        : m.schedule.onboardKnown ? ['Stored on the feeder. It keeps feeding if Home Assistant is down.', 'ok'] : null;
      const working = v === 'saving' || v === 'verifying';
      const confirmFeed = this.pending === 'feed'
        ? `<div class="confirm" role="alertdialog" aria-label="Confirm feed"><p>Feed ${esc(plural(m.feed.n, 'portion'))}${m.feed.grams ? ` (about ${m.feed.grams} g)` : ''} now?</p><div class="row"><button class="ctl" data-act="cancel">Cancel</button><button class="ctl primary" data-act="ok">Feed</button></div></div>` : '';
      const toggle = (id, label, state) => `<div class="setrow"><span>${label}</span><button class="sw" role="switch" aria-checked="${state === 'on'}" aria-label="${label}" data-act="toggle" data-id="${esc(id)}"${bad(state) ? ' disabled' : ''}><i></i></button></div>`;
      const w = m.settings.weight;
      const banners = m.banners.map(b => `<div class="banner" role="status"><p>${esc(b.text)}</p>${b.action ? `<button class="ctl" data-act="${b.action}"${b.page ? ` data-page="${b.page}"` : ''}>${esc(b.label)}</button>` : ''}</div>`).join('');

      const foot = `${schedNote ? `<p class="note ${schedNote[1]}" role="status">${esc(schedNote[0])}</p>` : ''}
        ${topic && (m.schedule.dirty || v === 'failed' || v === 'unconfirmed') ? `<div class="actions"><button class="ctl" data-act="discard"${working ? ' disabled' : ''}>Discard changes</button><button class="ctl primary" data-act="save"${working || m.schedule.problem ? ' disabled' : ''}>Save schedule</button></div>` : ''}`;
      // While a time or days field is being edited, only refresh the note and buttons under the schedule. Redrawing the field would reset what is being typed or close its picker.
      if (this.editing && this.editing.isConnected) { const el = this.rootEl.querySelector('.foot'); if (el) el.innerHTML = foot; this.last = ''; return; }

      // One entry per section; `sections` in the config decides which show and in what order.
      const S = {
        today: `<section aria-label="Today"><div class="big">${p.fed === null ? 'No data' : p.fed}${p.planned ? ` <span>of ${p.planned} portions today</span>` : ' <span>portions today</span>'}</div>
          ${p.grams !== null ? `<div class="sub">About ${p.grams} g so far</div>` : ''}<div class="bar" aria-hidden="true"><i style="width:${p.pct}%"></i></div></section>`,
        feed: `<section aria-label="Feed now"><h3>Feed now</h3><div class="feedrow">
          <div class="step" role="group" aria-label="Portions"><button data-act="feedDec" aria-label="Fewer portions"${m.feed.n <= 1 ? ' disabled' : ''}>−</button><output>${m.feed.n}</output><button data-act="feedInc" aria-label="More portions"${m.feed.n >= cfg.feed_max ? ' disabled' : ''}>+</button></div>
          <button class="ctl primary" data-act="feed"${m.feed.disabled || this.pending ? ' disabled' : ''}>Feed ${esc(plural(m.feed.n, 'portion'))}</button></div>
          ${m.feed.blocked ? `<p class="note bad">${esc(m.feed.blocked)}</p>` : ''}${confirmFeed}${this.msg ? `<p class="note ${this.msg.tone}" role="status">${esc(this.msg.text)}</p>` : ''}</section>`,
        schedule: `<section aria-label="Schedule"><h3>Schedule <small>Set a meal to off to skip it</small></h3>${meals}<div class="foot">${foot}</div></section>`,
        camera: m.cam ? `<section aria-label="Camera"><h3>Camera <small>Tap for live view</small></h3><button class="cam" data-act="cam" aria-label="Open camera live view"><img alt="Latest camera snapshot" src="${esc(this.camSrc)}"></button></section>` : '',
        log: `<section aria-label="Recent feedings"><h3>Recent feedings</h3>${m.log === null ? '<p class="note">Feeding history is unavailable.</p>'
          : m.log.length ? `<ul>${m.log.map(l => `<li><div><b>${esc(l.amount)}</b>${l.source ? `<span>${esc(l.source)}</span>` : ''}</div><span class="when">${esc(l.when)}</span></li>`).join('')}</ul>` : '<p class="note">No feedings in the last 3 days.</p>'}</section>`,
        settings: `<section aria-label="Settings"><h3>Settings</h3>${toggle(E.lock, 'Child lock', m.settings.lock)}${toggle(E.led, 'Turn LED off at night', m.settings.led)}
          ${w ? `<div class="setrow"><span>Portion weight</span><div class="step" role="group" aria-label="Portion weight in grams"><button data-act="wDec" aria-label="Less"${w.v <= w.min ? ' disabled' : ''}>−</button><output>${w.v} g</output><button data-act="wInc" aria-label="More"${w.v >= w.max ? ' disabled' : ''}>+</button></div></div>` : ''}</section>`,
      };
      const ICON = { gear: 'M12 15.5A3.5 3.5 0 0 1 8.5 12 3.5 3.5 0 0 1 12 8.5a3.5 3.5 0 0 1 3.5 3.5 3.5 3.5 0 0 1-3.5 3.5m7.43-2.53c.04-.32.07-.64.07-.97s-.03-.66-.07-1l2.11-1.63c.19-.15.24-.42.12-.64l-2-3.46c-.12-.22-.39-.31-.61-.22l-2.49 1c-.52-.39-1.06-.73-1.69-.98l-.37-2.65A.506.506 0 0 0 14 2h-4c-.25 0-.46.18-.5.42l-.37 2.65c-.63.25-1.17.59-1.69.98l-2.49-1c-.22-.09-.49 0-.61.22l-2 3.46c-.13.22-.07.49.12.64L4.57 11c-.04.34-.07.67-.07 1s.03.65.07.97l-2.11 1.66c-.19.15-.25.42-.12.64l2 3.46c.12.22.39.3.61.22l2.49-1.01c.52.4 1.06.74 1.69.99l.37 2.65c.04.24.25.42.5.42h4c.25 0 .46-.18.5-.42l.37-2.65c.63-.26 1.17-.59 1.69-.99l2.49 1.01c.22.08.49 0 .61-.22l2-3.46c.12-.22.07-.49-.12-.64z',
        back: 'M15.41 16.58 10.83 12l4.58-4.59L14 6l-6 6 6 6z', next: 'M8.59 16.58 13.17 12 8.59 7.41 10 6l6 6-6 6z' };
      const svg = d => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON[d]}"/></svg>`;
      const go = (page, inner, cls, label) => `<button class="${cls}" data-act="page" data-page="${page}"${label ? ` aria-label="${label}"` : ''}>${inner}</button>`;
      const gear = go('settings', svg('gear'), 'icon', 'Feeder settings');
      const status = `<div class="status" role="status"><span class="dot ${m.status.tone}"></span><span>${esc(m.status.text)}</span></div>`;
      const list = keys => keys.map(k => S[k]).join('');
      const label = cfg.details.map(k => SECTIONS[k]).join(', ').replace(/, ([^,]*)$/, ' and $1');
      const pages = {
        summary: `<div class="head"><h2 class="name">${esc(cfg.title)}</h2>${gear}</div>${status}${banners}${list(cfg.summary)}
          ${cfg.details.length ? go('details', `<span>${esc(label[0] + label.slice(1).toLowerCase())}</span>${svg('next')}`, 'ctl more') : ''}`,
        details: `<div class="head">${go('summary', `${svg('back')}Back`, 'back')}<span class="name"></span>${gear}</div>${status}${list(cfg.details)}`,
        settings: `<div class="head">${go(this.page === 'settings' && this.from === 'details' ? 'details' : 'summary', `${svg('back')}Back`, 'back')}<h2 class="name">Settings</h2></div>${S.settings}`,
      };
      if (this.page !== 'settings') this.from = this.page;
      // Redrawing drops keyboard focus: put it back on the button that was pressed, or on the new page's first button after moving between pages.
      const f = this.shadowRoot.activeElement;
      const fk = this.navFocus ? '.head button' : f && f.dataset.act && `[data-act="${f.dataset.act}"]${f.dataset.i !== undefined ? `[data-i="${f.dataset.i}"]` : ''}${f.dataset.id ? `[data-id="${f.dataset.id}"]` : ''}${f.dataset.page ? `[data-page="${f.dataset.page}"]` : ''}`;
      this.navFocus = false;
      this.rootEl.innerHTML = `<div class="card ${this.page}">${pages[this.page] || pages.summary}</div>`;
      const again = fk && this.rootEl.querySelector(fk);
      if (again) again.focus();
    }
  }

  if (!customElements.get(TYPE)) customElements.define(TYPE, AqaraC1FeederCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: TYPE, name: 'Aqara C1 feeder', description: 'Aqara Smart Pet Feeder C1 on Zigbee2MQTT: status, feed now, onboard schedule, camera, feeding log and settings.',
    documentationURL: 'https://github.com/6K6666/aqara-c1-feeder-card' });
})();
