# TargetMate

A landing pattern simulator for skydivers — plan your downwind/base/final approach at any dropzone based on wind, wing loading, and adjustable turn points.

**[Try it live](https://towindbe.github.io/TargetMate/www/index.html)**

## What it does

- Pick any dropzone on the map (or search by name) and set the wind direction/speed
- Automatically builds a downwind → base → final landing pattern, working backward from the target point
- Shows the wind-drift correction (crab angle) needed on each leg, color-coded to match the pattern
- Fly it yourself: steer a canopy through the pattern by hand and see live where you'd land, then compare your turns with the plan
- Compares three flight paths: no-wind reference, uncorrected (nose held straight), and corrected (crabbed into the wind)
- Wingload estimator: rough forward speed / sink rate from exit weight and canopy size
- Reach rings: at a given opening altitude, how far you could be from the pattern's entry point and still reach it at full flight, wind included
- Optional jump run estimate: a freefall track's opening point from an exit point, jump run heading, break-off altitude, and glide ratio, checked against the reach rings
- Optional emergency landing point: drop a second point on the map to see how far you could get from *there* instead, at each altitude, down to the ground
- Save favorite locations to jump back to quickly - their surroundings are pre-cached for offline use
- Pre-jump checklist: summarizes what the app currently knows and adds a few points to confirm by hand, before every jump
- Works offline for any dropzone you've already viewed or saved as a favorite (service worker-backed)
- Left-hand / right-hand pattern toggle, metric/imperial + km-h/knots unit toggles
- Guided spotlight tour of the controls, shown once automatically and replayable anytime from the "?" user guide
- English and German

⚠️ This is a planning aid, not a substitute for an on-site briefing. Always confirm your planned approach with the dropzone's chief instructor before jumping.

## How the math works

The pattern is built **backward from the target point**: final first, then base, then downwind, so all three legs end at exactly the same spot.

**Time per leg** — purely from altitude loss, independent of wind:

```
time = altitude loss ÷ sink rate
```

**Wind triangle** — for each leg, the wind vector is decomposed relative to that leg's course:

```
along = wind × cos(wind direction + 180° − course)
cross = wind × sin(wind direction + 180° − course)
```

**Corrected (crabbed) flight** — the canopy noses into the wind so the actual ground track stays straight:

```
groundspeed = along + √(airspeed² − cross²)
crab angle δ = −asin(cross ÷ airspeed)
```

**Uncorrected flight** — if the nose is held on-course without compensating:

```
distance along course = (airspeed + along) × time
sideways drift = cross × time
```

**Reference path** — the same pattern with wind = 0 on every leg, showing how big it'd be with no wind at all.

If `|cross| ≥ airspeed`, the corrected path can no longer be held — the app flags this instead of showing a broken number.

### Reach rings

At a fixed airspeed and constant wind, the set of points reachable within time `T` from any direction is always a circle — centered not on the start point, but on the start point plus wind drift (`wind × T`). Run backward from the pattern's entry point, the same holds: the circle from which the entry point is just barely reachable has radius `airspeed × T`, centered upwind of the entry point by `wind × T`:

```
radius = airspeed × T
center = entry point, shifted upwind by wind × T
T = (altitude − entry altitude) ÷ sink rate
```

This assumes the heading can be chosen exactly and instantly — no time is spent turning — so it's a theoretical upper bound, not a recommendation; the actually reachable area is somewhat smaller.

### Fly it yourself

The hand-flown mode (`www/flymode.js`) uses the same airspeed, sink rate, wind and altitude loss per turn as the plan, just applied in small time steps:

```
position += (airspeed along the nose + wind) × dt
altitude −= sink rate × dt
```

Straight legs therefore match the calculated pattern. Turns are the one difference: the plan treats them as instant, while here the canopy turns at an assumed 30°/s, keeps flying and sinking meanwhile, and loses the "altitude loss per turn" on top (in proportion to the angle turned). Turning exactly at the planned altitudes lands roughly 30 m off with the default settings; starting turns slightly early gets closer. There are no brakes and no flare. The planned turns are announced a few seconds ahead and at their planned altitude, and the flight can start anywhere between the entry altitude and the opening altitude.

### Wingload estimator

```
wingload (lb/sqft) = weight (kg) × 2.20462 ÷ canopy area (sqft)
```

Forward speed and sink rate are then linearly interpolated between the two nearest points in the table below. The table itself isn't manufacturer data (no such public dataset exists) — it's calculated physically: forward speed and sink rate scale with **√wingload** at a constant glide ratio, anchored to a typical full-flight reference for a docile 9-cell allround canopy (1.0 lb/sqft ≈ 34 km/h / 3.3 m/s). It doesn't apply to elliptical/cross-braced canopies, which fly noticeably faster at the same loading.

| Wingload (lb/sqft · kg/m²) | Forward speed (km/h · kn) | Sink rate (m/s · ft/min) |
|---|---|---|
| 0.5 · 2.44  | 24 · 13.0 | 2.3 · 453 |
| 0.7 · 3.42  | 28 · 15.1 | 2.8 · 551 |
| 0.9 · 4.39  | 32 · 17.3 | 3.1 · 610 |
| 1.1 · 5.37  | 36 · 19.4 | 3.5 · 689 |
| 1.3 · 6.35  | 39 · 21.1 | 3.8 · 748 |
| 1.5 · 7.32  | 42 · 22.7 | 4.0 · 787 |
| 1.8 · 8.79  | 46 · 24.8 | 4.4 · 866 |

### Known limitations

- Constant sink rate and airspeed assumed in full flight — no braking
- "Altitude loss per turn" is a rough, adjustable estimate (default 100 ft, can be set to 0 to disable), not an exact value — depends heavily on wing loading and control input
- Wind is treated as constant over the whole descent — no wind shear with altitude
- The crab angle is a target value, not an exactly flyable guide — real canopy steering is less precise
- The reach rings assume an instant heading change — real turn time isn't subtracted, so the actually reachable area is somewhat smaller

For the interactive version with diagrams and a worked example, tap the **i** button in the app.

## How it's built

Plain web app — no build step, no backend. Everything is in `www/index.html`, except the hand-flown mode in `www/flymode.js`. Uses [Leaflet](https://leafletjs.com/) with Esri World Imagery tiles for the map and OpenStreetMap/Nominatim for location search. Settings and favorites are stored locally in the browser (`localStorage`) — nothing is sent to or stored on a server.

The same files are wrapped as a native Android app via [Capacitor](https://capacitorjs.com/) (see `android/`).

## Running locally

Just open `www/index.html` in a browser, or serve the `www/` folder with any static file server.

To check the hand-flown mode against the app's own calculation (needs only Node):

```bash
node tests/flymode.test.js
```

## Building the Android app

```bash
npm install
npx cap sync android
```

Then open `android/` in Android Studio, or build from the command line:

```bash
cd android
./gradlew assembleDebug
```
