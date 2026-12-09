// "Fly it yourself" mode - steer a canopy through the pattern by hand.
//
// Deliberately contains no flight model of its own: airspeed, sink rate, wind (including the layered
// wind option) and altitude loss per turn are all read from the app, and the wind triangle goes through
// the app's own windComponents(). With constant values per wind layer, position is linear in time, so
// stepping it gives the same landing point as the closed formulas in computeVariant() - see
// tests/flymode.test.js, which checks exactly that against the functions in index.html.
//
// The single quantity the app doesn't have is how fast a canopy turns (TURN_RATE_DEG_S). In a turn the
// canopy keeps flying and sinking normally, and *additionally* loses the app's "altitude loss per turn"
// in proportion to the angle turned. The plan treats turns as instant, so the faster the turn rate, the
// closer a hand-flown pattern gets to the plan.

const TURN_RATE_DEG_S = 30;

// ---------- Core (no DOM, no Leaflet - also runs in Node) ----------
function createFlyCore({ windComponents, destPoint, norm, M_PER_FT }) {
  // Frozen copy of everything the flight depends on.
  function configFromState(state) {
    const layers = [{ altFt: 0, dirDeg: state.windDir, speedKmh: state.perf.windSpeedKmh }]
      .concat(state.windLayers.enabled ? state.windLayers.extraLayers : [])
      .map(l => ({ altFt: l.altFt, dirDeg: l.dirDeg, windMs: l.speedKmh / 3.6 }))
      .sort((a, b) => a.altFt - b.altFt);
    return {
      fwdMs: state.perf.fwdSpeedKmh / 3.6,
      sinkMs: state.perf.sinkRateMs,
      turnCostFt: state.turnCostFt,
      turnRateDegS: TURN_RATE_DEG_S,
      layers
    };
  }

  function createFlight(origin, altFt, headingDeg) {
    return { origin, north: 0, east: 0, altFt, headingDeg: norm(headingDeg), timeS: 0, landed: altFt <= 0 };
  }

  // Same step function as legWindSegments(): a layer applies from its own altitude up to the next one.
  // Exactly on a boundary the canopy is about to descend into the lower layer, so that one counts.
  function windAt(cfg, altFt) {
    let layer = cfg.layers[0];
    cfg.layers.forEach(l => { if (altFt > l.altFt) layer = l; });
    return layer;
  }

  function groundVelocity(cfg, altFt, headingDeg) {
    const wind = windAt(cfg, altFt);
    const { along, cross } = windComponents(headingDeg, wind.windMs, wind.dirDeg);
    const rad = headingDeg * Math.PI / 180;
    const fwd = cfg.fwdMs + along;
    return {
      north: fwd * Math.cos(rad) - cross * Math.sin(rad),
      east: fwd * Math.sin(rad) + cross * Math.cos(rad)
    };
  }

  // turn: -1 left, 0 straight, 1 right
  function sinkRateMs(cfg, turn) {
    return cfg.sinkMs + Math.abs(turn) * cfg.turnRateDegS / 90 * cfg.turnCostFt * M_PER_FT;
  }

  // Advances by dt seconds, split exactly at wind layer boundaries and at touchdown. Exact for any dt
  // in straight flight; in a turn the arc is approximated by its mid-step heading.
  function advance(flight, cfg, turn, dt, onBoundary) {
    const sinkFtS = sinkRateMs(cfg, turn) / M_PER_FT;
    let left = dt;
    while (left > 0 && !flight.landed) {
      const floorFt = Math.max(0, windAt(cfg, flight.altFt).altFt);
      const toFloor = (flight.altFt - floorFt) / sinkFtS;
      const h = Math.min(left, toFloor);
      const dHeading = turn * cfg.turnRateDegS * h;
      const v = groundVelocity(cfg, flight.altFt, flight.headingDeg + dHeading / 2);
      flight.north += v.north * h;
      flight.east += v.east * h;
      flight.timeS += h;
      flight.headingDeg = norm(flight.headingDeg + dHeading);
      if (toFloor <= left) {
        flight.altFt = floorFt;
        flight.landed = floorFt === 0;
        if (onBoundary) onBoundary(flight);
      } else {
        flight.altFt -= sinkFtS * h;
      }
      left -= h;
    }
  }

  function position(flight) {
    const p = destPoint(flight.origin[0], flight.origin[1], 0, flight.north);
    return destPoint(p[0], p[1], 90, flight.east);
  }

  // Path flown from here to the ground without any further steering.
  function predict(flight, cfg) {
    const ghost = { ...flight };
    const path = [position(ghost)];
    advance(ghost, cfg, 0, Infinity, () => path.push(position(ghost)));
    return path;
  }

  function angleDiff(a, b) { return norm(a - b + 180) - 180; }

  // Notes the altitude at which the turns onto base and final were started, to compare with the plan.
  // A turn counts once the nose is within 45° of the new leg's heading, but is logged with the altitude
  // where steering began. Flying back to the downwind heading (e.g. a full circle) starts over.
  function createTurnLog(headings) {
    const log = { baseFt: null, finalFt: null };
    let startFt = null, dir = 0, idleS = 0, lastStart = null, sector = 'downwind';
    log.update = (flight, turn, dt) => {
      if (turn !== 0) {
        // Short releases within one turn are still the same turn.
        if (startFt === null || turn !== dir || idleS > 1) startFt = flight.altFt;
        dir = turn; idleS = 0;
      } else {
        idleS += dt;
      }
      const now = ['downwind', 'base', 'final'].find(k => Math.abs(angleDiff(flight.headingDeg, headings[k])) < 45);
      if (!now || now === sector) return;
      sector = now;
      if (now === 'downwind') {
        log.baseFt = log.finalFt = lastStart = null;
        return;
      }
      // One continuous turn through base onto final has no second start - use the current altitude then.
      const altFt = startFt === lastStart ? flight.altFt : startFt;
      if (now === 'base') {
        if (log.baseFt === null) log.baseFt = altFt;
        log.finalFt = null;
      } else if (log.finalFt === null) {
        log.finalFt = altFt;
      }
      lastStart = startFt;
    };
    return log;
  }

  // Which planned turn is coming up (or due), judged by altitude alone, as the plan defines it. Shown from
  // leadS seconds before the planned altitude until the nose has come round, at most holdS seconds after.
  function turnCue(flight, cfg, altitudes, headings, leadS, holdS) {
    const isOn = leg => Math.abs(angleDiff(flight.headingDeg, headings[leg])) < 45;
    for (const leg of ['final', 'base']) { // final first: the later turn wins if both windows overlap
      const inS = (flight.altFt - altitudes[leg]) * M_PER_FT / cfg.sinkMs;
      if (inS > leadS || inS < -holdS) continue;
      if (isOn(leg) || isOn('final')) return null;
      const diff = angleDiff(headings[leg], flight.headingDeg);
      // Straight from downwind to final is 180° either way - then keep to the pattern's own side.
      const dir = Math.sign(Math.abs(diff) > 135 ? angleDiff(headings.base, headings.downwind) : diff);
      return { leg, inS, due: inS <= 0, dir };
    }
    return null;
  }

  return { turnCue, configFromState, createFlight, windAt, groundVelocity, sinkRateMs, advance, position, predict, angleDiff, createTurnLog };
}

