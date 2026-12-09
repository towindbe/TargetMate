// Checks that the "fly it yourself" mode flies by the app's own numbers. Run with: node tests/flymode.test.js
//
// The reference functions are taken from www/index.html itself, not copied, so this fails if the app's
// calculation and the flight mode ever drift apart.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createFlyCore } = require('../www/flymode.js');

// ---------- Load the app's functions ----------
const lines = fs.readFileSync(path.join(__dirname, '../www/index.html'), 'utf8').split(/\r?\n/);
function grab(start, end) {
  const from = lines.findIndex(l => l.startsWith(start));
  assert.ok(from >= 0, `not found in index.html: ${start}`);
  if (lines[from].endsWith('}') || lines[from].endsWith(';')) return lines[from];
  return lines.slice(from, lines.indexOf(end, from) + 1).join('\n');
}
const FUNCTIONS = ['destPoint', 'norm', 'distanceM', 'legTimeFromAlt', 'getLandingHeading', 'legAltRangeFt',
  'legWindSegments', 'windComponents', 'crabAngleDeg', 'correctedLegDistance', 'backwardLeg', 'computeVariant',
  'estimateFromWingload'];
const app = new Function(`
  let state;
  ${grab('const M_PER_FT')}
  ${grab('const WINGLOAD_TABLE', '];')}
  ${FUNCTIONS.map(n => grab(`function ${n}(`, '}')).join('\n')}
  return { setState: s => { state = s; }, M_PER_FT, ${FUNCTIONS.join(', ')} };
`)();
const core = createFlyCore(app);

// ---------- Helpers ----------
const DT = 1 / 120;

function makeState({ windKmh = 15, windDir = 270, weightKg = 80, landing = null, hand = 'left', turnCostFt = 100, extraLayers = null, lat = 52.5 }) {
  const est = app.estimateFromWingload(weightKg, 190);
  const state = {
    target: [lat, 13.4], windDir, landingIntoWind: landing === null, landingHeadingManual: landing || 0, hand,
    perf: { windSpeedKmh: windKmh, fwdSpeedKmh: est.fwdKmh, sinkRateMs: est.sinkMs },
    altitudes: { downwind: 1000, base: 500, final: 250 }, turnCostFt,
    windLayers: { enabled: !!extraLayers, extraLayers: extraLayers || [] }
  };
  app.setState(state);
  return state;
}

// Straight flight in fixed steps down to a given altitude. 'corrected' sets the nose to the crab angle
// for the wind in the current layer, 'uncorrected' keeps it on the leg's heading.
function flyLeg(flight, cfg, course, toFt, corrected) {
  while (!flight.landed && flight.altFt > toFt + 1e-9) {
    const wind = core.windAt(cfg, flight.altFt);
    const crab = corrected ? app.crabAngleDeg(cfg.fwdMs, app.windComponents(course, wind.windMs, wind.dirDeg).cross) || 0 : 0;
    flight.headingDeg = app.norm(course + crab);
    const nextFt = Math.max(toFt, wind.altFt);
    if (nextFt === 0) { core.advance(flight, cfg, 0, DT); continue; } // touchdown is the core's own job
    core.advance(flight, cfg, 0, Math.min(DT, (flight.altFt - nextFt) * app.M_PER_FT / cfg.sinkMs));
    if (Math.abs(flight.altFt - nextFt) < 1e-9) flight.altFt = nextFt;
  }
}

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }

// ---------- Tests ----------
test('planned pattern flown without steering error lands where the app says', () => {
  let cases = 0, worstM = 0, worstS = 0;
  for (const mode of ['uncorrected', 'corrected'])
  for (const windKmh of [0, 8, 15, 22])
  for (const windDir of [0, 45, 137, 270])
  for (const weightKg of [50, 80, 110, 150])
  for (const turnCostFt of [0, 100])
  for (const hand of ['left', 'right'])
  for (const landing of [null, 20])
  for (const layered of [false, true]) {
    const extraLayers = layered ? [
      { altFt: 700, dirDeg: app.norm(windDir + 70), speedKmh: windKmh * 1.08 },
      { altFt: 330, dirDeg: app.norm(windDir + 40), speedKmh: windKmh * 1.05 }
    ] : null;
    const state = makeState({ windKmh, windDir, weightKg, turnCostFt, hand, landing, extraLayers });
    const plan = app.computeVariant(mode);
    const cfg = core.configFromState(state);
    const flight = core.createFlight(plan.p3, state.altitudes.downwind, plan.legs[0].heading);
    const corrected = mode === 'corrected';
    flyLeg(flight, cfg, plan.legs[0].heading, state.altitudes.base, corrected);
    flight.altFt -= turnCostFt; // the plan's turns: altitude only, no time or distance
    flyLeg(flight, cfg, plan.legs[1].heading, state.altitudes.final, corrected);
    flight.altFt -= turnCostFt;
    flyLeg(flight, cfg, plan.legs[2].heading, 0, corrected);
    assert.ok(flight.landed);
    worstM = Math.max(worstM, app.distanceM(core.position(flight), plan.p0));
    worstS = Math.max(worstS, Math.abs(flight.timeS - plan.legs.reduce((sum, l) => sum + l.timeS, 0)));
    cases++;
  }
  console.log(`     ${cases} cases, worst landing point error ${(worstM * 100).toFixed(1)} cm, worst time error ${worstS.toExponential(1)} s`);
  // What's left is the flat-plane lat/lon conversion being applied in a different order, not the flight.
  assert.ok(worstM < 0.1, `landing point off by ${worstM} m`);
  assert.ok(worstS < 1e-6, `flight time off by ${worstS} s`);
});

