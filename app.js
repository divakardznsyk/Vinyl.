(() => {
const $ = s => document.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const RAD = Math.PI / 180;

/* ---- arm geometry: a pivoted arm sweeping the record (SVG units, viewBox 760x560) ---- */
const C = { x: 380, y: 290 }, P = { x: 672, y: 78 }, L = 340;
const D = Math.hypot(C.x - P.x, C.y - P.y);
const BASE = Math.atan2(C.y - P.y, C.x - P.x) / RAD;
const R_OUT = 204, R_IN = 92, R_RUN = 84, R_REST = 290; // record units: outer groove, inner groove, run-out, arm rest
const thetaOf = r => BASE - Math.acos(clamp((D * D + L * L - r * r) / (2 * D * L), -1, 1)) / RAD;
const rOf = t => { const p = (BASE - t) * RAD; return Math.sqrt(D * D + L * L - 2 * D * L * Math.cos(p)); };
const REST = thetaOf(R_REST), MAXT = thetaOf(R_RUN - 4);
const REV = 60 / 33.333; // seconds per turn, so the scratch tick lands once per revolution
const DAY = 864e5, DUST_FULL = 3 * DAY; // an unclean record is fully dusty after 3 days

const S = {
  album: null, onPlatter: false, idx: 0, needle: false, armOn: false, power: false, spd: 0, ang: 0,
  theta: REST, dragging: false, moving: 0, audio: null, started: false, runout: false,
  boost: false, raw: false, far: (() => { try { return localStorage.getItem('vinyl.far') !== '0'; } catch (e) { return true; } })(), dust: 0, level: 0, cleaning: false,
};
const dustOf = a => clamp((Date.now() - a.cleanedAt) / DUST_FULL, 0, 1);
const tracks = () => (S.album ? S.album.tracks : []);
const total = () => tracks().reduce((s, t) => s + t.dur, 0) || 1;
const cumAt = i => tracks().slice(0, i).reduce((s, t) => s + t.dur, 0);
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const say = m => { $('#status').textContent = m; };

/* ---- audio ---- */
let ctx, bus, tone, out, soft, hard, mix, dryLP, dry, wet;
function noise(popsPerSec, popPow, popAmp, hiss, tick, maxMs) {
  const sr = ctx.sampleRate, len = Math.round(sr * REV * 3), buf = ctx.createBuffer(1, len, sr), d = buf.getChannelData(0);
  let lp = 0;
  for (let i = 0; i < len; i++) { lp += (Math.random() * 2 - 1 - lp) * .35; d[i] = lp * hiss; }
  const pop = (at, amp, w) => { for (let j = 0; j < w * sr && at + j < len; j++) d[at + j] += (Math.random() * 2 - 1) * amp * Math.exp(-j / (w * sr * .3)); };
  for (let i = 0; i < popsPerSec * REV * 3; i++) pop(Math.floor(Math.random() * len), Math.pow(Math.random(), popPow) * popAmp, (.001 + Math.random() * maxMs / 1000));
  for (let k = 0; k < 3; k++) pop(Math.floor((k * REV + .62) * sr), tick, .004);
  const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 500;
  const g = ctx.createGain(); g.gain.value = 0;
  src.connect(hp); hp.connect(g); g.connect(mix); src.start();
  return g;
}
function initAudio() {
  if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; tone.frequency.value = 14000;
  const sat = ctx.createWaveShaper(), curve = new Float32Array(1024);
  for (let i = 0; i < 1024; i++) { const x = i / 512 - 1; curve[i] = Math.tanh(x * 1.6) / Math.tanh(1.6); }
  sat.curve = curve;
  bus = ctx.createGain();
  const comp = ctx.createDynamicsCompressor(); // limiter: keeps boost from clipping
  comp.threshold.value = -14; comp.ratio.value = 8; comp.attack.value = .004; comp.release.value = .25;
  out = ctx.createGain();
  // the room: everything the deck makes goes through here, so distance also colours the crackle
  mix = ctx.createGain(); dryLP = ctx.createBiquadFilter(); dryLP.type = 'lowpass'; dry = ctx.createGain(); wet = ctx.createGain();
  const pre = ctx.createDelay(.1), conv = ctx.createConvolver(), wetLP = ctx.createBiquadFilter();
  pre.delayTime.value = .022; conv.buffer = roomIR(); wetLP.type = 'lowpass'; wetLP.frequency.value = 3800;
  bus.connect(tone); tone.connect(sat); sat.connect(comp); comp.connect(mix);
  mix.connect(dryLP); dryLP.connect(dry); dry.connect(out);
  mix.connect(pre); pre.connect(conv); conv.connect(wetLP); wetLP.connect(wet); wet.connect(out);
  out.connect(ctx.destination);
  soft = noise(2.5, 3, .5, .004, .25, 1.5);   // clean record: a faint hiss and the odd tick
  hard = noise(45, 2, .9, .03, .9, 8);        // dusty record: constant pops and scratches
  applyLevels(); applyDust(); applyRoom();
}
function roomIR() { // a living room: a few early bounces, then a tail whose highs die first
  const sr = ctx.sampleRate, len = Math.round(sr * 1.7), b = ctx.createBuffer(2, len, sr);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c); let lp = 0;
    for (let i = 0; i < len; i++) { const t = i / sr; lp += (Math.random() * 2 - 1 - lp) * (.9 - .78 * Math.min(1, t / 1.2)); d[i] = lp * Math.exp(-t / .32); }
    [.009, .015, .024, .031].forEach((t, j) => { d[Math.round(t * sr) + c * 7] += (j % 2 ? -1 : 1) * .7; });
  }
  return b;
}
function applyRoom() {
  const f = S.far;
  if (ctx) {
    const t = ctx.currentTime;
    dryLP.frequency.setTargetAtTime(f ? 4200 : 18000, t, .08); // air soaks up the top end
    dry.gain.setTargetAtTime(f ? .42 : 1, t, .08);
    wet.gain.setTargetAtTime(f ? .9 : 0, t, .08);
    out.gain.setTargetAtTime(f ? 1.15 : 1, t, .08);
  }
  $('#roomState').textContent = f ? 'On' : 'Off'; $('#roomBtn').setAttribute('aria-pressed', f);
  $('#roomNote').textContent = f && S.raw
    ? 'This source cannot be processed by your browser, so only the volume drops. The surface noise still sounds far away.'
    : 'The turntable sits about two people away from you: quieter, softer on top, with the room around it.';
  applyLevels();
}
function applyLevels() {
  if (S.audio && S.raw) S.audio.volume = (S.boost ? 1 : .55) * (S.far ? .6 : 1);
  if (ctx) bus.gain.setTargetAtTime(S.boost ? .6 * 2.8 : .6, ctx.currentTime, .03);
  const up = S.boost && S.raw;
  $('#boostState').textContent = S.boost ? 'On' : 'Off';
  $('#boostBtn').setAttribute('aria-pressed', S.boost);
  $('#boostNote').textContent = S.boost && S.raw
    ? 'This source cannot be processed by your browser, so boost only lifts it by about 5 dB.'
    : 'Adds about 9 dB through a limiter so it stays clean.';
  void up;
}
function applyDust() {
  if (!ctx) return;
  tone.frequency.setTargetAtTime(14000 - 8000 * S.dust, ctx.currentTime, .1); // dust dulls the top end
  surface(S.level, true);
}
function surface(level, force) { // 0 = needle up, 1 = playing, >1 = lead-in / run-out
  const key = `${level}|${S.spd.toFixed(2)}|${S.dust.toFixed(2)}`;
  S.level = level; if (!ctx || (key === S.key && !force)) return; S.key = key;
  const k = level * S.spd, d = S.dust;
  soft.gain.setTargetAtTime(k * (.05 + .55 * d), ctx.currentTime, .06);
  hard.gain.setTargetAtTime(k * 1.5 * d * d * d, ctx.currentTime, .06);
}
function thump(strength = 1, pitch = 60) {
  if (!ctx) return;
  const t = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.setValueAtTime(pitch, t); o.frequency.exponentialRampToValueAtTime(pitch * .5, t + .14);
  g.gain.setValueAtTime(.45 * strength, t); g.gain.exponentialRampToValueAtTime(.001, t + .18);
  o.connect(g); g.connect(mix); o.start(t); o.stop(t + .2);
}

