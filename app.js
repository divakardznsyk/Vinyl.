(() => {
const $ = s => document.querySelector(s);
const NS = 'http://www.w3.org/2000/svg';
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const RAD = Math.PI / 180;

/* ---- geometry: a real pivoted arm sweeping over the record (SVG units, viewBox 640x560) ---- */
const C = { x: 280, y: 290 }, P = { x: 572, y: 78 }, L = 340;
const D = Math.hypot(C.x - P.x, C.y - P.y);
const BASE = Math.atan2(C.y - P.y, C.x - P.x) / RAD;
const R_OUT = 204, R_IN = 92, R_RUN = 84, R_REST = 290; // outer groove, inner groove, run-out, arm rest
const thetaOf = r => BASE - Math.acos(clamp((D * D + L * L - r * r) / (2 * D * L), -1, 1)) / RAD;
const rOf = t => { const p = (BASE - t) * RAD; return Math.sqrt(D * D + L * L - 2 * D * L * Math.cos(p)); };
const REST = thetaOf(R_REST), MAXT = thetaOf(R_RUN - 4);
const PREVIEW = 30; // catalog previews are 30 s; one "side" = N previews end to end
const REV = 60 / 33.333; // seconds per revolution, so the scratch tick repeats once per turn

const S = {
  album: null, idx: 0, needle: false, power: false, spd: 0, ang: 0, theta: REST,
  dragging: false, moving: 0, audio: null, started: false, runout: false,
  vol: .8, boost: 0, wear: .5, raw: false,
};

/* ---- audio ---- */
let ctx, bus, comp, out, crackle, thumpGain;
function initAudio() {
  if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; tone.frequency.value = 13000; // old-press roll-off
  const sat = ctx.createWaveShaper();
  const curve = new Float32Array(1024);
  for (let i = 0; i < 1024; i++) { const x = i / 512 - 1; curve[i] = Math.tanh(x * 1.6) / Math.tanh(1.6); }
  sat.curve = curve;
  bus = ctx.createGain();
  comp = ctx.createDynamicsCompressor(); // catches clipping when boosted
  comp.threshold.value = -14; comp.ratio.value = 8; comp.attack.value = .004; comp.release.value = .25;
  out = ctx.createGain();
  bus.connect(tone); tone.connect(sat); sat.connect(comp); comp.connect(out); out.connect(ctx.destination);

  // procedural surface noise: hiss + random pops + one tick per revolution
  const sr = ctx.sampleRate, len = Math.round(sr * REV * 3);
  const buf = ctx.createBuffer(1, len, sr), d = buf.getChannelData(0);
  let lp = 0;
  for (let i = 0; i < len; i++) { lp += (Math.random() * 2 - 1 - lp) * .35; d[i] = lp * .014; }
  const pop = (at, amp, w) => {
    for (let j = 0; j < w * sr && at + j < len; j++) d[at + j] += (Math.random() * 2 - 1) * amp * Math.exp(-j / (w * sr * .3));
  };
  for (let i = 0; i < 3 * 7 * REV; i++) pop(Math.floor(Math.random() * len), Math.pow(Math.random(), 3) * .8, .0012 + Math.random() * .0015);
  for (let k = 0; k < 3; k++) pop(Math.floor((k * REV + .62) * sr), .75, .004);
  const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 500;
  crackle = ctx.createGain(); crackle.gain.value = 0;
  src.connect(hp); hp.connect(crackle); crackle.connect(ctx.destination); src.start();
  thumpGain = ctx.createGain(); thumpGain.connect(ctx.destination);
  applyLevels();
}
function applyLevels() {
  if (!ctx) return;
  const db = S.boost * 12;
  bus.gain.setTargetAtTime(.9 * Math.pow(10, db / 20), ctx.currentTime, .03);
  out.gain.setTargetAtTime(S.vol * S.vol, ctx.currentTime, .03);
}
function surface(level) { // level 0..1.6, scaled by wear and platter speed
  if (!ctx) return;
  crackle.gain.setTargetAtTime(level * S.wear * 1.5 * S.spd * Math.max(.25, S.vol), ctx.currentTime, .06);
}
function thump(strength = 1, pitch = 60) {
  if (!ctx) return;
  const t = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.setValueAtTime(pitch, t); o.frequency.exponentialRampToValueAtTime(pitch * .5, t + .14);
  g.gain.setValueAtTime(.5 * strength * Math.max(.3, S.vol), t); g.gain.exponentialRampToValueAtTime(.001, t + .18);
  o.connect(g); g.connect(thumpGain); o.start(t); o.stop(t + .2);
}

/* ---- playback ---- */
const tracks = () => S.album ? S.album.tracks : [];
function stopAudio() {
  clearTimeout(S.leadTimer);
  const a = S.audio; S.audio = null; S.started = false;
  if (a) { a.pause(); a.removeAttribute('src'); a.load(); }
}
function startTrack(i, offset = 0, lead = 700) {
  stopAudio();
  S.idx = i; S.runout = false;
  const t = tracks()[i]; if (!t) return;
  const a = new Audio(); a.preload = 'auto'; a.crossOrigin = 'anonymous';
  a.preservesPitch = a.mozPreservesPitch = a.webkitPreservesPitch = false; // speed changes bend pitch, like a real deck
  let tapped = false;
  const tap = () => { // route through Web Audio only if the browser lets us read the stream (CORS)
    if (tapped || a.crossOrigin == null) return; tapped = true;
    try { ctx.createMediaElementSource(a).connect(bus); a.volume = 1; } catch (e) { setRaw(true); }
  };
  a.addEventListener('error', () => {
    if (S.audio !== a) return;
    if (a.crossOrigin != null) { a.removeAttribute('crossorigin'); a.crossOrigin = null; a.src = t.url; a.volume = S.vol; setRaw(true); }
    else say('This track would not load. Lift the needle and try another.');
  });
  a.addEventListener('ended', () => { if (S.audio === a) nextTrack(); });
  a.addEventListener('loadedmetadata', () => { try { a.currentTime = offset; } catch (e) {} });
  a.addEventListener('canplay', tap, { once: true });
  S.audio = a; a.src = t.url; a.load();
  surface(lead > 400 ? 1.6 : 1);
  S.leadTimer = setTimeout(() => {
    if (S.audio !== a) return;
    tap(); surface(1);
    a.play().catch(() => say('Press the needle button to start — the browser needs a click first.'));
    S.started = true;
  }, lead);
}
function setRaw(v) { S.raw = v; $('#ampNote').hidden = !(v && S.boost > 0); if (v && S.audio) S.audio.volume = S.vol; }
function nextTrack() {
  if (S.idx + 1 < tracks().length) { startTrack(S.idx + 1, 0, 450); }
  else { // run-out groove: needle rides the inner circle, then the arm lifts itself
    stopAudio(); S.runout = true; surface(1.8); say('End of side');
    setTimeout(() => { if (S.runout) lift(); }, 3500);
  }
}
function posToR(i, off) { return R_OUT - ((i * PREVIEW + off) / (tracks().length * PREVIEW)) * (R_OUT - R_IN); }
function rToPos(r) {
  const f = clamp((R_OUT - r) / (R_OUT - R_IN), 0, .9999), g = f * tracks().length * PREVIEW;
  const i = Math.floor(g / PREVIEW); return [i, g - i * PREVIEW];
}

/* ---- arm ---- */
const arm = $('#arm');
function setArm(t, glide) {
  S.theta = t;
  arm.classList.toggle('glide', !!glide);
  arm.style.transform = `rotate(${t.toFixed(2)}deg)`;
}
function lower(i, off) { // glide to a position, then touch down
  if (!S.album) return;
  initAudio(); const tok = ++S.moving; S.armOn = true;
  stopAudio(); S.runout = false; S.idx = i;
  S.needle = false; $('#needleBtn').textContent = 'Lift needle';
  if (!S.power) togglePower(true);
  setArm(thetaOf(posToR(i, off)), true);
  setTimeout(() => {
    if (tok !== S.moving || S.dragging) return;
    S.needle = true; arm.classList.add('down'); thump(1);
    startTrack(i, off, off < 1 ? 800 : 300);
    say('');
  }, 560);
}
function lift() {
  ++S.moving; initAudio(); S.armOn = false;
  const was = S.needle || S.runout; S.needle = false; S.runout = false;
  stopAudio(); surface(0); arm.classList.remove('down');
  if (was) thump(.35, 110);
  setArm(REST, true); $('#needleBtn').textContent = 'Lower needle';
  say(S.album ? 'Needle up' : 'Nothing on the platter');
}
function togglePower(on) {
  S.power = on ?? !S.power;
  $('#powerBtn').textContent = S.power ? 'Stop platter' : 'Start platter';
  $('#powerBtn').setAttribute('aria-pressed', S.power);
  $('#led').classList.toggle('on', S.power);
}
function say(m) { $('#status').textContent = m; }

// dragging the arm by hand
const deck = $('#deck'), armSvg = $('#armSvg');
const pt = e => { const m = armSvg.getScreenCTM().inverse(), p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m); return p; };
arm.addEventListener('pointerdown', e => {
  if (!S.album) { say('Put a record on first'); return; }
  initAudio(); arm.setPointerCapture(e.pointerId); S.dragging = true; ++S.moving; S.armOn = false;
  if (S.needle || S.runout) { S.needle = false; S.runout = false; stopAudio(); surface(0); thump(.3, 110); }
  arm.classList.remove('down'); arm.classList.add('drag'); $('#needleBtn').textContent = 'Lower needle';
  setArm(S.theta, false);
});
arm.addEventListener('pointermove', e => {
  if (!S.dragging) return;
  const p = pt(e); setArm(clamp(Math.atan2(p.y - P.y, p.x - P.x) / RAD, REST, MAXT), false);
});
const release = () => {
  if (!S.dragging) return; S.dragging = false; arm.classList.remove('drag');
  const r = rOf(S.theta);
  if (r <= R_OUT + 8 && r >= R_RUN) { const [i, off] = r > R_OUT ? [0, 0] : rToPos(r); lower(i, off); }
  else lift();
};
arm.addEventListener('pointerup', release);
arm.addEventListener('pointercancel', release);

/* ---- record + UI ---- */
function rng(seed) { return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296; }
function el(tag, attrs, parent) { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); parent.append(n); return n; }
function drawRecord(album) {
  const g = $('#grooves'), m = $('#marks'); g.replaceChildren(); m.replaceChildren();
  const rnd = rng(album.id % 99991 || 7), n = album.tracks.length;
  for (let r = R_IN - 4; r <= R_OUT + 4; r += 2.2 + rnd() * 1.6)
    el('circle', { cx: C.x, cy: C.y, r: r.toFixed(1), fill: 'none', stroke: `rgba(255,255,255,${(.03 + rnd() * .04).toFixed(3)})`, 'stroke-width': '.7' }, g);
  for (let i = 0; i <= n; i++) { // lead-in and the gap between tracks
    const r = R_OUT - (i / n) * (R_OUT - R_IN) + (i ? 0 : 3);
    el('circle', { cx: C.x, cy: C.y, r: r.toFixed(1), fill: 'none', stroke: 'rgba(0,0,0,.9)', 'stroke-width': '1.6' }, g);
    el('circle', { cx: C.x, cy: C.y, r: (r - 1.8).toFixed(1), fill: 'none', stroke: 'rgba(255,255,255,.12)', 'stroke-width': '.8' }, g);
  }
  for (let k = 0; k < 16; k++) { // scratches
    const r = 96 + rnd() * 106, a0 = rnd() * 360, span = 4 + rnd() * 26;
    const x0 = C.x + r * Math.cos(a0 * RAD), y0 = C.y + r * Math.sin(a0 * RAD);
    const x1 = C.x + r * Math.cos((a0 + span) * RAD), y1 = C.y + r * Math.sin((a0 + span) * RAD);
    el('path', { d: `M${x0.toFixed(1)} ${y0.toFixed(1)}A${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`, fill: 'none', stroke: `rgba(255,255,255,${(.12 + rnd() * .2).toFixed(2)})`, 'stroke-width': (.3 + rnd() * .5).toFixed(2) }, m);
  }
  for (let k = 0; k < 60; k++) { // dust
    const r = 90 + rnd() * 116, a = rnd() * 360;
    el('circle', { cx: (C.x + r * Math.cos(a * RAD)).toFixed(1), cy: (C.y + r * Math.sin(a * RAD)).toFixed(1), r: (.3 + rnd() * .7).toFixed(2), fill: `rgba(236,228,211,${(.15 + rnd() * .35).toFixed(2)})` }, m);
  }
  $('#labelArt').setAttribute('href', album.art);
  $('#recG').removeAttribute('hidden'); $('#sheen').hidden = false; $('#hint').hidden = true;
  $('#recG').style.animation = 'none'; void $('#recG').getBoundingClientRect(); $('#recG').style.animation = '';
}
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function renderTracks() {
  const ol = $('#tracks'); ol.replaceChildren();
  tracks().forEach((t, i) => {
    const li = document.createElement('li');
    li.innerHTML = '<button class="row" type="button"><span class="n"></span><span class="tt"></span><span class="d">0:30</span></button>';
    li.querySelector('.n').textContent = String(i + 1).padStart(2, '0');
    li.querySelector('.tt').textContent = t.title;
    li.firstChild.addEventListener('click', () => S.album && lower(i, 0));
    ol.append(li);
  });
}
function loadAlbum(album) {
  initAudio();
  if (S.needle || S.runout) lift();
  S.album = album; S.idx = 0;
  drawRecord(album); renderTracks();
  $('#title').textContent = album.title; $('#artist').textContent = `${album.artist}${album.year ? ' · ' + album.year : ''} · ${album.tracks.length} tracks`;
  document.title = `${album.title} — Vinyl`;
  if (!S.power) togglePower(true);
  thump(.7, 80); say('Record on. Lower the needle'); renderCrate();
}