test('prediction matches flying straight on, across wind layers', () => {
  const state = makeState({ extraLayers: [{ altFt: 400, dirDeg: 10, speedKmh: 25 }] });
  const cfg = core.configFromState(state);
  const flight = core.createFlight(state.target, 1000, 123);
  const path = core.predict(flight, cfg);
  assert.equal(path.length, 3); // here, layer boundary, ground
  assert.equal(flight.altFt, 1000); // predicting must not move the real canopy
  while (!flight.landed) core.advance(flight, cfg, 0, DT);
  assert.ok(app.distanceM(core.position(flight), path[2]) < 1e-3);
});

test('a 90° turn costs the configured altitude on top of normal sinking', () => {
  const cfg = core.configFromState(makeState({ turnCostFt: 100 }));
  const flight = core.createFlight([52.5, 13.4], 1000, 350);
  const seconds = 90 / cfg.turnRateDegS;
  for (let i = 0; i < Math.round(seconds / DT); i++) core.advance(flight, cfg, 1, DT);
  assert.ok(Math.abs(core.angleDiff(flight.headingDeg, 80)) < 1e-6);
  const expectedFt = 1000 - 100 - cfg.sinkMs * seconds / app.M_PER_FT;
  assert.ok(Math.abs(flight.altFt - expectedFt) < 1e-6);
});

// Flies a list of [turn, seconds] with the turn log running, then straight to the ground.
function flyLogged(state, script) {
  const plan = app.computeVariant('uncorrected');
  const cfg = core.configFromState(state);
  const [downwind, base, final] = plan.legs.map(l => l.heading);
  const flight = core.createFlight(plan.p3, state.altitudes.downwind, downwind);
  const log = core.createTurnLog({ downwind, base, final });
  const step = turn => { log.update(flight, turn, DT); core.advance(flight, cfg, turn, DT); };
  const starts = [];
  script.forEach(([turn, until]) => {
    if (turn) { starts.push(flight.altFt); for (let i = 0; i < Math.round(until / DT); i++) step(turn); }
    else while (!flight.landed && flight.altFt > until) step(0);
  });
  while (!flight.landed) step(0);
  return { plan, flight, log, starts };
}

test('turn altitudes are logged where steering began', () => {
  for (const [hand, dir] of [['left', -1], ['right', 1]]) {
    const { log, starts } = flyLogged(makeState({ hand }), [[0, 500], [dir, 3], [0, 250], [dir, 3]]);
    assert.deepEqual([log.baseFt, log.finalFt], starts);
  }
});

test('a full circle on downwind is not mistaken for base and final', () => {
  const { log, starts } = flyLogged(makeState({ turnCostFt: 0 }), [[0, 900], [1, 12], [0, 500], [-1, 3], [0, 250], [-1, 3]]);
  assert.deepEqual([log.baseFt, log.finalFt], starts.slice(1));
});

test('skipped turns stay empty', () => {
  const { log } = flyLogged(makeState({}), []);
  assert.deepEqual([log.baseFt, log.finalFt], [null, null]);
});

test('turn cues come at the planned altitudes and point the right way', () => {
  for (const [hand, dir] of [['left', -1], ['right', 1]]) {
    const state = makeState({ hand });
    state.altitudes = { downwind: 1200, base: 600, final: 300 }; // not the defaults: nothing may be hard-coded
    const cfg = core.configFromState(state);
    const [downwind, base, final] = app.computeVariant('uncorrected').legs.map(l => l.heading);
    const cue = (altFt, heading) => core.turnCue(core.createFlight(state.target, altFt, heading), cfg, state.altitudes, { downwind, base, final }, 5, 4);
    const ftPerS = cfg.sinkMs / app.M_PER_FT;
    assert.equal(cue(600 + 5.1 * ftPerS, downwind), null);
    const soon = cue(600 + 3 * ftPerS, downwind);
    assert.deepEqual([soon.leg, soon.due, soon.dir, Math.round(soon.inS)], ['base', false, dir, 3]);
    const due = cue(600, downwind);
    assert.deepEqual([due.leg, due.due, due.dir], ['base', true, dir]);
    assert.equal(cue(600, base), null); // already turned
    assert.equal(cue(600 - 4.1 * ftPerS, downwind), null);
    assert.deepEqual([cue(300, base).leg, cue(300, base).due, cue(300, base).dir], ['final', true, dir]);
    assert.equal(cue(300, downwind).dir, dir); // base was skipped
    assert.equal(cue(300, final), null);
  }
});

test('hand-flown turns at the planned altitudes end up near the target', () => {
  const { plan, flight } = flyLogged(makeState({}), [[0, 500], [-1, 3], [0, 250], [-1, 3]]);
  const missM = app.distanceM(core.position(flight), plan.p0);
  console.log(`     ${missM.toFixed(0)} m off, because real turns take space and the plan's don't`);
  assert.ok(missM < 35);
});

console.log(`\n${passed} tests passed`);
