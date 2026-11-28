# Aqara C1 feeder card

A Home Assistant dashboard card for the Aqara Smart Pet Feeder C1 (ZNCWWSQ01LM) on Zigbee2MQTT. A short summary with today's portions and a feed button; tap through for the feeder's own schedule, an optional camera and a feeding log, or the gear for feeder settings.

<p><img src="docs/summary.png" width="300" alt="The summary in the default Home Assistant theme"> <img src="docs/details.png" width="300" alt="The details page in the Arc look, dark, with per-day meals"></p>

You need Home Assistant with the MQTT integration, and the feeder paired in Zigbee2MQTT. No helpers, scripts or automations.

## Install

**HACS:** HACS → ⋮ → Custom repositories → add `https://github.com/6K6666/aqara-c1-feeder-card` as type Dashboard → Download.

**By hand:** copy `aqara-c1-feeder-card.js` to `/config/www/`, then add `/local/aqara-c1-feeder-card.js` as a JavaScript module under Settings → Dashboards → ⋮ → Resources.

## Use

Edit a dashboard → Add card → **Aqara C1 feeder**. With one feeder there is nothing else to set. Or in YAML:

```yaml
type: custom:aqara-c1-feeder-card
```

For more than one feeder, add one card per feeder and pick the device in each.

## Options

All of these are in the card's visual editor.

| Option | Default | What it does |
| --- | --- | --- |
| `device` | first C1 found | The feeder. |
| `title` | `Pet feeder` | Heading at the top. |
| `camera` | none | A camera entity to show. Tap it for the live view. |
| `summary` | `today`, `feed` | Sections on the summary, in order. Any of `today`, `feed`, `schedule`, `camera`, `log`. |
| `details` | `schedule`, `camera`, `log` | Sections on the details page, in order. Leave it empty to drop the details button. |
| `feed_max` | `4` | The most portions "Feed now" can send at once. |
| `look` | `ha` | `ha` follows your Home Assistant theme. `arc` is the card's own look. |
| `accent` | `neutral` | For `look: arc`: `neutral`, `violet`, `blue`, `green`, `amber`, `orange`, `coral`, `rose`. |
| `base_topic` | `zigbee2mqtt` | Change it if your Zigbee2MQTT uses another base topic. |
| `entities` | found for you | YAML only. Set an entity yourself if the card says it can't find it, for example `entities: { schedule: sensor.my_schedule }`. |

## Good to know

- The schedule lives on the feeder, so it keeps feeding when Home Assistant is down. The card shows what the feeder reports, and "Saved" means the feeder accepted the change.
- Four meals at most. Home Assistant can't show a longer schedule.
- A meal can run every day, on weekdays, on weekends or on one day of the week.
- "Feed now" sets the feeder's serving size before it feeds, so the feeder's own button gives that many portions afterwards.
- Zigbee2MQTT only. ZHA is not supported.

## If something's wrong

- **Values show "unknown" after you rename the feeder in Zigbee2MQTT.** They fill in when the feeder next reports, or right away if you restart Zigbee2MQTT.
- **The card says some feeder entities weren't found.** You renamed them in Home Assistant. Set them under `entities:` in the card's YAML.
- **Zigbee2MQTT won't start on a Sonoff ZBDongle-E.** It needs EmberZNet 7.4 or newer firmware. See the [Zigbee2MQTT adapter guide](https://www.zigbee2mqtt.io/guide/adapters/emberznet.html).

## Change it

The card is one plain JavaScript file with no build step. Open `aqara-c1-feeder-card.js`: options are in `DEFAULTS`, entity matching in `SUFFIX`, limits just below, colors and spacing in `STYLE`. The wording is plain text strings you can search for.

```sh
node check.js             # checks the logic
python3 -m http.server    # then open http://localhost:8000/preview.html to try it without Home Assistant
```

After editing a copy in `/config/www/`, add `?v=2` to the resource URL (and raise it each time) so browsers load the new file.

MIT licensed.