/* ---- catalog (iTunes Search API via JSONP, no key needed) ---- */
function jsonp(url) {
  return new Promise((res, rej) => {
    const cb = '_v' + Math.random().toString(36).slice(2), s = document.createElement('script');
    const done = () => { clearTimeout(to); delete window[cb]; s.remove(); };
    const to = setTimeout(() => { done(); rej(new Error('timeout')); }, 9000);
    window[cb] = d => { done(); res(d); };
    s.onerror = () => { done(); rej(new Error('network')); };
    s.src = `${url}&callback=${cb}`; document.head.append(s);
  });
}
const art = u => u.replace(/\d+x\d+bb/, '600x600bb');
async function search(q) {
  const d = await jsonp(`https://itunes.apple.com/search?media=music&entity=album&limit=8&term=${encodeURIComponent(q)}`);
  return d.results.map(r => ({ id: r.collectionId, title: r.collectionName, artist: r.artistName, art: art(r.artworkUrl100), year: (r.releaseDate || '').slice(0, 4) }));
}
async function fetchTracks(a) {
  const d = await jsonp(`https://itunes.apple.com/lookup?id=${a.id}&entity=song&limit=60`);
  const t = d.results.filter(r => r.wrapperType === 'track' && r.previewUrl)
    .sort((x, y) => (x.discNumber - y.discNumber) || (x.trackNumber - y.trackNumber))
    .map(r => ({ title: r.trackName, url: r.previewUrl }));
  return { ...a, tracks: t };
}
async function pick(a) {
  say('Pulling the record…');
  try {
    let full = crate.find(c => c.id === a.id);
    if (!full) {
      full = await fetchTracks(a);
      if (!full.tracks.length) { say('No previews available for that album'); return; }
      crate.unshift(full); saveCrate();
    }
    loadAlbum(full);
  } catch (e) { say('Could not reach the catalog. Check your connection.'); }
}