if (typeof module !== 'undefined') module.exports = { createFlyCore, TURN_RATE_DEG_S };

// ---------- Map mode (browser only) ----------
// Uses index.html's globals (state, map, computeVariant, ...), read-only. Everything drawn or added here
// belongs to this module and is removed again on exit; nothing is written to the saved state.
if (typeof document !== 'undefined') (function () {
  const core = createFlyCore({ windComponents, destPoint, norm, M_PER_FT });
  const STEP_S = 1 / 120;
  const SPEEDS = [1, 2, 4];
  const COLOR = '#FFFFFF';

  const TEXT = {
    de: {
      alt: 'Höhe', speed: 'Über Grund', sink: 'Sinken', dist: 'Zum Ziel', wind: 'Wind',
      start: 'Start', pause: 'Pause', resume: 'Weiter', restart: 'Neustart', exit: 'Beenden', again: 'Nochmal fliegen',
      left: 'Nach links lenken', right: 'Nach rechts lenken', tempo: 'Tempo', startAlt: 'Starthöhe', lower: 'Niedriger starten', higher: 'Höher starten',
      cueSoon: { base: s => `In ${s} s in den Queranflug drehen`, final: s => `In ${s} s in den Endanflug drehen` },
      cueNow: { base: 'Jetzt in den Queranflug drehen', final: 'Jetzt in den Endanflug drehen' },
      introTitle: 'Selbst fliegen',
      intro: 'Halte ◀ oder ▶ gedrückt (Tastatur: ← →), um zu lenken. Das Kreuz zeigt, wo du landest, wenn du nicht mehr lenkst. Der orange Pfeil zeigt, wohin du dich wirklich bewegst.',
      note: 'Vereinfachtes Trainingsmodell ohne Bremse und Flare. Kein Ersatz für Einweisung und eigene Einschätzung vor Ort.',
      landed: d => `Gelandet, ${d} vom Ziel`, short: 'zu kurz', long: 'zu weit', leftOf: 'links', rightOf: 'rechts',
      windDev: 'Abweichung vom Wind', landDev: 'Abweichung Landerichtung', time: 'Flugzeit',
      baseTurn: 'Eindrehen Queranflug', finalTurn: 'Eindrehen Endanflug', plan: 'Plan', you: 'Du', notFlown: 'nicht geflogen',
      needTarget: 'Setze zuerst einen Zielpunkt auf der Karte.',
      tooWindy: 'Der Wind ist mindestens so stark wie die Vorwärtsfahrt. So lässt sich das Pattern nicht fliegen.',
      badValues: 'Vorwärtsfahrt, Sinkrate und Einstiegshöhe müssen größer als 0 sein.'
    },
    en: {
      alt: 'Altitude', speed: 'Groundspeed', sink: 'Sink rate', dist: 'To target', wind: 'Wind',
      start: 'Start', pause: 'Pause', resume: 'Resume', restart: 'Restart', exit: 'Exit', again: 'Fly again',
      left: 'Steer left', right: 'Steer right', tempo: 'Speed', startAlt: 'Start altitude', lower: 'Start lower', higher: 'Start higher',
      cueSoon: { base: s => `Turn to base in ${s} s`, final: s => `Turn to final in ${s} s` },
      cueNow: { base: 'Turn to base now', final: 'Turn to final now' },
      introTitle: 'Fly it yourself',
      intro: 'Hold ◀ or ▶ (keyboard: ← →) to steer. The cross shows where you land if you stop steering now. The orange arrow shows where you are actually moving.',
      note: 'Simplified training model without brakes or flare. Not a substitute for a briefing and your own judgement on site.',
      landed: d => `Landed ${d} from target`, short: 'short', long: 'long', leftOf: 'left', rightOf: 'right',
      windDev: 'Off the wind line', landDev: 'Off the landing direction', time: 'Flight time',
      baseTurn: 'Turn to base', finalTurn: 'Turn to final', plan: 'Plan', you: 'You', notFlown: 'not flown',
      needTarget: 'Set a target point on the map first.',
      tooWindy: 'The wind is at least as strong as the forward speed. The pattern cannot be flown like this.',
      badValues: 'Forward speed, sink rate and entry altitude must be greater than 0.'
    }
  };
  let tx = TEXT.en;

  const css = document.createElement('style');
  css.textContent = `
    .fly-btn{
      position:absolute;top:58px;left:58px;z-index:990;height:38px;padding:0 14px;border-radius:8px;
      background:rgba(18,22,29,.92);border:1px solid var(--amber);color:var(--amber);cursor:pointer;
      font-family:var(--sans);font-size:13px;font-weight:600;backdrop-filter:blur(4px);white-space:nowrap;
    }
    .fly-btn:hover{background:var(--amber);color:#1a1204;}
    body.flying #panel{display:none;}
    body.flying #mapWrap > :not(#map):not(#windStreaksCanvas):not(#flyOverlay){display:none !important;}
    body.flying .leaflet-control-zoom{display:none;}
    /* the plan's own canopy symbols would cover the one being flown - its lines and altitudes stay */
    body.flying .leaflet-marker-pane .canopy-icon:not(.fly-canopy){display:none;}
    #flyOverlay{
      position:absolute;inset:0;z-index:1600;touch-action:none;user-select:none;-webkit-user-select:none;
      -webkit-touch-callout:none;-webkit-tap-highlight-color:transparent;font-family:var(--sans);color:var(--text);
    }
    #flyOverlay button{
      min-width:44px;height:44px;border-radius:8px;background:rgba(18,22,29,.92);border:1px solid var(--line);
      color:var(--text);font-family:var(--sans);font-size:13px;font-weight:600;cursor:pointer;touch-action:none;
      padding:0 10px;white-space:nowrap;
    }
    #flyOverlay button.fly-primary{background:var(--amber);border-color:var(--amber);color:#1a1204;}
    #flyOverlay [hidden]{display:none !important;}
    .fly-hud{
      position:absolute;top:12px;left:12px;right:68px;max-width:560px;display:grid;
      grid-template-columns:repeat(5,minmax(0,1fr));gap:4px 10px;
      background:rgba(18,22,29,.88);border:1px solid var(--line);border-radius:8px;padding:8px 12px;
    }
    .fly-hud span{display:block;font-size:11px;color:#A9B4C4;white-space:nowrap;}
    .fly-hud b{display:block;font-family:var(--mono);font-size:14px;font-weight:600;white-space:nowrap;}
    .fly-hud i{display:inline-block;font-style:normal;}
    #flyOverlay .fly-exit{position:absolute;top:12px;right:12px;font-size:18px;padding:0;}
    .fly-bottom{
      position:absolute;left:12px;right:12px;bottom:calc(20px + env(safe-area-inset-bottom,0px));
      display:flex;align-items:flex-end;justify-content:space-between;gap:8px;pointer-events:none;
    }
    .fly-bottom button{pointer-events:auto;}
    #flyOverlay .fly-steer{flex:none;width:84px;height:84px;border-radius:50%;font-size:28px;padding:0;}
    #flyOverlay .fly-steer.held{background:var(--amber);border-color:var(--amber);color:#1a1204;}
    .fly-start-alt{display:flex;align-items:center;gap:8px;margin:0 0 10px;}
    .fly-start-alt span{flex:1;font-weight:600;}
    .fly-start-alt b{min-width:76px;text-align:center;font-family:var(--mono);font-size:15px;}
    #flyOverlay .fly-start-alt button{font-size:20px;background:var(--panel-2);}
    #flyOverlay button:disabled{opacity:.35;cursor:default;}
    .fly-cue{
      position:absolute;left:50%;transform:translateX(-50%);max-width:calc(100% - 24px);white-space:nowrap;
      background:rgba(18,22,29,.94);border:2px solid var(--amber);color:var(--amber);border-radius:8px;
      padding:7px 14px;font-size:15px;font-weight:700;pointer-events:none;
    }
    .fly-cue.due{background:#D92D2D;border-color:#fff;color:#fff;}
    #flyOverlay .fly-steer.cue{border:3px solid var(--amber);color:var(--amber);}
    #flyOverlay .fly-steer.cue.due{border-color:#fff;background:#D92D2D;color:#fff;}
    #flyOverlay .fly-steer.cue.held{background:var(--amber);color:#1a1204;}
    @keyframes flyCuePulse{50%{opacity:.45;}}
    @media (prefers-reduced-motion:no-preference){
      .fly-corner,#flyOverlay .fly-steer.cue.due:not(.held){animation:flyCuePulse .7s ease-in-out infinite;}
    }
    .fly-mid{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;flex:1;}
    .fly-card{
      position:absolute;left:50%;transform:translateX(-50%);bottom:calc(128px + env(safe-area-inset-bottom,0px));
      width:min(400px,calc(100% - 24px));max-height:calc(100% - 230px);overflow-y:auto;
      background:rgba(18,22,29,.94);border:1px solid var(--line);border-radius:10px;padding:14px 16px;font-size:13px;line-height:1.5;
    }
    .fly-card h3{margin:0 0 6px;font-size:15px;color:var(--amber);}
    .fly-card p{margin:0 0 8px;}
    .fly-card .fly-note{margin:0;color:#A9B4C4;font-size:11.5px;}
    .fly-card table{width:100%;border-collapse:collapse;margin-bottom:8px;}
    .fly-card th,.fly-card td{text-align:right;padding:4px 0 4px 8px;border-top:1px solid var(--line);font-weight:400;font-variant-numeric:tabular-nums;}
    .fly-card th:first-child,.fly-card td:first-child{text-align:left;padding-left:0;color:#A9B4C4;}
    .fly-card thead th{border-top:none;color:#A9B4C4;font-size:11.5px;}
    .fly-result{bottom:calc(76px + env(safe-area-inset-bottom,0px));max-height:calc(100% - 180px);}
    @media (max-width:760px) and (min-height:481px){
      .fly-hud{grid-template-columns:repeat(3,minmax(0,1fr));}
    }
    @media (max-height:480px){
      .fly-card{bottom:76px;max-height:calc(100% - 156px);width:min(400px,calc(100% - 220px));}
      .fly-result{left:12px;transform:none;bottom:12px;max-height:calc(100% - 88px);width:min(330px,45%);}
      .fly-landed .fly-bottom{justify-content:flex-end;}
      .fly-landed .fly-mid{flex:none;}
    }
  `;
  document.head.appendChild(css);

  let session = null; // everything that exists only while the mode is open

  // ---------- Formatting, in the units chosen in the app ----------
  const fmtAlt = ft => `${Math.round(ftToAltDisplay(ft))} ${state.unit}`;
  const fmtDist = m => `${Math.round(mToDisplay(m))} ${state.unit}`;
  const fmtSpeed = ms => `${Math.round(kmhToSpeedDisplay(ms * 3.6))} ${state.speedUnit === 'kn' ? 'kn' : 'km/h'}`;
  const fmtSink = ms => state.sinkUnit === 'ftmin' ? `${Math.round(sinkToDisplay(ms))} ft/min` : `${ms.toFixed(1)} m/s`;

  // ---------- Enter / exit ----------
  function enter() {
    if (session) return;
    tx = TEXT[state.lang] || TEXT.en;
    if (!hasUserTarget) { showMapToast(tx.needTarget); return; }
    if (!(state.perf.fwdSpeedKmh > 0 && state.perf.sinkRateMs > 0 && state.altitudes.downwind > 0)) { showMapToast(tx.badValues); return; }
    if (windExceedsForward()) { showMapToast(tx.tooWindy); return; }

    const plan = computeVariant('uncorrected'); // the path the map's "Entry" point belongs to
    const heading = name => plan.legs.find(l => l.name === name).heading;
    session = {
      plan,
      cfg: core.configFromState(state),
      headings: { downwind: heading('downwind'), base: heading('base'), final: heading('final') },
      view: { center: map.getCenter(), zoom: map.getZoom(), zoomSnap: map.options.zoomSnap },
      layers: [], keys: new Set(), pointers: new Map(),
      speed: 1, startFt: state.altitudes.downwind, raf: null
    };
    map.options.zoomSnap = 0; // fit the pattern exactly - whole zoom levels can leave it half as big on a phone
    document.body.classList.add('flying');
    if (document.activeElement) document.activeElement.blur();
    buildOverlay();
    buildLayers();
    map.invalidateSize({ animate: false });
    reset();

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', interrupt);
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', interrupt);
  }

  function exit() {
    if (!session) return;
    cancelAnimationFrame(session.raf);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', interrupt);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', interrupt);
    const { layers, ui, view } = session;
    session = null;
    layers.reverse().forEach(l => map.removeLayer(l)); // the lines before their renderer
    ui.root.remove();
    document.body.classList.remove('flying');
    map.options.zoomSnap = view.zoomSnap;
    map.invalidateSize({ animate: false });
    map.setView(view.center, view.zoom, { animate: false });
  }

  // ---------- UI ----------
  function buildOverlay() {
    const root = document.createElement('div');
    root.id = 'flyOverlay';
    root.innerHTML = `
      <div class="fly-hud">
        <div><span>${tx.alt}</span><b data-f="alt"></b></div>
        <div><span>${tx.speed}</span><b data-f="speed"></b></div>
        <div><span>${tx.sink}</span><b data-f="sink"></b></div>
        <div><span>${tx.dist}</span><b data-f="dist"></b></div>
        <div><span>${tx.wind}</span><b><i data-f="windArrow">↑</i> <i data-f="wind"></i></b></div>
      </div>
      <div class="fly-cue" data-f="cue" hidden></div>
      <button type="button" class="fly-exit" data-f="exit" aria-label="${tx.exit}" title="${tx.exit}">✕</button>
      <div class="fly-card" data-f="intro">
        <h3>${tx.introTitle}</h3>
        <div class="fly-start-alt">
          <span>${tx.startAlt}</span>
          <button type="button" data-f="lower" aria-label="${tx.lower}">−</button>
          <b data-f="startAlt"></b>
          <button type="button" data-f="higher" aria-label="${tx.higher}">+</button>
        </div>
        <p>${tx.intro}</p><p class="fly-note">${tx.note}</p>
      </div>
      <div class="fly-card fly-result" data-f="result" role="status" hidden></div>
      <div class="fly-bottom">
        <button type="button" class="fly-steer" data-f="left" aria-label="${tx.left}">◀</button>
        <div class="fly-mid">
          <button type="button" class="fly-primary" data-f="play"></button>
          <button type="button" data-f="restart"></button>
          <button type="button" data-f="tempo" title="${tx.tempo}"></button>
        </div>
        <button type="button" class="fly-steer" data-f="right" aria-label="${tx.right}">▶</button>
      </div>`;
    const ui = { root };
    root.querySelectorAll('[data-f]').forEach(el => { ui[el.dataset.f] = el; });
    session.ui = ui;
    mapWrapEl.appendChild(root);

    root.addEventListener('contextmenu', e => e.preventDefault()); // long press on touch screens
    // Drop focus after a mouse/touch click, so the space bar is the pause key again.
    root.addEventListener('click', e => { if (e.detail > 0 && document.activeElement) document.activeElement.blur(); });
    ui.exit.addEventListener('click', exit);
    ui.play.addEventListener('click', togglePlay);
    ui.restart.addEventListener('click', reset);
    ui.tempo.addEventListener('click', () => {
      session.speed = SPEEDS[(SPEEDS.indexOf(session.speed) + 1) % SPEEDS.length];
      updateButtons();
    });
    ui.lower.addEventListener('click', () => changeStartAlt(-1));
    ui.higher.addEventListener('click', () => changeStartAlt(1));
    [[ui.left, -1], [ui.right, 1]].forEach(([btn, dir]) => {
      btn.addEventListener('pointerdown', e => {
        e.preventDefault();
        session.pointers.set(e.pointerId, dir);
        // Keeps the button held when the finger slides off it.
        try { btn.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
        updateHeld();
      });
      ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => btn.addEventListener(type, e => {
        if (!session) return;
        session.pointers.delete(e.pointerId);
        updateHeld();
      }));
    });
  }

  function buildLayers() {
    if (!map.getPane('flyPane')) {
      map.createPane('flyPane').style.zIndex = 590; // above the plan's lines, below all markers
      map.getPane('flyPane').style.pointerEvents = 'none';
    }
    const add = layer => { session.layers.push(layer.addTo(map)); return layer; };
    const renderer = add(L.svg({ pane: 'flyPane' })); // own one, so it goes away with the rest on exit
    const line = (opts, pts = []) => add(L.polyline(pts, { renderer, pane: 'flyPane', interactive: false, color: COLOR, ...opts }));
    // The plan has to stay visible for comparison, even if its plot is switched off in the sidebar.
    if (!state.plots.uncorrected) {
      session.plan.legs.forEach(l => line({ color: l.hex, weight: 3.5, opacity: 0.9 }, [l.from, l.to]));
    }
    session.trailCasing = line({ color: '#0B0E13', weight: 6, opacity: 0.55 });
    session.trail = line({ weight: 3 });
    session.predCasing = line({ color: '#0B0E13', weight: 5, opacity: 0.4 });
    session.pred = line({ weight: 2, dashArray: '6 7' });
    session.arrow = line({ weight: 3, color: '#FF7A1A' });
    session.corner = add(L.circleMarker(session.plan.p2, { renderer, pane: 'flyPane', interactive: false, className: 'fly-corner', radius: 16, weight: 4, fill: false, opacity: 0 }));
    session.cross = add(crossMarker(session.plan.p3, COLOR));
    session.canopy = add(canopyMarker(session.plan.p3, 0, COLOR));
    session.canopy.getElement().firstElementChild.classList.add('fly-canopy');
    session.cross.setZIndexOffset(900);
    session.canopy.setZIndexOffset(1000);
  }

  // From the pattern's entry altitude up to the opening altitude set in the app, always above the entry point.
  function maxStartFt() { return Math.max(state.altitudes.downwind, state.openingAltFt); }
  function changeStartAlt(dir) {
    const step = state.unit === 'm' ? 100 : 250;
    const now = ftToAltDisplay(session.startFt) / step;
    // Next round value, so an odd entry or opening altitude doesn't carry through.
    const next = altDisplayToFt((dir > 0 ? Math.floor(now + 1e-6) + 1 : Math.ceil(now - 1e-6) - 1) * step);
    session.startFt = Math.min(maxStartFt(), Math.max(state.altitudes.downwind, next));
    reset();
  }

  function updateButtons() {
    const { ui, started, running, flight: { landed } } = session;
    ui.root.classList.toggle('fly-landed', landed);
    ui.play.textContent = running ? tx.pause : started ? tx.resume : tx.start;
    ui.tempo.textContent = `${session.speed}×`;
    ui.startAlt.textContent = fmtAlt(session.startFt);
    ui.lower.disabled = session.startFt <= state.altitudes.downwind;
    ui.higher.disabled = session.startFt >= maxStartFt();
    ui.restart.textContent = landed ? tx.again : tx.restart;
    ui.restart.classList.toggle('fly-primary', landed);
    ui.intro.hidden = started; // start altitude is only a choice before the flight
    ui.restart.hidden = !started;
    ui.play.hidden = ui.tempo.hidden = ui.left.hidden = ui.right.hidden = landed;
  }

  // ---------- Steering ----------
  function currentTurn() {
    const held = [...session.pointers.values()];
    const left = session.keys.has('ArrowLeft') || held.includes(-1);
    const right = session.keys.has('ArrowRight') || held.includes(1);
    return (right ? 1 : 0) - (left ? 1 : 0);
  }
  function updateHeld() {
    const turn = currentTurn();
    session.ui.left.classList.toggle('held', turn < 0);
    session.ui.right.classList.toggle('held', turn > 0);
  }
  function releaseAll() {
    session.keys.clear();
    session.pointers.clear();
    updateHeld();
  }
  // Captured on window and stopped there, so Leaflet's own arrow-key panning never sees these.
  function onKeyDown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      session.keys.add(e.key);
      updateHeld();
    } else if (e.key === ' ') {
      if (e.target.closest && e.target.closest('button')) return; // a focused button handles space itself
      if (!e.repeat) togglePlay();
    } else if (e.key === 'Escape') {
      exit();
    } else if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }
  function onKeyUp(e) {
    if (session.keys.delete(e.key)) updateHeld();
  }

  // ---------- Flight ----------
  function reset() {
    const s = session;
    cancelAnimationFrame(s.raf);
    s.flight = core.createFlight(s.plan.p3, s.startFt, s.headings.downwind);
    s.turnLog = core.createTurnLog(s.headings);
    s.running = s.started = false;
    s.acc = 0; s.lastT = null; s.nextTrailS = 0; s.closeUp = false;
    releaseAll();
    s.trail.setLatLngs([]);
    s.trailCasing.setLatLngs([]);
    s.ui.result.hidden = true;
    updateButtons();
    draw(); // before fitView(), which measures the filled-in readout
    fitView();
  }

  function togglePlay() {
    const s = session;
    if (s.flight.landed) return;
    if (s.running) { pause(); return; }
    s.running = s.started = true;
    s.lastT = null;
    updateButtons();
    s.raf = requestAnimationFrame(frame);
  }
  function pause() {
    session.running = false;
    cancelAnimationFrame(session.raf);
    updateButtons();
    draw();
  }
  // Focus lost or tab hidden: key/pointer releases would be missed, so let go of everything and wait.
  function interrupt() {
    releaseAll();
    if (session.running) pause();
  }

  function frame(t) {
    const s = session;
    if (!s || !s.running) return;
    if (s.lastT !== null) s.acc += Math.min(0.1, Math.max(0, (t - s.lastT) / 1000)) * s.speed; // clamp: no jump after a stall
    s.lastT = t;
    const turn = currentTurn();
    while (s.acc >= STEP_S && !s.flight.landed) {
      s.turnLog.update(s.flight, turn, STEP_S);
      core.advance(s.flight, s.cfg, turn, STEP_S);
      s.acc -= STEP_S;
      if (s.flight.timeS >= s.nextTrailS || s.flight.landed) {
        const p = core.position(s.flight);
        s.trail.addLatLng(p);
        s.trailCasing.addLatLng(p);
        s.nextTrailS = s.flight.timeS + 0.2;
      }
    }
    if (s.flight.landed) { land(); return; }
    draw();
    // Halfway down the downwind leg, move in once on what's still ahead: base, final and the target.
    if (!s.closeUp && s.flight.altFt <= (state.altitudes.downwind + state.altitudes.base) / 2) {
      s.closeUp = true;
      fitView();
    }
    keepInView();
    s.raf = requestAnimationFrame(frame);
  }

  function draw() {
    const { flight, cfg, ui } = session;
    const pos = core.position(flight);
    const turn = session.running ? currentTurn() : 0;
    const v = core.groundVelocity(cfg, flight.altFt, flight.headingDeg);
    const groundMs = flight.landed ? 0 : Math.hypot(v.north, v.east);

    session.canopy.setLatLng(pos);
    session.canopy.getElement().firstElementChild.style.transform = `rotate(${flight.headingDeg}deg)`;

    const path = flight.landed ? [] : core.predict(flight, cfg);
    session.pred.setLatLngs(path);
    session.predCasing.setLatLngs(path);
    session.cross.setOpacity(flight.landed ? 0 : 1);
    if (path.length) session.cross.setLatLng(path[path.length - 1]);

    // Movement over ground: the arrow reaches as far as the canopy travels in the next 5 seconds.
    if (groundMs > 0.3) {
      const track = norm(Math.atan2(v.east, v.north) * 180 / Math.PI);
      const len = groundMs * 5;
      const tip = destPoint(pos[0], pos[1], track, len);
      const barb = side => destPoint(tip[0], tip[1], track + 180 + side, Math.min(10, len * 0.3));
      session.arrow.setLatLngs([[pos, tip], [barb(-30), tip, barb(30)]]);
    } else {
      session.arrow.setLatLngs([]);
    }

    drawCue();
    const wind = core.windAt(cfg, flight.altFt);
    ui.alt.textContent = fmtAlt(flight.altFt);
    ui.speed.textContent = fmtSpeed(groundMs);
    ui.sink.textContent = fmtSink(flight.landed ? 0 : core.sinkRateMs(cfg, turn));
    ui.dist.textContent = fmtDist(distanceM(pos, session.plan.p0));
    ui.wind.textContent = fmtSpeed(wind.windMs);
    ui.windArrow.style.transform = `rotate(${norm(wind.dirDeg + 180)}deg)`; // where it blows to, like the map's arrow
  }

  // Announces the planned turns: a banner, the button to hold, and a ring around the corner on the map.
  function drawCue() {
    const { flight, cfg, ui, plan } = session;
    const stretch = Math.sqrt(session.speed); // a bit earlier at higher speed, or it would only flash by
    const cue = session.started && !flight.landed
      ? core.turnCue(flight, cfg, state.altitudes, session.headings, 5 * stretch, 4 * stretch) : null;
    ui.cue.hidden = !cue;
    [[ui.left, -1], [ui.right, 1]].forEach(([btn, dir]) => {
      btn.classList.toggle('cue', !!cue && cue.dir === dir);
      btn.classList.toggle('due', !!cue && cue.due && cue.dir === dir);
    });
    if (!cue) { session.corner.setStyle({ opacity: 0 }); return; }
    const text = cue.due ? tx.cueNow[cue.leg] : tx.cueSoon[cue.leg](Math.ceil(cue.inS));
    ui.cue.textContent = cue.dir < 0 ? `◀ ${text}` : `${text} ▶`;
    ui.cue.classList.toggle('due', cue.due);
    ui.cue.style.top = `${hudHeight() + 20}px`;
    session.corner.setLatLng(cue.leg === 'base' ? plan.p2 : plan.p1);
    session.corner.setStyle({ opacity: 1, color: cue.due ? '#FF3B3B' : '#FFB020' });
  }

  // ---------- Map view ----------
  // Keeps clear of the readout on top and the buttons (or the result card) at the bottom.
  function hudHeight() {
    const { ui } = session;
    return ui.hudHeight || (ui.hudHeight = ui.root.querySelector('.fly-hud').offsetHeight);
  }
  function viewPadding() {
    const { ui } = session;
    const { landed } = session.flight;
    const height = map.getSize().y; // cached by Leaflet - measuring the DOM here would force a layout every frame
    const top = hudHeight() + (height <= 480 ? 36 : 76); // the turn banner sits below the readout
    const cardBeside = landed && height <= 480; // see the matching media query
    const bottom = cardBeside ? 80 : landed ? ui.result.offsetHeight + 96 : 124;
    const maxBottom = Math.max(40, height - top - 120);
    return { paddingTopLeft: [cardBeside ? ui.result.offsetWidth + 52 : 40, top], paddingBottomRight: [40, Math.min(bottom, maxBottom)] };
  }
  // With a high start the canopy can fly well away from the pattern. Zoom out then instead of panning, so
  // the target stays visible, with enough room around the canopy that this doesn't repeat all the time.
  function keepInView() {
    const pos = core.position(session.flight);
    const p = map.latLngToContainerPoint(pos);
    const size = map.getSize();
    const { paddingTopLeft: [left, top], paddingBottomRight: [right, bottom] } = viewPadding();
    const slack = 25;
    if (p.x >= left - slack && p.x <= size.x - right + slack && p.y >= top - slack && p.y <= size.y - bottom + slack) return;
    fitView([0, 90, 180, 270].map(b => destPoint(pos[0], pos[1], b, 200)));
  }
  function fitView(extra = []) {
    const { plan, trail, flight, closeUp, headings, cfg } = session;
    let others = [plan.p3, ...trail.getLatLngs()];
    if (closeUp && !flight.landed) {
      // Leaves room for the landing cross as it will be right after the planned turn to base.
      const onBase = core.createFlight(plan.p2, state.altitudes.base - state.turnCostFt, headings.base);
      others = [core.position(flight), ...core.predict(onBase, cfg)];
    }
    const bounds = L.latLngBounds([plan.p0, plan.p1, plan.p2, ...others, ...extra]);
    map.fitBounds(bounds, { ...viewPadding(), maxZoom: 18, animate: false });
  }
  function onResize() {
    session.ui.hudHeight = null;
    map.invalidateSize({ animate: false });
    fitView();
  }

  // ---------- Result ----------
  function land() {
    const s = session;
    s.running = false;
    releaseAll();
    const pos = core.position(s.flight);
    const target = s.plan.p0;
    const missM = distanceM(target, pos);
    // Miss split along/across the planned landing direction - says what to change next time.
    const off = (bearingTo(target, pos) - s.headings.final) * Math.PI / 180;
    const along = missM * Math.cos(off), across = missM * Math.sin(off);
    const parts = [[along, tx.long, tx.short], [across, tx.rightOf, tx.leftOf]]
      .filter(([m]) => Math.round(mToDisplay(Math.abs(m))) > 0)
      .map(([m, pos, neg]) => `${fmtDist(Math.abs(m))} ${m > 0 ? pos : neg}`);

    const wind = core.windAt(s.cfg, 0);
    const dev = (heading, ref) => `${Math.round(Math.abs(core.angleDiff(heading, ref)))}°`;
    const planTimeS = s.plan.legs.reduce((sum, l) => sum + l.timeS, 0);
    const turnAlt = ft => ft === null ? tx.notFlown : fmtAlt(ft);
    const rows = [
      [tx.baseTurn, turnAlt(s.turnLog.baseFt), fmtAlt(state.altitudes.base)],
      [tx.finalTurn, turnAlt(s.turnLog.finalFt), fmtAlt(state.altitudes.final)],
      [tx.time, `${Math.round(s.flight.timeS)} s`, `${Math.round(planTimeS)} s`]
    ];
    if (wind.windMs > 0) rows.push([tx.windDev, dev(s.flight.headingDeg, wind.dirDeg), dev(s.headings.final, wind.dirDeg)]);
    if (wind.windMs <= 0 || !state.landingIntoWind) rows.push([tx.landDev, dev(s.flight.headingDeg, s.headings.final), '0°']);

    s.ui.result.innerHTML = `
      <h3>${tx.landed(fmtDist(missM))}</h3>
      ${parts.length ? `<p>${parts.join(', ')}</p>` : ''}
      <table><thead><tr><th></th><th>${tx.you}</th><th>${tx.plan}</th></tr></thead>
      <tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>
      <p class="fly-note">${tx.note}</p>`;
    s.ui.result.hidden = false;
    updateButtons();
    draw();
    fitView();
  }

  const flyBtn = document.getElementById('flyBtn');
  flyBtn.addEventListener('click', enter);
  flyBtn.hidden = false; // stays hidden if this file couldn't be loaded
})();