/* ---- playback ---- */
function stopAudio() {
  clearTimeout(S.leadTimer);
  const a = S.audio; S.audio = null; S.started = false;
  if (a) { a.pause(); a.removeAttribute('src'); a.load(); }
}
function startTrack(i, offset = 0, lead = 700) {
  stopAudio(); S.idx = i; S.runout = false;
  const t = tracks()[i]; if (!t) return;
  const a = new Audio(); a.preload = 'auto'; a.crossOrigin = 'anonymous';
  a.preservesPitch = a.mozPreservesPitch = a.webkitPreservesPitch = false; // speed bends pitch, like a real deck
  let tapped = false;
  const tap = () => { // route through Web Audio only if the browser lets us read the stream (CORS)
    if (tapped || a.crossOrigin == null) return; tapped = true;
    try { ctx.createMediaElementSource(a).connect(bus); a.volume = 1; } catch (e) { setRaw(true); }
  };
  a.addEventListener('error', () => {
    if (S.audio !== a) return;
    if (a.crossOrigin != null) { a.removeAttribute('crossorigin'); a.crossOrigin = null; a.src = t.url; setRaw(true); }
    else say('This track would not load. Lift the needle and try another.');
  });
  a.addEventListener('ended', () => { if (S.audio === a) nextTrack(); });
  a.addEventListener('loadedmetadata', () => {
    try { a.currentTime = offset; } catch (e) {}
    if (!t.known && isFinite(a.duration)) { t.dur = a.duration; t.known = true; }
  });
  a.addEventListener('canplay', tap, { once: true });
  S.audio = a; a.src = t.url; a.load();
  surface(lead > 400 ? 1.6 : 1);
  S.leadTimer = setTimeout(() => {
    if (S.audio !== a) return;
    tap(); surface(1); applyLevels();
    a.play().catch(() => say('Press the needle button once, the browser needs a click first.'));
    S.started = true;
  }, lead);
}
function setRaw(v) { S.raw = v; applyRoom(); }
function nextTrack() {
  if (S.idx + 1 < tracks().length) startTrack(S.idx + 1, 0, 450);
  else { stopAudio(); S.runout = true; surface(1.8); say('End of side'); setTimeout(() => { if (S.runout) lift(); }, 3500); }
}
const posToR = (i, off) => R_OUT - ((cumAt(i) + off) / total()) * (R_OUT - R_IN);
function rToPos(r) {
  const g = clamp((R_OUT - r) / (R_OUT - R_IN), 0, .9999) * total();
  let acc = 0;
  for (let i = 0; i < tracks().length; i++) { if (g < acc + tracks()[i].dur) return [i, g - acc]; acc += tracks()[i].dur; }
  return [tracks().length - 1, 0];
}