/* ---- search box ---- */
const q = $('#q'), box = $('#results'); let timer, seq = 0;
q.addEventListener('input', () => {
  clearTimeout(timer); const v = q.value.trim();
  if (!v) { box.hidden = true; return; }
  timer = setTimeout(async () => {
    const my = ++seq; box.hidden = false; box.innerHTML = '<p class="msg">Searching…</p>';
    try {
      const rs = await search(v); if (my !== seq) return;
      box.replaceChildren();
      if (!rs.length) { box.innerHTML = '<p class="msg"></p>'; box.firstChild.textContent = `No albums for “${v}”`; return; }
      rs.forEach(a => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'result';
        b.innerHTML = '<img alt=""><span><span class="t"></span><span class="a"></span></span><span class="go">Put on</span>';
        b.querySelector('img').src = a.art.replace('600x600', '120x120');
        b.querySelector('.t').textContent = a.title; b.querySelector('.a').textContent = `${a.artist}${a.year ? ' · ' + a.year : ''}`;
        b.addEventListener('click', () => { box.hidden = true; q.value = ''; pick(a); });
        box.append(b);
      });
    } catch (e) { if (my === seq) box.innerHTML = '<p class="msg">Could not reach the catalog. Check your connection.</p>'; }
  }, 300);
});
q.addEventListener('keydown', e => { if (e.key === 'Escape') { box.hidden = true; q.blur(); } });
document.addEventListener('click', e => { if (!e.target.closest('.search')) box.hidden = true; });