/* ---- arm ---- */
const arm = $('#arm');
function setArm(t, glide) { S.theta = t; arm.classList.toggle('glide', !!glide); arm.style.transform = `rotate(${t.toFixed(2)}deg)`; }
function lower(i, off) {
  if (!S.album || !S.onPlatter) { say('Put the record on first'); return; }
  initAudio(); const tok = ++S.moving; S.armOn = true;
  stopAudio(); S.runout = false; S.idx = i; S.needle = false;
  if (!S.power) togglePower(true);
  setArm(thetaOf(posToR(i, off)), true);
  sync();
  setTimeout(() => {
    if (tok !== S.moving || S.dragging) return;
    S.needle = true; thump(1); startTrack(i, off, off < 1 ? 800 : 300); say('');
  }, 560);
}
function lift() {
  ++S.moving; initAudio(); S.armOn = false;
  const was = S.needle || S.runout; S.needle = false; S.runout = false;
  stopAudio(); surface(0); if (was) thump(.35, 110);
  setArm(REST, true); sync(); say(S.onPlatter ? 'Needle up' : 'Nothing on the platter');
}
function togglePower(on) {
  S.power = on ?? !S.power;
  $('#powerKnob').setAttribute('aria-pressed', S.power);
  $('#led').classList.toggle('on', S.power);
}
const armSvg = $('#armSvg');
arm.addEventListener('pointerdown', e => {
  if (!S.onPlatter) { say('Put the record on first'); return; }
  initAudio(); arm.setPointerCapture(e.pointerId); S.dragging = true; ++S.moving; S.armOn = false;
  if (S.needle || S.runout) { S.needle = false; S.runout = false; stopAudio(); surface(0); thump(.3, 110); }
  arm.classList.add('drag'); setArm(S.theta, false); sync();
});
arm.addEventListener('pointermove', e => {
  if (!S.dragging) return;
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(armSvg.getScreenCTM().inverse());
  setArm(clamp(Math.atan2(p.y - P.y, p.x - P.x) / RAD, REST, MAXT), false);
});
const release = () => {
  if (!S.dragging) return; S.dragging = false; arm.classList.remove('drag');
  const r = rOf(S.theta);
  if (r <= R_OUT + 8 && r >= R_RUN) { const [i, off] = r > R_OUT ? [0, 0] : rToPos(r); lower(i, off); } else lift();
};
arm.addEventListener('pointerup', release);
arm.addEventListener('pointercancel', release);