/* ---- crate ---- */
let crate = [];
try { crate = JSON.parse(localStorage.getItem('vinyl.crate') || '[]'); } catch (e) {}
const saveCrate = () => { try { localStorage.setItem('vinyl.crate', JSON.stringify(crate)); } catch (e) {} };
function renderCrate() {
  const w = $('#crate'); w.replaceChildren();
  $('#crateCount').textContent = `${crate.length} record${crate.length === 1 ? '' : 's'}`;
  if (!crate.length) {
    w.innerHTML = '<div class="empty-crate"><span>Empty. Try</span></div>';
    ['Rumours', 'Kind of Blue', 'Random Access Memories', 'Blonde'].forEach(s => {
      const b = document.createElement('button'); b.className = 'chip'; b.type = 'button'; b.textContent = s;
      b.addEventListener('click', () => { q.value = s; q.dispatchEvent(new Event('input')); q.focus(); });
      w.firstChild.append(b);
    });
    return;
  }
  crate.forEach(a => {
    const d = document.createElement('div'); d.className = 'sleeve' + (S.album && S.album.id === a.id ? ' active' : '');
    d.innerHTML = '<button class="pick" type="button" draggable="true"><img alt=""><span class="t"></span><span class="a"></span></button><button class="rm" type="button">×</button>';
    const img = d.querySelector('img'); img.src = a.art; img.alt = `${a.title} cover`;
    d.querySelector('.t').textContent = a.title; d.querySelector('.a').textContent = a.artist;
    const rm = d.querySelector('.rm'); rm.setAttribute('aria-label', `Remove ${a.title} from crate`);
    const pk = d.querySelector('.pick');
    pk.addEventListener('click', () => loadAlbum(a));
    pk.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', String(a.id)); e.dataTransfer.effectAllowed = 'move'; });
    rm.addEventListener('click', () => { crate = crate.filter(c => c.id !== a.id); saveCrate(); renderCrate(); });
    w.append(d);
  });
}
deck.addEventListener('dragover', e => { e.preventDefault(); deck.classList.add('over'); });
deck.addEventListener('dragleave', () => deck.classList.remove('over'));
deck.addEventListener('drop', e => {
  e.preventDefault(); deck.classList.remove('over');
  const a = crate.find(c => String(c.id) === e.dataTransfer.getData('text/plain')); if (a) loadAlbum(a);
});