/* ---- record drawing (canvas, drawn only when something changes) ---- */
function seedOf(s) { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }
function rng(seed) { return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296; }
function ctx2d(id) { const c = $(id), x = c.getContext('2d'), k = c.width / 424; x.setTransform(k, 0, 0, k, c.width / 2, c.height / 2); x.clearRect(-212, -212, 424, 424); return x; }
function ring(x, r) { x.beginPath(); x.arc(0, 0, r, 0, 7); x.stroke(); }
function drawGrooves(a) {
  const x = ctx2d('#grooves'), rnd = rng(seedOf(a.id)); x.lineWidth = .7;
  x.fillStyle = '#0b0b0c'; x.beginPath(); x.arc(0, 0, 212, 0, 7); x.fill();
  for (let r = R_IN - 4; r <= R_OUT + 4; r += 2.2 + rnd() * 1.6) { x.strokeStyle = `rgba(255,255,255,${(.03 + rnd() * .045).toFixed(3)})`; ring(x, r); }
  const tot = a.tracks.reduce((s, t) => s + t.dur, 0) || 1; let acc = 0;
  for (let i = 0; i <= a.tracks.length; i++) { // lead-in and the gap between tracks
    const r = R_OUT - (acc / tot) * (R_OUT - R_IN) + (i ? 0 : 3);
    x.lineWidth = 1.6; x.strokeStyle = 'rgba(0,0,0,.9)'; ring(x, r);
    x.lineWidth = .8; x.strokeStyle = 'rgba(255,255,255,.14)'; ring(x, r - 1.8);
    acc += (a.tracks[i] || { dur: 0 }).dur;
  }
}
function drawDust(d) { // marks have a fixed place and a threshold, so more dust only adds marks
  const x = ctx2d('#dustc'), rnd = rng(seedOf(S.album.id) + 1); if (d <= 0) return;
  x.fillStyle = `rgba(200,200,195,${(d * .1).toFixed(3)})`; x.beginPath(); x.arc(0, 0, 212, 0, 7); x.arc(0, 0, 70, 0, 7, true); x.fill('evenodd');
  for (let i = 0; i < 170; i++) { // scratches
    const th = rnd(), r = 80 + rnd() * 126, a0 = rnd() * 360, span = 3 + rnd() * 34, w = .3 + rnd() * .6, al = .15 + rnd() * .3;
    if (th > d) continue;
    x.strokeStyle = `rgba(255,255,255,${al.toFixed(2)})`; x.lineWidth = w; x.beginPath(); x.arc(0, 0, r, a0 * RAD, (a0 + span) * RAD); x.stroke();
  }
  for (let i = 0; i < 700; i++) { // dust specks and fibres
    const th = rnd(), r = 76 + rnd() * 132, a0 = rnd() * 6.28, s = .4 + rnd() * 1.1, ang = rnd() * 3.14, fib = rnd() < .12;
    if (th > d) continue;
    const px = r * Math.cos(a0), py = r * Math.sin(a0);
    x.fillStyle = 'rgba(225,225,220,.6)'; x.strokeStyle = 'rgba(225,225,220,.45)'; x.lineWidth = .5;
    if (fib) { x.beginPath(); x.moveTo(px, py); x.lineTo(px + 7 * s * Math.cos(ang), py + 7 * s * Math.sin(ang)); x.stroke(); }
    else { x.beginPath(); x.arc(px, py, s, 0, 7); x.fill(); }
  }
}
function showDust() {
  $('#dustBar').style.width = `${S.dust * 100}%`;
  $('#dustTxt').textContent = `Dust ${Math.round(S.dust * 100)}%`;
}

/* ---- case, record, crate ---- */
function sync() {
  const a = S.album, on = S.onPlatter;
  $('#cwrap').classList.toggle('empty', !a); $('#cwrap').classList.toggle('out', on);
  $('#hint').hidden = on; $('#hint').textContent = a ? 'Take the record out of its case and put it on' : 'Pull a case from the crate';
  $('#putBtn').disabled = !a; $('#cleanBtn').disabled = !a || S.cleaning; $('#removeBtn').disabled = !a;
  $('#putBtn').textContent = on ? 'Return to case' : 'Put on platter';
  $('#needleBtn').textContent = S.armOn ? 'Lift needle' : 'Lower needle';
  $('#dustRow').hidden = !a; showDust();
  document.querySelectorAll('.slot').forEach(s => s.classList.toggle('pulled', !!a && s.dataset.id === String(a.id)));
}
function pullCase(a) {
  initAudio();
  if (S.album && S.album !== a) takeOff();
  S.album = a; S.dust = dustOf(a);
  const c = $('#ccover'); c.src = a.art; c.alt = `${a.title} cover`; c.style.animation = 'none'; void c.offsetWidth; c.style.animation = '';
  $('#cdlabel').src = a.art; $('#label').src = a.art;
  $('#title').textContent = a.title;
  $('#artist').textContent = `${a.artist}${a.year ? ' · ' + a.year : ''}`;
  $('#meta').textContent = `${a.tracks.length} tracks · ${a.local ? 'Your files' : a.full ? 'Full album' : '30-second previews'}`;
  document.title = `${a.title} — Vinyl`;
  renderTracks(); say('Case pulled. Take the record out'); sync(); closeCrate();
}
function putOn() {
  if (!S.album || S.onPlatter) return;
  initAudio(); S.onPlatter = true;
  drawGrooves(S.album); drawDust(S.dust);
  const r = $('#rec'); r.hidden = false; r.style.animation = 'none'; void r.offsetWidth; r.style.animation = '';
  $('#sheen').hidden = false; togglePower(true); thump(.7, 80); applyDust();
  say('Record on. Lower the needle'); sync();
}
function takeOff() {
  if (!S.onPlatter) return;
  if (S.armOn || S.needle || S.runout) lift();
  S.onPlatter = false; $('#rec').hidden = true; $('#sheen').hidden = true; sync();
}
function renderTracks() {
  const ol = $('#tracks'); ol.replaceChildren();
  tracks().forEach((t, i) => {
    const li = document.createElement('li');
    li.innerHTML = '<button class="row" type="button"><span class="n"></span><span class="tt"></span><span class="d"></span></button>';
    li.querySelector('.n').textContent = String(i + 1).padStart(2, '0');
    li.querySelector('.tt').textContent = t.title; li.querySelector('.tt').title = t.title;
    li.querySelector('.d').textContent = fmt(t.dur);
    li.firstChild.addEventListener('click', () => {
      if (!S.onPlatter) { putOn(); setTimeout(() => lower(i, 0), 450); } else lower(i, 0);
    });
    ol.append(li);
  });
}
function clean() {
  if (!S.album || S.cleaning) return;
  if (S.dust < .01) { say('Already spotless'); return; }
  if (S.armOn || S.needle || S.runout) lift();
  S.cleaning = true; document.body.classList.add('wiping'); sync();
  const from = S.dust, t0 = performance.now(); let drawn = 0;
  const step = now => {
    const p = clamp((now - t0) / 1800, 0, 1);
    S.dust = from * (1 - p * p * (3 - 2 * p)); showDust();
    if (S.onPlatter && now - drawn > 80) { drawn = now; drawDust(S.dust); applyDust(); }
    if (p < 1) return requestAnimationFrame(step);
    S.dust = 0; S.album.cleanedAt = Date.now(); saveCrate();
    if (S.onPlatter) drawDust(0);
    applyDust(); document.body.classList.remove('wiping'); S.cleaning = false; sync(); say('Clean');
  };
  requestAnimationFrame(step);
}

/* ---- catalogs ---- */
function jsonp(url) { // Apple's search API, via JSONP so it works from any origin
  return new Promise((res, rej) => {
    const cb = '_v' + Math.random().toString(36).slice(2), s = document.createElement('script');
    const done = () => { clearTimeout(to); delete window[cb]; s.remove(); };
    const to = setTimeout(() => { done(); rej(new Error('timeout')); }, 9000);
    window[cb] = d => { done(); res(d); };
    s.onerror = () => { done(); rej(new Error('network')); };
    s.src = `${url}&callback=${cb}`; document.head.append(s);
  });
}
const getJSON = async url => { const r = await fetch(url); if (!r.ok) throw new Error(r.status); return r.json(); };
const seconds = v => { if (v == null) return 0; if (String(v).includes(':')) return String(v).split(':').reduce((a, b) => a * 60 + +b, 0); return +v || 0; };

async function searchApple(q) {
  const d = await jsonp(`https://itunes.apple.com/search?media=music&entity=album&limit=6&term=${encodeURIComponent(q)}`);
  return d.results.map(r => ({ id: 'a' + r.collectionId, src: 'apple', ref: r.collectionId, title: r.collectionName, artist: r.artistName, art: r.artworkUrl100.replace(/\d+x\d+bb/, '600x600bb'), year: (r.releaseDate || '').slice(0, 4), full: false }));
}
async function searchArchive(q) {
  const t = q.replace(/["\\()]/g, ' ').trim();
  const query = `(title:(${t}) OR creator:(${t})) AND mediatype:audio AND collection:(netlabels OR audio_music)`;
  const d = await getJSON(`https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=year&rows=6&sort[]=downloads+desc&output=json`);
  return d.response.docs.map(r => ({ id: 'i' + r.identifier, src: 'archive', ref: r.identifier, title: r.title, artist: [].concat(r.creator || 'Unknown artist')[0], art: `https://archive.org/services/img/${r.identifier}`, year: r.year || '', full: true }));
}
const AUDIUS = 'https://api.audius.co/v1', APP = 'app_name=Vinyl';
async function searchAudius(q) { // independent artists, streamed in full
  const d = await getJSON(`${AUDIUS}/playlists/search?query=${encodeURIComponent(q)}&${APP}`);
  return d.data.filter(p => p.is_album).slice(0, 6).map(p => ({ id: 'u' + p.id, src: 'audius', ref: p.id, title: p.playlist_name, artist: p.user.name, art: (p.artwork && (p.artwork['480x480'] || p.artwork['150x150'])) || coverFor(p.playlist_name), year: (p.created_at || '').slice(0, 4), full: true }));
}
async function tracksAudius(a) {
  const d = await getJSON(`${AUDIUS}/playlists/${a.ref}/tracks?${APP}`);
  return d.data.filter(t => t.is_streamable !== false).map(t => ({ title: t.title, url: `${AUDIUS}/tracks/${t.id}/stream?${APP}`, dur: t.duration || 180, known: !!t.duration }));
}
async function tracksApple(a) {
  const d = await jsonp(`https://itunes.apple.com/lookup?id=${a.ref}&entity=song&limit=60`);
  return d.results.filter(r => r.wrapperType === 'track' && r.previewUrl)
    .sort((x, y) => (x.discNumber - y.discNumber) || (x.trackNumber - y.trackNumber))
    .map(r => ({ title: r.trackName, url: r.previewUrl, dur: 30, known: true }));
}
async function tracksArchive(a) {
  const d = await getJSON(`https://archive.org/metadata/${a.ref}`), byKey = new Map();
  for (const f of d.files || []) {
    if (!/\.mp3$/i.test(f.name)) continue;
    const key = (f.original || f.name).replace(/\.[^.]+$/, '').toLowerCase();
    if (byKey.has(key) && +byKey.get(key).size >= +f.size) continue; // same song twice: keep the bigger file
    byKey.set(key, f);
  }
  return [...byKey.values()]
    .sort((x, y) => (parseInt(x.track) || 999) - (parseInt(y.track) || 999) || x.name.localeCompare(y.name, undefined, { numeric: true }))
    .map(f => ({ title: f.title || f.name.replace(/\.mp3$/i, '').replace(/^\d+[\s._-]*/, ''), url: `https://archive.org/download/${a.ref}/${f.name.split('/').map(encodeURIComponent).join('/')}`, dur: seconds(f.length) || 180, known: !!seconds(f.length) }));
}
async function pick(a) {
  say('Pulling the case…');
  try {
    let full = crate.find(c => c.id === a.id);
    if (!full) {
      const t = await ({ archive: tracksArchive, audius: tracksAudius, apple: tracksApple }[a.src])(a);
      if (!t.length) { say('That album has no playable tracks'); return; }
      // a record from the shop floor: already a little dusty
      full = { ...a, tracks: t, cleanedAt: Date.now() - (.15 + Math.random() * .35) * DUST_FULL };
      crate.unshift(full); saveCrate(); renderCrate();
    }
    pullCase(full);
  } catch (e) { say('Could not reach the catalog. Check your connection.'); }
}

/* ---- search box ---- */
const q = $('#q'), box = $('#results'); let timer, seq = 0;
function row(a) {
  const b = document.createElement('button'); b.type = 'button'; b.className = 'result';
  b.innerHTML = '<img alt=""><span><span class="t"></span><span class="a"></span></span><span class="tag"></span>';
  b.querySelector('img').src = a.src === 'apple' ? a.art.replace('600x600', '120x120') : a.art;
  b.querySelector('.t').textContent = a.title; b.querySelector('.a').textContent = `${a.artist}${a.year ? ' · ' + a.year : ''}`;
  b.querySelector('.tag').textContent = a.full ? 'Full album' : '30s preview';
  b.addEventListener('click', () => { box.hidden = true; q.value = ''; pick(a); });
  return b;
}
q.addEventListener('input', () => {
  clearTimeout(timer); const v = q.value.trim();
  if (!v) { box.hidden = true; return; }
  timer = setTimeout(() => {
    const my = ++seq, res = { archive: null, audius: null, apple: null }, fail = {}, done = () => res.archive && res.audius && res.apple; box.hidden = false; box.innerHTML = '<p class="msg">Searching…</p>';
    const paint = () => {
      if (my !== seq) return; box.replaceChildren();
      const groups = [['Full albums', [...(res.archive || []), ...(res.audius || [])]], ['30-second previews', res.apple]];
      let any = false;
      for (const [h, list] of groups) if (list && list.length) { any = true; const t = document.createElement('h4'); t.textContent = h; box.append(t); list.forEach(a => box.append(row(a))); }
      if (done() && !any) {
        box.innerHTML = '<p class="msg"></p>';
        box.firstChild.textContent = fail.archive && fail.audius && fail.apple
          ? 'Could not reach the music catalogs. Check your internet, and if this page is open inside a preview, open it in Chrome or Safari instead.'
          : `No albums for “${v}”`;
      }
      if (any || done()) {
        const own = document.createElement('button'); own.type = 'button'; own.className = 'own';
        own.textContent = 'Want full-length songs? Add an album from your computer'; own.addEventListener('click', () => $('#folderIn').click());
        box.append(own);
      }
      if (!any && !done()) box.innerHTML = '<p class="msg">Searching…</p>';
    };
    [['archive', searchArchive], ['audius', searchAudius], ['apple', searchApple]].forEach(([k, fn]) =>
      fn(v).then(r => { res[k] = r; paint(); }).catch(err => { console.warn(k, 'search failed', err); res[k] = []; fail[k] = true; paint(); }));
  }, 300);
});
q.addEventListener('keydown', e => { if (e.key === 'Escape') { box.hidden = true; q.blur(); } });
document.addEventListener('click', e => { if (!e.target.closest('.search')) box.hidden = true; });

/* ---- crate ---- */
let crate = [];
try { crate = JSON.parse(localStorage.getItem('vinyl.crate2') || '[]'); } catch (e) {}
const saveCrate = () => { try { localStorage.setItem('vinyl.crate2', JSON.stringify(crate.filter(c => !c.local))); } catch (e) {} };
function renderCrate() {
  const w = $('#cases'); w.replaceChildren(); $('#crateCount').textContent = crate.length;
  if (!crate.length) { w.innerHTML = '<p class="crate-empty">The crate is empty. Search for an album, or add a folder of your own music from the menu.</p>'; return; }
  crate.forEach(a => {
    const s = document.createElement('div'); s.className = 'slot'; s.dataset.id = a.id;
    s.innerHTML = '<div class="shelf"><button class="cover" type="button"><img alt=""></button></div><div class="front"><b></b><span></span></div>';
    const img = s.querySelector('img'); img.src = a.art; img.alt = `${a.title} cover`; img.loading = 'lazy';
    s.querySelector('b').textContent = a.title; s.querySelector('span').textContent = a.artist;
    s.querySelector('.cover').title = `${a.title} — ${a.artist}`;
    s.querySelector('.cover').addEventListener('click', () => pullCase(a));
    w.append(s);
  });
  sync();
}
const deck = $('#deck');
$('#cdisc').addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', 'disc'); e.dataTransfer.effectAllowed = 'move'; });
deck.addEventListener('dragover', e => { e.preventDefault(); deck.classList.add('over'); });
deck.addEventListener('dragleave', () => deck.classList.remove('over'));
deck.addEventListener('drop', e => { e.preventDefault(); deck.classList.remove('over'); putOn(); });

/* ---- your own files: full-length songs ---- */
const AUDIO = /\.(mp3|m4a|aac|flac|wav|ogg|opus)$/i, IMG = /\.(jpe?g|png|webp)$/i;
const probe = url => new Promise(res => {
  const a = new Audio(), t = setTimeout(() => res(0), 6000); a.preload = 'metadata';
  a.onloadedmetadata = () => { clearTimeout(t); res(isFinite(a.duration) ? a.duration : 0); };
  a.onerror = () => { clearTimeout(t); res(0); }; a.src = url;
});
function coverFor(title) { // no artwork in the folder: print a plain sleeve
  const c = document.createElement('canvas'); c.width = c.height = 600; const x = c.getContext('2d'), h = seedOf(title) % 360;
  x.fillStyle = `hsl(${h} 62% 40%)`; x.fillRect(0, 0, 600, 600);
  x.fillStyle = `hsl(${(h + 35) % 360} 72% 58%)`; x.beginPath(); x.arc(300, 280, 170, 0, 7); x.fill();
  x.fillStyle = `hsl(${h} 62% 40%)`; x.beginPath(); x.arc(300, 280, 28, 0, 7); x.fill();
  x.fillStyle = '#fff7e6'; x.font = 'italic 500 44px Fraunces, Georgia, serif'; x.textAlign = 'center';
  const words = title.split(' '), lines = ['']; words.forEach(w => { if ((lines.at(-1) + ' ' + w).length > 22) lines.push(w); else lines[lines.length - 1] = (lines.at(-1) + ' ' + w).trim(); });
  lines.slice(0, 2).forEach((l, i) => x.fillText(l, 300, 520 + i * 48 - (Math.min(lines.length, 2) - 1) * 24));
  return c.toDataURL('image/jpeg', .85);
}
async function importFiles(list) {
  const files = [...list], audio = files.filter(f => AUDIO.test(f.name) || f.type.startsWith('audio/'));
  if (!audio.length) { say('No audio files in that selection'); return; }
  say('Reading your files…');
  const groups = new Map();
  for (const f of audio) { const p = f.webkitRelativePath || '', dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''; if (!groups.has(dir)) groups.set(dir, []); groups.get(dir).push(f); }
  let last;
  for (const [dir, fs] of groups) {
    fs.sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
    const folder = dir.split('/').pop() || 'Your music', m = folder.match(/^(.+?)\s+-\s+(.+)$/);
    const pics = files.filter(f => IMG.test(f.name) && (f.webkitRelativePath || '').startsWith(dir ? dir + '/' : ''));
    const pic = pics.find(f => /cover|folder|front|album/i.test(f.name)) || pics[0];
    const tracks = await Promise.all(fs.map(async f => {
      const url = URL.createObjectURL(f), dur = await probe(url);
      return { title: f.name.replace(/\.[^.]+$/, '').replace(/^\d+[\s._-]*/, ''), url, dur: dur || 180, known: !!dur };
    }));
    const title = m ? m[2] : folder;
    last = { id: 'l' + seedOf(dir + title) + Date.now(), src: 'local', local: true, full: true, title, artist: m ? m[1] : 'On your computer', year: '', art: pic ? URL.createObjectURL(pic) : coverFor(title), tracks, cleanedAt: Date.now() - (.15 + Math.random() * .35) * DUST_FULL };
    crate.unshift(last);
  }
  renderCrate(); pullCase(last); closeMenu();
}
for (const [btn, input] of [['#folderBtn', '#folderIn'], ['#filesBtn', '#filesIn']]) {
  $(btn).addEventListener('click', () => $(input).click());
  $(input).addEventListener('change', e => { importFiles(e.target.files); e.target.value = ''; });
}

/* ---- controls and menu ---- */
$('#powerKnob').addEventListener('click', () => { initAudio(); togglePower(); });
$('#roomBtn').addEventListener('click', () => { S.far = !S.far; try { localStorage.setItem('vinyl.far', S.far ? '1' : '0'); } catch (e) {} applyRoom(); });
$('#needleBtn').addEventListener('click', () => { S.armOn ? lift() : lower(0, 0); });
$('#putBtn').addEventListener('click', () => (S.onPlatter ? takeOff() : putOn()));
$('#cleanBtn').addEventListener('click', clean);
$('#boostBtn').addEventListener('click', () => { S.boost = !S.boost; applyLevels(); });
$('#removeBtn').addEventListener('click', () => {
  if (!S.album) return; const a = S.album; takeOff(); crate = crate.filter(c => c.id !== a.id); saveCrate();
  S.album = null; S.dust = 0; $('#ccover').removeAttribute('src'); $('#title').textContent = 'Nothing pulled yet';
  $('#artist').textContent = 'Pick a case from the crate below'; $('#meta').textContent = ''; $('#tracks').replaceChildren();
  renderCrate(); closeMenu(); say('Removed from the crate');
});
document.addEventListener('keydown', e => {
  if (e.code === 'Space' && !/INPUT|BUTTON/.test(e.target.tagName)) { e.preventDefault(); $('#needleBtn').click(); }
  if (e.key === 'Escape') { closeMenu(); closeCrate(); }
});
const openCrate = () => { $('#crate').classList.add('open'); $('#crateBtn').setAttribute('aria-expanded', true); };
const closeCrate = () => { $('#crate').classList.remove('open'); $('#crateBtn').setAttribute('aria-expanded', false); };
$('#crateBtn').addEventListener('click', () => ($('#crate').classList.contains('open') ? closeCrate() : openCrate()));
function openMenu() { $('#drawer').hidden = false; $('#scrim').hidden = false; $('#menuBtn').setAttribute('aria-expanded', true); $('#closeBtn').focus(); }
function closeMenu() { $('#drawer').hidden = true; $('#scrim').hidden = true; $('#menuBtn').setAttribute('aria-expanded', false); }
$('#menuBtn').addEventListener('click', openMenu); $('#closeBtn').addEventListener('click', closeMenu); $('#scrim').addEventListener('click', closeMenu);

/* ---- frame loop: only transforms change per frame ---- */
const platter = $('#platter'); let last = performance.now(), shown = -2, shownT = '', n = 0, lastP = -1;
function frame(now) {
  const dt = Math.min(.05, (now - last) / 1000); last = now; n++;
  const target = S.power ? 1 : 0;
  S.spd += (target - S.spd) * (1 - Math.exp(-dt * (S.power ? 1.5 : .8)));
  if (Math.abs(S.spd - target) < .002) S.spd = target;
  S.ang = (S.ang + S.spd * 200 * dt) % 360;
  platter.style.transform = `rotate(${S.ang.toFixed(2)}deg)`;
  const a = S.audio;
  if (n % 4 === 0) {
    if (ctx && (S.needle || S.runout)) surface(S.runout ? 1.8 : (S.level || 1));
    if (a && S.started) {
      const t = now / 1000, wow = .0025 * Math.sin(t * 2 * Math.PI * .55) + .0012 * Math.sin(t * 2 * Math.PI * 6.1);
      a.playbackRate = clamp(S.spd * (1 + wow), .0625, 4);
      if (S.spd < .12 && !a.paused) a.pause(); else if (S.spd >= .12 && a.paused && !a.ended) a.play().catch(() => {});
    }
  }
  if (S.needle && !S.dragging) {
    arm.classList.remove('glide');
    setArm(thetaOf(S.runout ? R_RUN : posToR(S.idx, a ? a.currentTime : 0)), false);
  } else if (S.runout && !S.dragging) setArm(thetaOf(R_RUN), true);
  const on = S.needle && !S.runout ? S.idx : -1;
  if (on !== shown) { shown = on; lastP = -1; document.querySelectorAll('#tracks li').forEach((r, i) => r.classList.toggle('on', i === on)); }
  if (on >= 0 && S.album) {
    const li = $('#tracks').children[on], dur = tracks()[on].dur, p = a ? clamp(a.currentTime / dur, 0, 1) : 0;
    if (li && Math.abs(p - lastP) > .002) { lastP = p; li.firstChild.style.setProperty('--p', p.toFixed(3)); }
    const txt = `Track ${on + 1} of ${tracks().length} · ${fmt(a ? a.currentTime : 0)}`;
    if (txt !== shownT && S.started) { shownT = txt; say(txt); }
  }
  requestAnimationFrame(frame);
}
setArm(REST, false); renderCrate(); sync(); applyRoom(); if (crate.length) openCrate(); requestAnimationFrame(frame);
window.__vinyl = { S, get ctx() { return ctx; }, get out() { return out; }, pullCase, putOn, lower, lift, clean, setDust: d => { S.dust = d; if (S.album) { S.album.cleanedAt = Date.now() - d * DUST_FULL; saveCrate(); } showDust(); if (S.onPlatter) drawDust(d); applyDust(); } };
})();