/* ---- controls ---- */
$('#powerBtn').addEventListener('click', () => { initAudio(); togglePower(); });
$('#needleBtn').addEventListener('click', () => {
  if (!S.album) { say('Put a record on first'); return; }
  S.armOn ? lift() : lower(0, 0);
});
document.addEventListener('keydown', e => {
  if (e.code === 'Space' && !/INPUT|BUTTON/.test(e.target.tagName)) { e.preventDefault(); $('#needleBtn').click(); }
});
const bindFader = (id, outId, fmtV, set) => {
  const i = $(id), o = $(outId), upd = () => { i.style.setProperty('--v', i.value * 100 + '%'); o.textContent = fmtV(+i.value); set(+i.value); };
  i.addEventListener('input', upd); upd();
};
bindFader('#vol', '#volOut', v => Math.round(v * 100) + '%', v => { S.vol = v; if (S.raw && S.audio) S.audio.volume = v; applyLevels(); });
bindFader('#boost', '#boostOut', v => '+' + Math.round(v * 12) + ' dB', v => { S.boost = v; setRaw(S.raw); applyLevels(); });
bindFader('#wear', '#wearOut', v => Math.round(v * 100) + '%', v => { S.wear = v; if (S.needle || S.runout) surface(1); });

/* ---- frame loop: platter inertia, wow and flutter, arm follows the groove ---- */
const spin = $('#spin'); let last = performance.now(), shown = -1, shownT = '';
function frame(now) {
  const dt = Math.min(.05, (now - last) / 1000); last = now;
  const target = S.power ? 1 : 0;
  S.spd += (target - S.spd) * (1 - Math.exp(-dt * (S.power ? 1.5 : .8)));
  if (Math.abs(S.spd - target) < .002) S.spd = target;
  S.ang = (S.ang + S.spd * 200 * dt) % 360;
  spin.setAttribute('transform', `rotate(${S.ang.toFixed(2)} ${C.x} ${C.y})`);
  if (ctx && (S.needle || S.runout)) surface(S.runout ? 1.8 : 1);
  const a = S.audio;
  if (a && S.started) {
    const t = now / 1000, wow = .0025 * Math.sin(t * 2 * Math.PI * .55) + .0012 * Math.sin(t * 2 * Math.PI * 6.1);
    a.playbackRate = clamp(S.spd * (1 + wow), .0625, 4);
    if (S.spd < .12 && !a.paused) a.pause();
    else if (S.spd >= .12 && a.paused && !a.ended) a.play().catch(() => {});
  }
  if (!S.dragging && S.needle && !arm.classList.contains('glide')) {
    const r = S.runout ? R_RUN : posToR(S.idx, a ? a.currentTime : 0);
    setArm(thetaOf(r), false);
  } else if (S.runout && !S.dragging) setArm(thetaOf(R_RUN), true);
  if (S.needle) arm.classList.remove('glide');
  const on = S.needle && !S.runout ? S.idx : -1;
  if (on !== shown) { shown = on; document.querySelectorAll('#tracks .row').forEach((r, i) => r.parentNode.classList.toggle('on', i === on)); }
  if (on >= 0) {
    const row = $('#tracks').children[on].firstChild, p = a ? clamp(a.currentTime / PREVIEW, 0, 1) : 0;
    row.style.setProperty('--p', p.toFixed(3));
    const txt = `Track ${on + 1} of ${tracks().length} · ${fmt(a ? a.currentTime : 0)}`;
    if (txt !== shownT && S.started) { shownT = txt; say(txt); }
  }
  requestAnimationFrame(frame);
}
setArm(REST, false); renderCrate(); requestAnimationFrame(frame);
window.__vinyl = { S, lower, lift, loadAlbum }; // handy in the console
})();
