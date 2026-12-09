// JADRI - cliente
(() => {
  const $ = id => document.getElementById(id);
  const G = window.JadriGeometry; // geometría compartida con el servidor
  const socket = io();
  // Resolución de las piezas (más = más nítidas al hacer zoom). Se ajusta según
  // la cantidad de piezas para no pasarse de memoria con puzzles grandes.
  let S = 2;
  // En celulares y tablets hay mucha menos memoria para canvas: texturas más chicas
  const IS_TOUCH = matchMedia('(pointer: coarse)').matches;
  const I = window.JadriI18n, t = I.t; // idiomas (español / inglés)
  const TEXTURE_BUDGET = IS_TOUCH ? 60e6 : 160e6; // bytes aprox. para todas las piezas
  const MAX_IMAGE_SIDE = IS_TOUCH ? 2048 : 4096;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // Giro en pasos de 90°: rot = 0, 1, 2, 3
  const COS = [1, 0, -1, 0], SIN = [0, 1, 0, -1];
  const rotV = (k, x, y) => [x * COS[k] - y * SIN[k], x * SIN[k] + y * COS[k]];

  let room = null, myId = null, img = null, clockOffset = 0;
  let pieceCv = [], paths = [], order = [];
  const locks = new Map();   // grupo -> socket.id
  const players = new Map(); // socket.id -> jugador
  const cursors = new Map(); // socket.id -> {x, y}
  const view = { scale: 1, ox: 0, oy: 0, fit: 1 };
  let drag = null, pan = null, dirty = true, showGhost = false;
  let lastMove = 0, lastCursor = 0, lastTap = null;
  const selected = new Set(); // piezas seleccionadas (selección múltiple)
  let selectMode = false, boardLocked = false, band = null; // band = rectángulo de selección
  const anims = [];           // destellos al encajar piezas: { ids, t0 }

  // ---------------- Sonido (generado, sin archivos) ----------------
  let soundOn = localStorage.getItem('jadri-sound') !== 'off';
  let actx = null;
  function unlockAudio() {
    // Los navegadores solo dejan sonar audio después de que el usuario toca la página
    if (!actx) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return; } }
    if (actx.state === 'suspended') actx.resume();
  }
  function tone(freq, start, dur, vol, type = 'sine') {
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, start);
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(vol, start + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    o.connect(g).connect(actx.destination);
    o.start(start); o.stop(start + dur + 0.02);
  }
  function playSnap(mine) {
    if (!soundOn || !actx || actx.state !== 'running') return;
    const t = actx.currentTime, v = mine ? 0.18 : 0.07;
    tone(520, t, 0.07, v, 'triangle');
    tone(880, t + 0.05, 0.12, v * 0.8, 'triangle');
  }
  function playSolved() {
    if (!soundOn || !actx || actx.state !== 'running') return;
    const t = actx.currentTime;
    [523, 659, 784, 1047].forEach((f, i) => tone(f, t + i * 0.12, 0.35, 0.14, 'triangle'));
  }
  function setSound(on) {
    soundOn = on;
    localStorage.setItem('jadri-sound', on ? 'on' : 'off');
    renderSoundBtn();
    if (on) { unlockAudio(); setTimeout(() => playSnap(true), 30); }
    toast(t(on ? 'sound.on' : 'sound.off'));
  }
  function renderSoundBtn() {
    $('soundBtn').classList.toggle('off', !soundOn);
    $('soundBtn').setAttribute('aria-pressed', String(soundOn));
    $('soundBtn').querySelector('use').setAttribute('href', 'icons.svg#ri-' + (soundOn ? 'volume-up-line' : 'volume-mute-line'));
  }

  const cv = $('cv'), ctx = cv.getContext('2d');
  const hctx = document.createElement('canvas').getContext('2d'); // para detectar clics

  // ---------------- Tema (claro / oscuro / sistema) ----------------
  const T = window.JadriTheme;
  let colors = {};
  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = name => cs.getPropertyValue(name).trim();
    colors = { bg: v('--canvas-bg'), table: v('--table'), frameFill: v('--frame-fill'), frameStroke: v('--frame-stroke'),
      accent: v('--accent'), accentFill: v('--accent-fill') };
  }
  function renderThemeUI() {
    for (const b of document.querySelectorAll('[data-theme-pref]')) b.classList.toggle('on', b.dataset.themePref === T.pref);
    $('gearBtn').title = t('settings.theme', { theme: t('theme.' + T.pref) });
  }
  for (const b of document.querySelectorAll('[data-theme-pref]')) b.onclick = () => T.set(b.dataset.themePref);

  // Engrane flotante: abre/cierra el panel de ajustes
  const setSettingsOpen = open => {
    $('settingsPanel').hidden = !open;
    $('gearBtn').setAttribute('aria-expanded', String(open));
  };
  $('gearBtn').onclick = e => { e.stopPropagation(); setSettingsOpen($('settingsPanel').hidden); };
  document.addEventListener('pointerdown', e => {
    if (!$('settings').contains(e.target)) setSettingsOpen(false);
  });
  addEventListener('keydown', e => { if (e.key === 'Escape') setSettingsOpen(false); });
  T.onChange(() => { readColors(); renderThemeUI(); dirty = true; });
  readColors();
  renderThemeUI();

  // ---------------- Lobby ----------------
  const params = new URLSearchParams(location.search);
  // ---- Apodos al azar (cada quien puede escribir el suyo) ----
  const NICK = {
    es: {
      a: ['Panda', 'Zorro', 'Búho', 'Tigre', 'Koala', 'Delfín', 'Halcón', 'Lince', 'Mapache', 'Pingüino', 'Gato', 'Lobo',
        'Colibrí', 'Tucán', 'Jaguar', 'Nutria', 'Erizo', 'Castor', 'Ajolote', 'Quetzal', 'Oso', 'Conejo', 'Pulpo', 'Camaleón'],
      // adjetivos que no cambian con el género, para que siempre suene bien
      b: ['Veloz', 'Feliz', 'Audaz', 'Valiente', 'Brillante', 'Elegante', 'Ágil', 'Tenaz', 'Genial', 'Paciente', 'Sabio',
        'Azul', 'Verde', 'Dorado', 'Cósmico', 'Lunar', 'Solar', 'Turquesa', 'Gigante', 'Curioso', 'Leal', 'Noble'],
      join: (a, b) => `${a} ${b}`,
    },
    en: {
      a: ['Panda', 'Fox', 'Owl', 'Tiger', 'Koala', 'Dolphin', 'Falcon', 'Lynx', 'Raccoon', 'Penguin', 'Cat', 'Wolf',
        'Hummingbird', 'Toucan', 'Jaguar', 'Otter', 'Hedgehog', 'Beaver', 'Axolotl', 'Bear', 'Bunny', 'Octopus'],
      b: ['Swift', 'Happy', 'Bold', 'Brave', 'Bright', 'Clever', 'Nimble', 'Lucky', 'Cosmic', 'Golden', 'Blue', 'Green',
        'Lunar', 'Solar', 'Mighty', 'Curious', 'Gentle', 'Sunny', 'Witty', 'Calm', 'Jolly', 'Noble'],
      join: (a, b) => `${b} ${a}`,
    },
  };
  const pickOne = list => list[Math.floor(Math.random() * list.length)];
  function randomNick() {
    const L = NICK[I.lang] || NICK.es;
    for (;;) { // el campo admite 16 caracteres
      const n = L.join(pickOne(L.a), pickOne(L.b));
      if (n.length <= 16 && n !== $('name').value) return n;
    }
  }
  // autoNick: el nombre del campo es un apodo generado (se traduce si cambias de idioma)
  let autoNick = localStorage.getItem('jadri-name-auto') === '1';
  $('name').value = localStorage.getItem('jadri-name') || '';
  if (!$('name').value) { $('name').value = randomNick(); autoNick = true; }
  $('name').addEventListener('input', () => { autoNick = false; });
  $('diceBtn').onclick = () => {
    $('name').value = randomNick();
    autoNick = true;
    $('diceBtn').classList.toggle('roll');
  };
  if (params.get('sala')) { $('code').value = params.get('sala').toUpperCase(); $('code').focus(); }

  const getName = () => {
    if (!$('name').value.trim()) { $('name').value = randomNick(); autoNick = true; }
    const n = $('name').value.trim();
    localStorage.setItem('jadri-name', n);
    localStorage.setItem('jadri-name-auto', autoNick ? '1' : '0');
    return n;
  };
  const showErr = m => { $('err').textContent = m; };

  // ---- Partidas recientes (guardadas en este navegador) ----
  let pendingJoin = null;
  const RECENT_KEY = 'jadri-recent';
  // Id anónimo de este navegador: sirve para el límite de partidas por usuario
  const OWNER_KEY = 'jadri-owner';
  const ownerId = localStorage.getItem(OWNER_KEY) || (() => {
    const id = crypto.randomUUID ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(OWNER_KEY, id);
    return id;
  })();
  const loadRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; } };
  const saveRecent = list => localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 12)));

  function rememberGame(pct) {
    if (!room) return;
    const list = loadRecent().filter(g => g.code !== room.code);
    list.unshift({ code: room.code, n: room.pieces.length, pct, at: Date.now() });
    saveRecent(list);
  }
  function forgetGame(code) {
    socket.emit('release', { code, owner: ownerId });
    saveRecent(loadRecent().filter(g => g.code !== code));
    renderRecent();
  }
  function ago(at) {
    const m = Math.round((Date.now() - at) / 60000);
    if (m < 1) return t('ago.now');
    if (m < 60) return t('ago.min', { n: m });
    const h = Math.round(m / 60);
    if (h < 24) return t('ago.h', { n: h });
    const d = Math.round(h / 24);
    return d === 1 ? t('ago.d1') : t('ago.d', { n: d });
  }
  function renderRecent() {
    const list = loadRecent();
    $('recentBox').hidden = list.length === 0;
    $('recent').innerHTML = '';
    for (const g of list) {
      const row = document.createElement('div');
      row.className = 'recent-row';
      const info = document.createElement('div');
      info.className = 'recent-info';
      const code = document.createElement('b');
      code.textContent = g.code;
      const meta = document.createElement('span');
      meta.textContent = t('recent.meta', { n: g.n, state: g.pct >= 100 ? t('recent.done') : g.pct + '%', ago: ago(g.at) });
      info.append(code, meta);
      const bar = document.createElement('div');
      bar.className = 'recent-bar';
      bar.innerHTML = '<i></i>';
      bar.firstChild.style.width = Math.min(100, g.pct) + '%';
      const go = document.createElement('button');
      go.className = 'primary';
      go.textContent = t(g.pct >= 100 ? 'recent.see' : 'recent.continue');
      go.onclick = () => { $('code').value = g.code; $('joinBtn').click(); };
      const del = document.createElement('button');
      del.className = 'icon';
      del.title = t('recent.remove');
      del.setAttribute('aria-label', t('recent.remove'));
      del.innerHTML = '<svg class="ri" aria-hidden="true"><use href="icons.svg#ri-close-line"/></svg>';
      del.onclick = () => forgetGame(g.code);
      row.append(info, bar, go, del);
      $('recent').append(row);
    }
  }
  renderRecent();

  // ---- Opciones de la sala ----
  const MIN_PIECES = 4, MAX_PIECES = 3000;
  let upload = null; // { data, aspect, w, h } de la imagen subida
  // Las fotos se reducen a este lado máximo antes de enviarlas
  const UPLOAD_MAX_SIDE = 2400;
  // Calidad de la foto: lado en píxeles que le toca a cada pieza
  const GOOD_PX = 50, MIN_PX = 32;
  function renderUploadTip(count) {
    const tip = $('uploadTip');
    tip.hidden = $('imgType').value !== 'upload';
    if (tip.hidden) return;
    tip.className = 'legend upload-tip';
    tip.replaceChildren();
    const line = (txt, bold) => { const el = document.createElement(bold ? 'b' : 'span'); el.textContent = txt; tip.append(el, ' '); };
    if (!upload) {
      line(t('up.tip'));
      if (!count) return;
      // tamaño recomendado (foto 3:2) para que cada pieza tenga ~GOOD_PX px de lado
      const w = Math.ceil(Math.sqrt(count * GOOD_PX * GOOD_PX * 1.5) / 100) * 100;
      if (w > UPLOAD_MAX_SIDE) line(t('up.recMax', { n: count, w: UPLOAD_MAX_SIDE }), true);
      else line(t('up.rec', { n: count, w, h: Math.round(w / 1.5 / 100) * 100 }), true);
      return;
    }
    const k = Math.min(1, UPLOAD_MAX_SIDE / Math.max(upload.w, upload.h));
    const area = upload.w * upload.h * k * k;
    line(t('up.size', { w: upload.w, h: upload.h }), true);
    if (!count) return;
    const px = Math.sqrt(area / count);
    const max = n => Math.max(4, Math.floor(area / (n * n) / 10) * 10);
    if (px >= GOOD_PX) { tip.classList.add('ok'); line(t('up.ok', { n: count })); }
    else if (Math.max(upload.w, upload.h) >= UPLOAD_MAX_SIDE) { tip.classList.add('meh'); line(t('up.atMax')); } // ya no mejora con una foto más grande
    else if (px >= MIN_PX) { tip.classList.add('meh'); line(t('up.meh', { max: max(GOOD_PX) })); }
    else { tip.classList.add('bad'); line(t('up.bad', { n: count, max: max(GOOD_PX) })); }
  }

  // ---- Galería de fotos del sitio ----
  let gallery = [], galleryPick = null;
  const galleryItem = () => gallery.find(g => g.id === galleryPick);
  function renderGallery() {
    const box = $('gallery');
    box.replaceChildren();
    for (const g of gallery) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(g.id === galleryPick));
      b.title = g[I.lang] || g.es;
      b.setAttribute('aria-label', b.title);
      const im = document.createElement('img');
      im.src = `gallery/${g.id}-t.jpg`; im.alt = ''; im.loading = 'lazy';
      b.append(im);
      b.onclick = () => { galleryPick = g.id; renderGallery(); updateGridInfo(); };
      box.append(b);
    }
    const sel = galleryItem();
    $('galleryTitle').textContent = sel ? sel[I.lang] || sel.es : '';
  }
  fetch('gallery/index.json').then(r => r.json()).then(list => {
    gallery = list;
    galleryPick = list.length ? list[Math.floor(Math.random() * list.length)].id : null;
    renderGallery();
    if ($('imgType').value === 'gallery') updateGridInfo();
  }).catch(() => {});

  const currentAspect = () => {
    const type = $('imgType').value;
    if (type === 'upload' && upload) return upload.aspect;
    if (type === 'gallery' && galleryItem()) return galleryItem().w / galleryItem().h;
    return 1.5;
  };

  const MODES = {
    normal: { rotate: false, noGuide: false, noFrame: false },
    rotate: { rotate: true, noGuide: false, noFrame: false },
    nohints: { rotate: false, noGuide: true, noFrame: true },
    extreme: { rotate: true, noGuide: true, noFrame: true },
  };

  // Valida la selección y calcula cuántas piezas saldrán de verdad
  function readSpec() {
    let n;
    if ($('size').value === 'custom') {
      const raw = $('customCount').value.trim();
      if (!raw) return { error: t('err.count') };
      if (!/^\d+$/.test(raw)) return { error: t('err.int') };
      n = parseInt(raw, 10);
      if (n < MIN_PIECES) return { error: t('err.min', { n: MIN_PIECES }) };
      if (n > MAX_PIECES) return { error: t('err.max', { n: MAX_PIECES }) };
    } else {
      n = +$('size').value;
    }
    const spec = { shape: $('shape').value, edges: $('edges').value, n, aspect: currentAspect(), seed: 1 };
    const g = G.generate(spec, { noPaths: true }); // el total no depende de la semilla
    return { spec, n, count: g.pieces.length, grid: g.grid };
  }

  // Leyenda de la opción elegida en un <select>
  const showLegend = (selectId, legendId) => {
    const sel = $(selectId);
    $(legendId).textContent = sel.options[sel.selectedIndex].dataset.desc || '';
  };

  function updateGridInfo() {
    showLegend('size', 'sizeDesc');
    showLegend('shape', 'shapeDesc');
    showLegend('edges', 'edgesDesc');
    showLegend('mode', 'modeDesc');
    showLegend('imgType', 'imgDesc');
    // Resumen de las opciones avanzadas (visible con el panel cerrado)
    const label = id => { const s = $(id); return s.options[s.selectedIndex].textContent.replace(/\s*\(.*\)$/, ''); };
    $('advSummary').textContent = `${label('shape')} · ${label('edges')} · ${label('mode')}`;
    $('customRow').hidden = $('size').value !== 'custom';
    const r = readSpec();
    const info = $('gridInfo');
    info.classList.toggle('bad', !!r.error);
    renderUploadTip(r.error ? 0 : r.count);
    if (r.error) { info.textContent = r.error; return; }
    let txt = t('grid.info', { n: r.count });
    if (r.spec.shape === 'grid') txt += ` (${r.grid.cols} × ${r.grid.rows})`;
    if (r.count !== r.n) txt += t('grid.near', { n: r.n });
    info.textContent = txt;
  }

  for (const id of ['size', 'shape', 'edges', 'mode']) $(id).onchange = updateGridInfo;
  $('customCount').oninput = updateGridInfo;
  $('imgType').onchange = () => {
    $('fileRow').hidden = $('imgType').value !== 'upload';
    $('galleryRow').hidden = $('imgType').value !== 'gallery';
    updateGridInfo();
  };
  // al cargar (el navegador puede recordar la última opción elegida)
  $('fileRow').hidden = $('imgType').value !== 'upload';
  $('galleryRow').hidden = $('imgType').value !== 'gallery';
  $('file').onchange = async () => {
    upload = null;
    const f = $('file').files[0];
    if (f) {
      try { upload = await loadUpload(f); } catch { showErr(t('err.readImg')); }
    }
    updateGridInfo();
  };
  updateGridInfo();

  $('createBtn').onclick = () => {
    showErr('');
    const r = readSpec();
    if (r.error) return showErr(r.error);
    let image;
    if ($('imgType').value === 'upload') {
      if (!upload) return showErr(t('err.pickImg'));
      image = { type: 'data', data: upload.data };
    } else if ($('imgType').value === 'gallery' && galleryPick) {
      image = { type: 'gallery', id: galleryPick };
    } else {
      image = { type: 'proc', seed: (Math.random() * 2 ** 31) | 0 };
    }
    $('createBtn').disabled = true;
    $('createBtn').textContent = t('preparing');
    socket.emit('create', { name: getName(), owner: ownerId, spec: r.spec, opts: MODES[$('mode').value], image });
  };

  $('joinBtn').onclick = () => {
    const c = $('code').value.trim().toUpperCase();
    if (c.length < 4) return showErr(t('err.code'));
    showErr('');
    pendingJoin = c;
    socket.emit('join', { code: c, name: getName() });
  };
  $('code').onkeydown = e => { if (e.key === 'Enter') $('joinBtn').click(); };

  function loadUpload(file) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file);
      const im = new Image();
      im.onload = () => {
        const k = Math.min(1, UPLOAD_MAX_SIDE / Math.max(im.width, im.height));
        const c = document.createElement('canvas');
        c.width = Math.round(im.width * k);
        c.height = Math.round(im.height * k);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        res({ data: c.toDataURL('image/jpeg', 0.85), aspect: c.width / c.height, w: im.width, h: im.height });
      };
      im.onerror = rej;
      im.src = url;
    });
  }

  // ---------------- Imagen procedural (paisaje) ----------------
  function mulberry32(a) {
    return () => {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function makeRidge(R) {
    const ws = [];
    for (let k = 0; k < 5; k++) ws.push([(k + 1) * (1 + R() * 2), R() * 6.28, 1 / (k + 1.2)]);
    const tot = ws.reduce((s, w) => s + w[2], 0);
    return x => {
      let v = 0;
      for (const [f, p, a] of ws) v += a * Math.sin(x * f * Math.PI + p);
      return 0.5 + 0.5 * v / tot;
    };
  }

  function drawLandscape(seed, w, h) {
    const R = mulberry32(seed);
    const rnd = (a, b) => a + R() * (b - a);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    const hue = rnd(0, 360);

    const sky = g.createLinearGradient(0, 0, 0, h * 0.75);
    sky.addColorStop(0, `hsl(${hue},55%,20%)`);
    sky.addColorStop(0.55, `hsl(${hue + 30},65%,52%)`);
    sky.addColorStop(1, `hsl(${hue + 55},85%,76%)`);
    g.fillStyle = sky; g.fillRect(0, 0, w, h);

    for (let i = 0; i < 120; i++) {
      const s = rnd(1, 3) * w / 1000;
      g.fillStyle = `rgba(255,255,255,${rnd(0.3, 0.9)})`;
      g.fillRect(rnd(0, w), rnd(0, h * 0.35), s, s);
    }

    const sx = rnd(0.2, 0.8) * w, sy = rnd(0.15, 0.32) * h, sr = rnd(0.05, 0.08) * w;
    const glow = g.createRadialGradient(sx, sy, sr * 0.5, sx, sy, sr * 4);
    glow.addColorStop(0, `hsla(${hue + 60},100%,85%,0.6)`);
    glow.addColorStop(1, `hsla(${hue + 60},100%,85%,0)`);
    g.fillStyle = glow; g.fillRect(0, 0, w, h);
    g.fillStyle = `hsl(${hue + 60},100%,88%)`;
    g.beginPath(); g.arc(sx, sy, sr, 0, 7); g.fill();

    for (let i = 0; i < 7; i++) {
      const cx = rnd(0, w), cy = rnd(0.08, 0.42) * h, cw = rnd(0.06, 0.14) * w;
      g.fillStyle = `rgba(255,255,255,${rnd(0.25, 0.55)})`;
      for (let j = 0; j < 6; j++) {
        g.beginPath();
        g.ellipse(cx + rnd(-cw, cw), cy + rnd(-cw * 0.15, cw * 0.15), cw * rnd(0.3, 0.6), cw * rnd(0.12, 0.22), 0, 0, 7);
        g.fill();
      }
    }

    let front = null, frontBase = 0, frontAmp = 0;
    for (let i = 0; i < 5; i++) {
      const base = h * (0.45 + i * 0.1), amp = h * (0.2 - i * 0.03);
      const f = makeRidge(R);
      g.fillStyle = `hsl(${hue + 20 + i * 28},${30 + i * 8}%,${62 - i * 11}%)`;
      g.beginPath(); g.moveTo(0, h);
      for (let j = 0; j <= 200; j++) g.lineTo(j / 200 * w, base - f(j / 200) * amp);
      g.lineTo(w, h); g.fill();
      if (i === 3) { front = f; frontBase = base; frontAmp = amp; }
    }

    // Árboles sobre la penúltima colina
    for (let k = 0; k < 40; k++) {
      const x = rnd(0, 1), tw = rnd(0.012, 0.025) * w, th = tw * rnd(2, 3.2);
      const y = frontBase - front(x) * frontAmp + rnd(0, h * 0.04);
      g.fillStyle = `hsl(${hue + 120 + rnd(-20, 20)},${rnd(30, 55)}%,${rnd(14, 26)}%)`;
      g.beginPath(); g.moveTo(x * w, y - th); g.lineTo(x * w - tw, y); g.lineTo(x * w + tw, y); g.fill();
    }

    // Flores en primer plano
    for (let k = 0; k < 260; k++) {
      g.fillStyle = `hsl(${rnd(0, 360)},80%,${rnd(55, 75)}%)`;
      g.beginPath(); g.arc(rnd(0, w), rnd(0.88, 1) * h, rnd(1.5, 4) * w / 1000, 0, 7); g.fill();
    }
    return c;
  }

  function loadImage(image, W, H) {
    if (image.type === 'proc') {
      const k = Math.min(S, MAX_IMAGE_SIDE / Math.max(W, H));
      return Promise.resolve(drawLandscape(image.seed, Math.round(W * k), Math.round(H * k)));
    }
    const src = image.type === 'gallery' ? `gallery/${image.id}.jpg` : image.data;
    return new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = src;
    });
  }

  // ---------------- Piezas ----------------
  function computeS() {
    const perPiece = TEXTURE_BUDGET / room.pieces.length / 4; // píxeles por pieza
    S = clamp(Math.sqrt(perPiece) / (room.s * 1.7), 0.75, 2);
  }

  // Dibuja cada pieza una vez en su propio canvas (con origen en su centro)
  function buildPieces(geo) {
    const { W, H } = room;
    const kx = img.width / W, ky = img.height / H; // unidades de mesa -> píxeles de imagen
    pieceCv = []; paths = [];
    for (const gp of geo.pieces) {
      const path = new Path2D();
      for (const cmd of gp.path) {
        if (cmd[0] === 'M') path.moveTo(cmd[1], cmd[2]);
        else path.bezierCurveTo(cmd[1], cmd[2], cmd[3], cmd[4], cmd[5], cmd[6]);
      }
      path.closePath();
      const [bx0, by0, bx1, by1] = gp.bbox;
      const [cx, cy] = gp.c;
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.ceil((bx1 - bx0) * S));
      c.height = Math.max(1, Math.ceil((by1 - by0) * S));
      const x = c.getContext('2d');
      x.scale(S, S); x.translate(-bx0, -by0);
      x.save();
      x.clip(path);
      // Copiar solo el trozo de imagen que cubre esta pieza
      const X0 = Math.max(0, cx + bx0), Y0 = Math.max(0, cy + by0);
      const X1 = Math.min(W, cx + bx1), Y1 = Math.min(H, cy + by1);
      if (X1 > X0 && Y1 > Y0) {
        x.drawImage(img, X0 * kx, Y0 * ky, (X1 - X0) * kx, (Y1 - Y0) * ky, X0 - cx, Y0 - cy, X1 - X0, Y1 - Y0);
      }
      x.lineWidth = 2.5; x.strokeStyle = 'rgba(0,0,0,0.35)'; x.stroke(path);
      x.translate(-0.7, -0.7); x.lineWidth = 1.2; x.strokeStyle = 'rgba(255,255,255,0.35)'; x.stroke(path);
      x.restore();
      pieceCv.push({ cv: c, bx0, by0, bw: bx1 - bx0, bh: by1 - by0 });
      paths.push(path);
    }
    order = room.pieces.map(p => p.id);
  }

  // ---------------- Estado de juego ----------------
  // Mueve todo el grupo de `piece` de modo que su centro quede en (x, y)
  function setGroupPos(piece, x, y) {
    x = clamp(x, 0, room.world.w);
    y = clamp(y, 0, room.world.h);
    for (const q of room.pieces) {
      if (q.g === piece.g) {
        const [ox, oy] = rotV(piece.rot, q.c[0] - piece.c[0], q.c[1] - piece.c[1]);
        q.x = x + ox; q.y = y + oy; q.rot = piece.rot;
      }
    }
  }

  function rotateGroupLocal(piece) {
    piece.rot = (piece.rot + 1) % 4;
    setGroupPos(piece, piece.x, piece.y);
  }

  function bringToTop(g) {
    const top = [], rest = [];
    for (const id of order) (room.pieces[id].g === g ? top : rest).push(id);
    order = rest.concat(top);
  }

  function bringIdsToTop(ids) {
    const top = [], rest = [];
    for (const id of order) (ids.has(id) ? top : rest).push(id);
    order = rest.concat(top);
  }

  function applyPieces(list) {
    for (const u of list) Object.assign(room.pieces[u.id], { x: u.x, y: u.y, rot: u.r, g: u.g });
  }

  function updateProgress() {
    const total = room.pieces.length;
    const groups = new Set(room.pieces.map(p => p.g)).size;
    const pct = Math.round((total - groups) / (total - 1) * 100);
    $('bar').style.width = pct + '%';
    $('pct').textContent = pct + '%';
    rememberGame(pct);
  }

  // Lista de jugadores, uno por renglón (tú primero)
  function renderPlayers() {
    const list = $('players');
    list.innerHTML = '';
    const all = [...players.values()].sort((a, b) => (b.id === myId) - (a.id === myId));
    for (const p of all) {
      const li = document.createElement('li');
      const dot = document.createElement('i');
      dot.style.background = p.color;
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = p.name;
      li.title = p.name;
      li.append(dot, nm);
      if (p.id === myId) {
        li.className = 'me';
        const you = document.createElement('span');
        you.className = 'you';
        you.textContent = t('you');
        li.append(you);
      }
      list.append(li);
    }
    $('playersCount').textContent = room && room.cap ? all.length + '/' + room.cap : all.length;
    placePlayersBox();
  }
  // Debajo de la barra superior y sin tapar la barra de herramientas
  function placePlayersBox() {
    const box = $('playersBox');
    const top = Math.round($('hud').getBoundingClientRect().bottom) + 8;
    box.style.top = top + 'px';
    const tools = $('tools').getBoundingClientRect();
    const toolsBelow = tools.left < 230 && tools.top > top; // escritorio: barra a la izquierda
    const limit = toolsBelow && tools.width < 80 ? tools.top - 10 : innerHeight * 0.45;
    box.style.maxHeight = Math.max(80, limit - top) + 'px';
  }
  const PLAYERS_KEY = 'jadri-players-open';
  function setPlayersOpen(open) {
    $('players').hidden = !open;
    $('playersHead').setAttribute('aria-expanded', String(open));
    localStorage.setItem(PLAYERS_KEY, open ? '1' : '0');
  }
  $('playersHead').onclick = () => setPlayersOpen($('players').hidden);
  // En celular empieza plegada para no tapar la mesa
  setPlayersOpen((localStorage.getItem(PLAYERS_KEY) ?? (IS_TOUCH ? '0' : '1')) === '1');
  addEventListener('resize', () => { if (room) placePlayersBox(); });

  const fmt = ms => {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = s % 60;
    return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
  };
  // Tiempo jugado: solo cuenta mientras hay alguien en la sala
  const elapsed = () => {
    if (room.solvedMs != null) return room.solvedMs;
    return room.playedMs + (room.activeSince ? (Date.now() - clockOffset) - room.activeSince : 0);
  };
  setInterval(() => {
    if (!room) return;
    $('timer').textContent = fmt(elapsed());
  }, 500);

  function toast(msg) {
    $('toast').textContent = msg;
    $('toast').hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { $('toast').hidden = true; }, 1800);
  }

  function showSolved() {
    $('solvedTime').textContent = t('solved.time', { time: fmt(room.solvedMs) });
    showPrintStep('offer');
    $('solved').hidden = false;
  }

  function renderHint() {
    if (!room) return;
    $('hint').textContent = IS_TOUCH
      ? t('hint.touch') + (room.opts.rotate ? t('hint.touch.rot') : '')
      : t('hint.desk') + (room.opts.rotate ? t('hint.desk.rot') : '') + t('hint.desk.keys');
  }

  // ---------------- Idioma ----------------
  function renderLangUI() {
    for (const b of document.querySelectorAll('[data-lang]')) b.classList.toggle('on', b.dataset.lang === I.lang);
  }
  for (const b of document.querySelectorAll('[data-lang]')) b.onclick = () => I.set(b.dataset.lang);
  I.onChange(() => {
    renderLangUI(); renderThemeUI(); updateGridInfo(); renderRecent(); renderGallery();
    if (autoNick && !room) $('name').value = randomNick(); // apodo en el nuevo idioma
    if (room) { renderHint(); renderPlayers(); if (room.solvedMs != null) $('solvedTime').textContent = t('solved.time', { time: fmt(room.solvedMs) }); }
    if (!$('err').textContent) return;
    showErr(''); // el mensaje anterior quedó en el otro idioma
  });
  renderLangUI();

  // ---------------- Red ----------------
  // El administrador borró la sala: volver al inicio con un aviso
  socket.on('roomClosed', () => {
    if (room) { saveRecent(loadRecent().filter(g => g.code !== room.code)); }
    sessionStorage.setItem('jadri-closed', '1');
    location.href = '/';
  });
  if (sessionStorage.getItem('jadri-closed')) {
    sessionStorage.removeItem('jadri-closed');
    showErr(t('err.closed'));
  }

  socket.on('errorMsg', m => {
    showErr(typeof m === 'string' ? m : t(m.key, m));
    $('createBtn').disabled = false;
    $('createBtn').textContent = t('create.title');
    // si la sala ya no existe se quita de la lista; si solo está llena, se conserva
    if (pendingJoin && m.key === 'err.noRoom') forgetGame(pendingJoin);
    pendingJoin = null;
  });

  // Si se cae la conexión (o se reinicia el servidor), volver a entrar solo
  socket.on('connect', () => {
    if (room) socket.emit('join', { code: room.code, name: getName() });
  });

  socket.on('state', async st => {
    pendingJoin = null;
    drag = null; pan = null; band = null; pending = null; bgTap = null;
    selected.clear(); anims.length = 0;
    const geo = G.generate(st.spec); // misma receta = mismas piezas que el servidor
    if (geo.pieces.length !== st.pieces.length) {
      showErr(t('err.rebuild'));
      return;
    }
    room = st; myId = st.you;
    room.pieces = st.pieces.map(([x, y, rot, g], id) => ({ id, x, y, rot, g, c: geo.pieces[id].c, rad: geo.pieces[id].rad }));
    clockOffset = Date.now() - st.now;
    locks.clear();
    for (const [g, s] of Object.entries(st.locks)) locks.set(+g, s);
    players.clear();
    for (const p of st.players) players.set(p.id, p);
    history.replaceState(null, '', '?sala=' + st.code);
    computeS();
    try { img = await loadImage(st.image, st.W, st.H); }
    catch { showErr(t('err.loadImg')); return; }
    buildPieces(geo);
    $('lobby').hidden = true;
    $('game').hidden = false;
    $('roomCode').textContent = st.code;
    showGhost = false;
    $('ghostBtn').classList.remove('on');
    $('ghostBtn').hidden = room.opts.noGuide || room.opts.noFrame;
    $('imageBtn').hidden = room.opts.noGuide;
    closeViewer(); setPreviewOpen(false);
    renderHint();
    resize(); fitView(); renderPlayers(); updateProgress(); renderSelection(); renderSoundBtn();
    $('solved').hidden = true;
    if (st.solvedMs != null) showSolved();
  });

  socket.on('players', list => {
    players.clear();
    for (const p of list) players.set(p.id, p);
    if (room) { renderPlayers(); dirty = true; }
  });

  socket.on('locked', ({ g, by }) => {
    if (!room) return;
    locks.set(g, by);
    if (by !== myId) bringToTop(g);
    dirty = true;
  });

  socket.on('moved', ({ id, x, y }) => {
    if (!room) return;
    setGroupPos(room.pieces[id], x, y);
    dirty = true;
  });

  socket.on('rotated', ({ id, x, y, r }) => {
    if (!room) return;
    const p = room.pieces[id];
    p.rot = r;
    setGroupPos(p, x, y);
    dirty = true;
  });

  socket.on('update', ({ pieces, unlock, joined, by }) => {
    if (!room) return;
    applyPieces(pieces);
    const dg = draggingGroups();
    for (const g of unlock) if (!dg.has(g)) locks.delete(g);
    if (pieces.length) bringIdsToTop(new Set(pieces.map(p => p.id)));
    if (joined && pieces.length) {
      anims.push({ ids: pieces.slice(0, 400).map(p => p.id), t0: performance.now() });
      playSnap(by === myId);
    }
    updateProgress();
    dirty = true;
  });

  socket.on('movedMany', list => {
    if (!room) return;
    for (const m of list) setGroupPos(room.pieces[m.id], m.x, m.y);
    dirty = true;
  });

  socket.on('arranged', ({ pieces, by, name }) => {
    if (!room) return;
    applyPieces(pieces);
    if (pieces.length) bringIdsToTop(new Set(pieces.map(p => p.id)));
    if (by === myId) toast(pieces.length ? t('arranged.me', { n: pieces.length }) : t('arranged.none'));
    else if (pieces.length) toast(t('arranged.other', { name }));
    dirty = true;
  });

  socket.on('solved', ({ solvedMs }) => {
    if (!room) return;
    room.solvedMs = solvedMs;
    rememberGame(100);
    playSolved();
    showSolved();
  });

  socket.on('cursor', ({ id, x, y }) => { cursors.set(id, { x, y }); dirty = true; });
  socket.on('cursorGone', ({ id }) => { cursors.delete(id); dirty = true; });

  socket.on('disconnect', () => { if (room) toast(t('disconnected')); });

  // ---------------- Vista y dibujo ----------------
  function resize() {
    const dpr = devicePixelRatio || 1;
    cv.width = Math.round(innerWidth * dpr);
    cv.height = Math.round(innerHeight * dpr);
    dirty = true;
  }
  // Espacio libre bajo la barra superior (en celular la barra puede ocupar dos renglones)
  function viewArea() {
    const top = Math.round($('hud').getBoundingClientRect().bottom) + 8;
    return { top, w: innerWidth, h: Math.max(100, innerHeight - top - 30) };
  }
  function fitView() {
    const a = viewArea();
    view.fit = Math.min(a.w / room.world.w, a.h / room.world.h);
    view.scale = view.fit;
    view.ox = (a.w - room.world.w * view.scale) / 2;
    view.oy = a.top + (a.h - room.world.h * view.scale) / 2;
    lastW = innerWidth; lastH = innerHeight;
    dirty = true;
  }
  // Al cambiar el tamaño (girar el celular, aparecer la barra del navegador) se conserva
  // el zoom y lo que estaba en el centro, en vez de volver a la vista completa.
  let lastW = innerWidth, lastH = innerHeight;
  addEventListener('resize', () => {
    if (!room) return;
    const cx = (lastW / 2 - view.ox) / view.scale, cy = (lastH / 2 - view.oy) / view.scale;
    const rel = view.scale / view.fit;
    resize();
    const a = viewArea();
    view.fit = Math.min(a.w / room.world.w, a.h / room.world.h);
    view.scale = view.fit * rel;
    view.ox = innerWidth / 2 - cx * view.scale;
    view.oy = innerHeight / 2 - cy * view.scale;
    lastW = innerWidth; lastH = innerHeight;
    dirty = true;
  });

  function toWorld(e) {
    const r = cv.getBoundingClientRect();
    return [(e.clientX - r.left - view.ox) / view.scale, (e.clientY - r.top - view.oy) / view.scale];
  }

  // Transformación del canvas para dibujar una pieza en (x, y) con giro rot
  function pieceTransform(x, y, rot) {
    const dpr = devicePixelRatio || 1, k = dpr * view.scale;
    ctx.setTransform(k * COS[rot], k * SIN[rot], -k * SIN[rot], k * COS[rot],
      dpr * (view.ox + view.scale * x), dpr * (view.oy + view.scale * y));
  }

  function draw() {
    requestAnimationFrame(draw);
    if (!dirty || !room) return;
    dirty = false;
    const dpr = devicePixelRatio || 1, sc = view.scale;
    const worldTransform = () => ctx.setTransform(dpr * sc, 0, 0, dpr * sc, dpr * view.ox, dpr * view.oy);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, cv.width, cv.height);
    worldTransform();

    // Mesa
    ctx.fillStyle = colors.table;
    ctx.beginPath(); ctx.roundRect(0, 0, room.world.w, room.world.h, 24); ctx.fill();

    // Marco (no se muestra en los modos sin pistas)
    if (!room.opts.noFrame) {
      const f = room.frame;
      ctx.fillStyle = colors.frameFill;
      ctx.fillRect(f.x, f.y, room.W, room.H);
      if (showGhost) {
        ctx.globalAlpha = 0.2;
        ctx.drawImage(img, f.x, f.y, room.W, room.H);
        ctx.globalAlpha = 1;
      }
      ctx.strokeStyle = colors.frameStroke;
      ctx.lineWidth = 2 / sc;
      ctx.setLineDash([8 / sc, 6 / sc]);
      ctx.strokeRect(f.x, f.y, room.W, room.H);
      ctx.setLineDash([]);
    }

    const dgs = draggingGroups(), selG = selected.size ? selectedGroups() : null;
    const mine = [];
    // Solo dibujar lo que está en pantalla
    const vx0 = -view.ox / sc, vy0 = -view.oy / sc;
    const vx1 = (innerWidth - view.ox) / sc, vy1 = (innerHeight - view.oy) / sc;
    for (const id of order) {
      const p = room.pieces[id];
      if (dgs.has(p.g)) { mine.push(p); continue; }
      if (p.x + p.rad < vx0 || p.y + p.rad < vy0 || p.x - p.rad > vx1 || p.y - p.rad > vy1) continue;
      const pc = pieceCv[id];
      pieceTransform(p.x, p.y, p.rot);
      ctx.drawImage(pc.cv, pc.bx0, pc.by0, pc.bw, pc.bh);
      const by = locks.get(p.g);
      if (by && by !== myId) {
        const pl = players.get(by);
        ctx.strokeStyle = pl ? pl.color : '#fff';
        ctx.lineWidth = 3 / sc;
        ctx.stroke(paths[id]);
      } else if (selG && selG.has(p.g)) {
        ctx.strokeStyle = colors.accent;
        ctx.lineWidth = 3 / sc;
        ctx.stroke(paths[id]);
      }
    }
    // Grupo que estoy arrastrando: sombra y luego encima de todo
    if (mine.length) {
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      for (const p of mine) { pieceTransform(p.x + 6, p.y + 9, p.rot); ctx.fill(paths[p.id]); }
      for (const p of mine) {
        const pc = pieceCv[p.id];
        pieceTransform(p.x, p.y, p.rot);
        ctx.drawImage(pc.cv, pc.bx0, pc.by0, pc.bw, pc.bh);
        if (drag && drag.multi) { ctx.strokeStyle = colors.accent; ctx.lineWidth = 3 / sc; ctx.stroke(paths[p.id]); }
      }
    }

    // Destello al encajar: un contorno que crece y se desvanece
    const tnow = performance.now();
    for (let i = anims.length - 1; i >= 0; i--) {
      const a = anims[i], k = (tnow - a.t0) / 550;
      if (k >= 1) { anims.splice(i, 1); continue; }
      ctx.strokeStyle = `rgba(255, 236, 140, ${(1 - k) * 0.95})`;
      ctx.lineWidth = (2 + 7 * k) / sc;
      for (const id of a.ids) { const p = room.pieces[id]; pieceTransform(p.x, p.y, p.rot); ctx.stroke(paths[id]); }
    }
    if (anims.length) dirty = true; // seguir animando en el siguiente cuadro

    // Rectángulo de selección
    if (band) {
      worldTransform();
      const x = Math.min(band.x0, band.x1), y = Math.min(band.y0, band.y1);
      const w = Math.abs(band.x1 - band.x0), h = Math.abs(band.y1 - band.y0);
      ctx.fillStyle = colors.accentFill;
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = 1.5 / sc;
      ctx.setLineDash([6 / sc, 4 / sc]);
      ctx.strokeRect(x, y, w, h);
      ctx.setLineDash([]);
    }

    // Cursores de los demás
    worldTransform();
    for (const [id, c] of cursors) {
      const pl = players.get(id);
      if (!pl) continue;
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.scale(1 / sc, 1 / sc);
      ctx.fillStyle = pl.color;
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, 18); ctx.lineTo(5, 13); ctx.lineTo(12, 13); ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.font = '600 12px system-ui, sans-serif';
      const tw = ctx.measureText(pl.name).width;
      ctx.beginPath(); ctx.roundRect(12, 16, tw + 10, 18, 9); ctx.fill();
      ctx.fillStyle = '#111';
      ctx.fillText(pl.name, 17, 29);
      ctx.restore();
    }
  }
  requestAnimationFrame(draw);

  function pieceAt(wx, wy) {
    for (let i = order.length - 1; i >= 0; i--) {
      const p = room.pieces[order[i]];
      const dx = wx - p.x, dy = wy - p.y;
      if (dx * dx + dy * dy > p.rad * p.rad) continue;
      const [lx, ly] = rotV((4 - p.rot) % 4, dx, dy); // pasar a coordenadas de la pieza
      if (hctx.isPointInPath(paths[p.id], lx, ly)) return p;
    }
    return null;
  }

  // ---------------- Entrada ----------------
  // Pedir al servidor que gire una pieza que no estoy arrastrando
  function requestRotate(p) {
    if (!room.opts.rotate || !p) return;
    const by = locks.get(p.g);
    if (by && by !== myId) {
      const pl = players.get(by);
      return toast(t('moving', { name: pl ? pl.name : t('someone') }));
    }
    socket.emit('rotate', { id: p.id });
  }

  // Girar el grupo que estoy arrastrando (se ve al instante y se avisa al servidor)
  function rotateDragged() {
    if (!drag || drag.multi || !room.opts.rotate) return;
    const p = room.pieces[drag.id];
    rotateGroupLocal(p);
    socket.emit('rotate', { id: p.id });
    dirty = true;
  }

  // ---- Selección múltiple (se guardan piezas; su grupo se calcula al momento) ----
  const lockedByOther = g => { const by = locks.get(g); return by && by !== myId; };
  function selectedGroups() {
    const gs = new Set();
    for (const id of selected) gs.add(room.pieces[id].g);
    return gs;
  }
  function toggleSelect(p) {
    const g = p.g;
    if (selectedGroups().has(g)) { for (const id of [...selected]) if (room.pieces[id].g === g) selected.delete(id); }
    else selected.add(p.id);
    renderSelection();
  }
  function clearSelection() {
    if (!selected.size) return;
    selected.clear();
    renderSelection();
  }
  function renderSelection() {
    const n = room ? selectedGroups().size : 0;
    $('selCount').hidden = n === 0;
    $('selCount').textContent = n;
    dirty = true;
  }
  function setSelectMode(on) {
    selectMode = on;
    $('selectBtn').classList.toggle('on', on);
    $('selectBtn').setAttribute('aria-pressed', String(on));
    if (!on) clearSelection();
    toast(t(on ? (IS_TOUCH ? 'select.on.touch' : 'select.on.desk') : 'select.off'));
    dirty = true;
  }
  function setBoardLocked(on) {
    boardLocked = on;
    $('lockBtn').classList.toggle('on', on);
    $('lockBtn').setAttribute('aria-pressed', String(on));
    $('lockBtn').querySelector('use').setAttribute('href', 'icons.svg#ri-' + (on ? 'lock-line' : 'lock-unlock-line'));
    toast(t(on ? 'lock.on' : 'lock.off'));
  }

  // Empieza a arrastrar `p` (y, si multi, todos los grupos seleccionados)
  function startDrag(p, wx, wy, e, multi) {
    let reps = [p.id];
    if (multi) {
      const seen = new Set([p.g]);
      for (const id of selected) {
        const q = room.pieces[id];
        if (seen.has(q.g) || lockedByOther(q.g)) continue;
        seen.add(q.g);
        reps.push(q.id);
      }
    }
    multi = reps.length > 1;
    drag = {
      id: p.id, g: p.g, multi, sx: e.clientX, sy: e.clientY, t: performance.now(),
      groups: reps.map(id => ({ id, offX: wx - room.pieces[id].x, offY: wy - room.pieces[id].y })),
    };
    const gs = new Set(reps.map(id => room.pieces[id].g));
    for (const g of gs) locks.set(g, myId);
    bringIdsToTop(new Set(room.pieces.filter(q => gs.has(q.g)).map(q => q.id)));
    dirty = true;
    if (!multi) {
      const g = p.g;
      socket.emit('grab', { id: p.id }, res => {
        if (res.ok) return;
        if (drag && drag.id === p.id) drag = null;
        if (res.by) locks.set(g, res.by); else locks.delete(g);
        applyPieces(res.pieces);
        dirty = true;
      });
    } else {
      socket.emit('grabMany', { ids: reps }, ({ granted }) => {
        const ok = new Set(granted);
        for (const id of reps) if (!ok.has(id)) locks.delete(room.pieces[id].g);
        if (drag) drag.groups = drag.groups.filter(gr => ok.has(gr.id));
        dirty = true;
      });
    }
  }
  const draggingGroups = () => new Set(drag ? drag.groups.map(gr => room.pieces[gr.id].g) : []);

  cv.addEventListener('contextmenu', e => e.preventDefault());
  // Clic derecho (también funciona mientras se arrastra con el izquierdo)
  cv.addEventListener('mousedown', e => {
    if (e.button !== 2 || !room) return;
    if (drag) return rotateDragged();
    const [wx, wy] = toWorld(e);
    requestRotate(pieceAt(wx, wy));
  });
  // Atajos: R girar · S selección múltiple · B bloquear tablero · M sonido · Esc quitar selección
  addEventListener('keydown', e => {
    if (!room || $('game').hidden || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!vw.hidden) { if (e.key === 'Escape') closeViewer(); return; }
    const k = e.key.toLowerCase();
    if (k === 'r') {
      if (drag) rotateDragged();
      else if (lastHover) requestRotate(lastHover);
    } else if (k === 's') setSelectMode(!selectMode);
    else if (k === 'b') setBoardLocked(!boardLocked);
    else if (k === 'm') setSound(!soundOn);
    else if (k === 'i') setPreviewOpen(pv.hidden);
    else if (e.key === 'Escape') { band = null; clearSelection(); }
  });
  let lastHover = null;

  // ---- Varios dedos: pellizcar para zoom (y mover la vista con dos dedos) ----
  const touches = new Map(); // pointerId -> {x, y}
  let pinch = null;
  const pinchInfo = () => {
    const [a, b] = [...touches.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  };
  function startPinch() {
    if (drag) endPointer(null); // soltar la pieza que se estaba arrastrando
    pan = null; band = null; pending = null; bgTap = null;
    const r = cv.getBoundingClientRect(), i = pinchInfo();
    pinch = { d0: i.d, s0: view.scale, mx0: i.mx - r.left, my0: i.my - r.top, ox0: view.ox, oy0: view.oy };
  }
  function movePinch() {
    const r = cv.getBoundingClientRect(), i = pinchInfo();
    const maxScale = Math.max(view.fit * 5, 180 / room.s);
    const ns = clamp(pinch.s0 * i.d / pinch.d0, view.fit * 0.6, maxScale);
    // El punto del mundo que estaba bajo los dedos al empezar sigue bajo los dedos
    const wx = (pinch.mx0 - pinch.ox0) / pinch.s0, wy = (pinch.my0 - pinch.oy0) / pinch.s0;
    view.scale = ns;
    view.ox = (i.mx - r.left) - wx * ns;
    view.oy = (i.my - r.top) - wy * ns;
    dirty = true;
  }

  let pending = null; // pieza tocada en modo selección: toque = (des)seleccionar, arrastre = mover
  let bgTap = null;   // toque en el fondo: si no se mueve, quita la selección
  const capture = e => { try { cv.setPointerCapture(e.pointerId); } catch {} };
  cv.addEventListener('pointerdown', e => {
    if (!room || e.button !== 0) return;
    unlockAudio();
    if (e.pointerType === 'touch') {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) {
        if (boardLocked) return; // tablero bloqueado: sin zoom
        capture(e); return startPinch();
      }
      if (touches.size > 2 || pinch) return;
    }
    const [wx, wy] = toWorld(e);
    const p = pieceAt(wx, wy);
    const sel = selectMode || e.shiftKey || e.ctrlKey || e.metaKey;
    capture(e);
    if (p) {
      if (lockedByOther(p.g)) {
        const pl = players.get(locks.get(p.g));
        toast(t('moving', { name: pl ? pl.name : t('someone') }));
        return;
      }
      if (sel) { pending = { id: p.id, wx, wy, sx: e.clientX, sy: e.clientY }; return; }
      startDrag(p, wx, wy, e, selectedGroups().has(p.g));
    } else if (sel) {
      band = { x0: wx, y0: wy, x1: wx, y1: wy, add: e.shiftKey || e.ctrlKey || e.metaKey || selectMode };
    } else {
      bgTap = { x: e.clientX, y: e.clientY };
      if (!boardLocked) {
        pan = { x: e.clientX, y: e.clientY, ox: view.ox, oy: view.oy };
        cv.style.cursor = 'grabbing';
      }
    }
  });

  cv.addEventListener('pointermove', e => {
    if (!room) return;
    if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch) { if (touches.size >= 2) movePinch(); return; }
    const [wx, wy] = toWorld(e);
    const now = performance.now();
    if (pending && Math.hypot(e.clientX - pending.sx, e.clientY - pending.sy) > 6) {
      // En modo selección, arrastrar una pieza la agrega y mueve toda la selección
      const p = room.pieces[pending.id];
      if (!selectedGroups().has(p.g)) { selected.add(p.id); renderSelection(); }
      startDrag(p, pending.wx, pending.wy, e, true);
      pending = null;
    }
    if (drag) {
      const moves = [];
      for (const gr of drag.groups) {
        const p = room.pieces[gr.id];
        setGroupPos(p, wx - gr.offX, wy - gr.offY);
        moves.push({ id: p.id, x: p.x, y: p.y });
      }
      dirty = true;
      if (now - lastMove > 33 && moves.length) {
        lastMove = now;
        if (drag.multi) socket.emit('moveMany', { moves });
        else socket.emit('move', moves[0]);
      }
    } else if (band) {
      band.x1 = wx; band.y1 = wy;
      dirty = true;
    } else if (pan) {
      view.ox = pan.ox + (e.clientX - pan.x);
      view.oy = pan.oy + (e.clientY - pan.y);
      dirty = true;
    } else if (!pending) {
      lastHover = pieceAt(wx, wy);
      cv.style.cursor = lastHover ? 'grab' : (selectMode ? 'crosshair' : 'default');
    }
    if (now - lastCursor > 50) {
      lastCursor = now;
      socket.emit('cursor', { x: wx, y: wy });
    }
  });

  function endPointer(e) {
    if (drag) {
      const moves = drag.groups.map(gr => { const p = room.pieces[gr.id]; return { id: p.id, x: p.x, y: p.y }; });
      if (drag.multi) socket.emit('dropMany', { moves });
      else if (moves.length) socket.emit('drop', moves[0]);
      // Doble toque sin mover = girar (útil en celulares)
      const now = performance.now();
      const isTap = !drag.multi && e && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 6 && now - drag.t < 300;
      if (isTap && room.opts.rotate) {
        const p = room.pieces[drag.id];
        if (lastTap && lastTap.g === p.g && now - lastTap.t < 400) {
          socket.emit('rotate', { id: p.id });
          lastTap = null;
        } else {
          lastTap = { g: p.g, t: now };
        }
      }
      drag = null;
      dirty = true;
    }
    if (pending) { if (e) toggleSelect(room.pieces[pending.id]); pending = null; }
    if (band) {
      // Agregar a la selección las piezas cuyo centro quedó dentro del rectángulo
      const x0 = Math.min(band.x0, band.x1), x1 = Math.max(band.x0, band.x1);
      const y0 = Math.min(band.y0, band.y1), y1 = Math.max(band.y0, band.y1);
      const gs = selectedGroups();
      if (e) for (const p of room.pieces) {
        if (p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1 || gs.has(p.g) || lockedByOther(p.g)) continue;
        gs.add(p.g); selected.add(p.id);
      }
      band = null;
      renderSelection();
    }
    if (bgTap && e && Math.hypot(e.clientX - bgTap.x, e.clientY - bgTap.y) < 6) clearSelection();
    bgTap = null;
    if (pan) { pan = null; cv.style.cursor = 'default'; }
  }
  function liftPointer(e, cancelled) {
    touches.delete(e.pointerId);
    if (pinch) {
      // Al terminar el pellizco no se empieza nada nuevo hasta levantar todos los dedos
      if (touches.size === 0) pinch = null;
      return;
    }
    endPointer(cancelled ? null : e);
  }
  cv.addEventListener('pointerup', e => liftPointer(e, false));
  cv.addEventListener('pointercancel', e => liftPointer(e, true));

  cv.addEventListener('wheel', e => {
    if (!room) return;
    e.preventDefault();
    if (boardLocked) return; // tablero bloqueado: sin zoom
    const k = Math.exp(-e.deltaY * 0.0015);
    // Zoom máximo: que una pieza se vea de ~180 px en pantalla
    const maxScale = Math.max(view.fit * 5, 180 / room.s);
    const ns = clamp(view.scale * k, view.fit * 0.6, maxScale);
    const r = cv.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    view.ox = mx - (mx - view.ox) * ns / view.scale;
    view.oy = my - (my - view.oy) * ns / view.scale;
    view.scale = ns;
    dirty = true;
  }, { passive: false });

  // ---------------- Imagen de referencia: ventanita flotante y vista ampliada ----------------
  const pv = $('preview'), pvCv = $('pvCv'), vw = $('viewer'), vwCv = $('vwCv');
  let pvMoved = false;
  const canSeeImage = () => room && !room.opts.noGuide; // en "Sin pistas" no hay imagen guía

  function drawContain(canvas) {
    const dpr = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h || !img) return;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const c = canvas.getContext('2d');
    const k = Math.min(w / img.width, h / img.height);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.imageSmoothingQuality = 'high';
    c.drawImage(img, (w - img.width * k) / 2, (h - img.height * k) / 2, img.width * k, img.height * k);
  }
  function setPreviewOpen(open) {
    if (open && !canSeeImage()) return;
    pv.hidden = !open;
    $('imageBtn').classList.toggle('on', open);
    $('imageBtn').setAttribute('aria-pressed', String(open));
    if (open) {
      if (!pvMoved) { pv.style.left = ''; pv.style.right = ''; pv.style.top = (Math.round($('hud').getBoundingClientRect().bottom) + 10) + 'px'; }
      keepPreviewInside();
      drawContain(pvCv);
    }
  }
  function keepPreviewInside() {
    if (pv.hidden || !pvMoved) return;
    const r = pv.getBoundingClientRect();
    pv.style.left = clamp(r.left, 0, Math.max(0, innerWidth - r.width)) + 'px';
    pv.style.top = clamp(r.top, 0, Math.max(0, innerHeight - 40)) + 'px';
  }
  // Redibujar al cambiar de tamaño (la esquina de la ventanita se puede arrastrar)
  new ResizeObserver(() => { if (!pv.hidden) drawContain(pvCv); }).observe(pv);
  addEventListener('resize', () => { keepPreviewInside(); if (!vw.hidden) { resizeViewer(); } });

  // Mover la ventanita arrastrando su barra
  let pvDrag = null;
  $('pvHead').addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    const r = pv.getBoundingClientRect();
    pvDrag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    try { $('pvHead').setPointerCapture(e.pointerId); } catch {}
  });
  $('pvHead').addEventListener('pointermove', e => {
    if (!pvDrag) return;
    pvMoved = true;
    pv.style.right = 'auto';
    pv.style.left = clamp(e.clientX - pvDrag.dx, 0, innerWidth - pv.offsetWidth) + 'px';
    pv.style.top = clamp(e.clientY - pvDrag.dy, 0, innerHeight - 40) + 'px';
  });
  const endPvDrag = () => { pvDrag = null; };
  $('pvHead').addEventListener('pointerup', endPvDrag);
  $('pvHead').addEventListener('pointercancel', endPvDrag);

  // ---- Vista ampliada: rueda o pellizco para zoom, arrastrar para moverse, doble clic/toque para acercar ----
  const vz = { s: 1, ox: 0, oy: 0, fit: 1 };
  const vwPtrs = new Map();
  let vwPan = null, vwPinch = null, vwLastTap = 0;
  function drawViewer() {
    const dpr = devicePixelRatio || 1, c = vwCv.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, vwCv.width, vwCv.height);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.imageSmoothingQuality = 'high';
    c.drawImage(img, vz.ox, vz.oy, img.width * vz.s, img.height * vz.s);
  }
  function fitViewer() {
    const w = innerWidth, h = innerHeight - 80;
    vz.fit = Math.min(w / img.width, h / img.height) * 0.95;
    vz.s = vz.fit;
    vz.ox = (w - img.width * vz.s) / 2;
    vz.oy = (h - img.height * vz.s) / 2 + 10;
    drawViewer();
  }
  function resizeViewer() {
    const dpr = devicePixelRatio || 1;
    vwCv.width = Math.round(innerWidth * dpr); vwCv.height = Math.round(innerHeight * dpr);
    fitViewer();
  }
  function zoomViewer(ns, mx, my) {
    ns = clamp(ns, vz.fit * 0.8, Math.max(vz.fit * 12, 4));
    vz.ox = mx - (mx - vz.ox) * ns / vz.s;
    vz.oy = my - (my - vz.oy) * ns / vz.s;
    vz.s = ns;
    drawViewer();
  }
  function openViewer() {
    if (!canSeeImage()) return;
    vw.hidden = false;
    resizeViewer();
  }
  const closeViewer = () => { vw.hidden = true; vwPtrs.clear(); vwPan = vwPinch = null; };

  vwCv.addEventListener('wheel', e => { e.preventDefault(); zoomViewer(vz.s * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY); }, { passive: false });
  vwCv.addEventListener('pointerdown', e => {
    vwPtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { vwCv.setPointerCapture(e.pointerId); } catch {}
    if (vwPtrs.size === 2) {
      const [a, b] = [...vwPtrs.values()];
      vwPinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: vz.s };
      vwPan = null;
      return;
    }
    // Doble clic / doble toque: acercar ahí (o volver a la vista completa)
    const now = performance.now();
    if (now - vwLastTap < 300) {
      vwLastTap = 0;
      if (vz.s > vz.fit * 1.5) fitViewer(); else zoomViewer(vz.fit * 3, e.clientX, e.clientY);
      return;
    }
    vwLastTap = now;
    vwPan = { x: e.clientX, y: e.clientY, ox: vz.ox, oy: vz.oy };
    vwCv.style.cursor = 'grabbing';
  });
  vwCv.addEventListener('pointermove', e => {
    if (!vwPtrs.has(e.pointerId)) return;
    vwPtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (vwPinch && vwPtrs.size >= 2) {
      const [a, b] = [...vwPtrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      zoomViewer(vwPinch.s0 * d / vwPinch.d0, (a.x + b.x) / 2, (a.y + b.y) / 2);
    } else if (vwPan) {
      vz.ox = vwPan.ox + e.clientX - vwPan.x;
      vz.oy = vwPan.oy + e.clientY - vwPan.y;
      drawViewer();
    }
  });
  const vwUp = e => {
    vwPtrs.delete(e.pointerId);
    if (vwPtrs.size < 2) vwPinch = null;
    if (vwPtrs.size === 0) { vwPan = null; vwCv.style.cursor = 'grab'; }
  };
  vwCv.addEventListener('pointerup', vwUp);
  vwCv.addEventListener('pointercancel', vwUp);
  $('vwIn').onclick = () => zoomViewer(vz.s * 1.5, innerWidth / 2, innerHeight / 2);
  $('vwOut').onclick = () => zoomViewer(vz.s / 1.5, innerWidth / 2, innerHeight / 2);
  $('vwFit').onclick = fitViewer;
  $('vwClose').onclick = closeViewer;
  $('pvExpand').onclick = openViewer;
  pvCv.onclick = openViewer;
  $('pvClose').onclick = () => setPreviewOpen(false);
  $('imageBtn').onclick = () => setPreviewOpen(pv.hidden);

  // ---------------- Botones del HUD ----------------
  // En celulares abre el menú de compartir del sistema (WhatsApp, Messenger…); en computadora copia el enlace
  const CAN_SHARE = IS_TOUCH && typeof navigator.share === 'function';
  if (CAN_SHARE) {
    $('copyBtn').querySelector('use').setAttribute('href', 'icons.svg#ri-share-line');
  }
  $('copyBtn').dataset.i18nTitle = CAN_SHARE ? 'share.title' : 'copy.title';
  $('copyBtn').querySelector('.lbl').dataset.i18n = CAN_SHARE ? 'share.btn' : 'copy.btn';
  I.apply($('hud'));
  $('copyBtn').onclick = async () => {
    const link = location.origin + '/?sala=' + room.code;
    if (CAN_SHARE) {
      try {
        await navigator.share({ title: 'JADRI Puzzles', text: t('share.text', { code: room.code }), url: link });
        return;
      } catch (e) {
        if (e.name === 'AbortError') return; // cerró el menú sin compartir
      }
    }
    try { await navigator.clipboard.writeText(link); toast(t('copied', { link })); }
    catch {
      // Dentro de un iframe (itch.io) el portapapeles moderno puede estar bloqueado: método clásico
      const ta = document.createElement('textarea');
      ta.value = link; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
      document.body.append(ta); ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch {}
      ta.remove();
      toast(ok ? t('copied', { link }) : link);
    }
  };
  $('ghostBtn').onclick = () => {
    showGhost = !showGhost;
    $('ghostBtn').classList.toggle('on', showGhost);
    dirty = true;
  };
  $('fitBtn').onclick = fitView;
  $('arrangeBtn').onclick = () => { unlockAudio(); socket.emit('arrange'); };
  $('selectBtn').onclick = () => setSelectMode(!selectMode);
  $('lockBtn').onclick = () => setBoardLocked(!boardLocked);
  $('soundBtn').onclick = () => setSound(!soundOn);
  $('againBtn').onclick = () => { location.href = '/'; };
  $('exitBtn').onclick = () => { location.href = '/'; };
  $('closeSolved').onclick = () => { $('solved').hidden = true; };

  // ---- Prueba de interés: rompecabezas impreso (todavía no se vende) ----
  const solvedCard = $('solved').querySelector('.card');
  const printSent = () => sessionStorage.getItem('jadri-print-' + room.code) === 'sent';
  const showPrintStep = step => { // 'offer' | 'form' | 'thanks'
    solvedCard.hidden = step !== 'offer';
    $('printBox').hidden = step !== 'form';
    $('printThanks').hidden = step !== 'thanks';
  };
  const sendInterest = data => fetch('/api/print-interest', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: room.code, lang: I.lang, ...data }),
  });
  $('printBtn').onclick = () => {
    if (printSent()) return showPrintStep('thanks');
    // contar el clic una sola vez por sala (aunque no llene el formulario)
    if (!sessionStorage.getItem('jadri-print-' + room.code)) {
      sessionStorage.setItem('jadri-print-' + room.code, 'click');
      sendInterest({ type: 'click' }).catch(() => {});
    }
    $('printErr').textContent = '';
    showPrintStep('form');
    $('printEmail').focus();
  };
  $('printBack').onclick = $('printDone').onclick = () => showPrintStep('offer');
  $('printBox').onsubmit = async e => {
    e.preventDefault();
    const email = $('printEmail').value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { $('printErr').textContent = t('print.err.email'); return $('printEmail').focus(); }
    $('printSend').disabled = true; $('printSend').textContent = t('print.sending');
    try {
      const r = await sendInterest({ type: 'form', email, size: $('printSize').value, price: $('printPrice').value, note: $('printNote').value });
      if (!r.ok) throw new Error(r.status);
      sessionStorage.setItem('jadri-print-' + room.code, 'sent');
      showPrintStep('thanks');
    } catch (err) {
      $('printErr').textContent = t(String(err.message) === '400' ? 'print.err.email' : 'print.err.send');
    } finally {
      $('printSend').disabled = false; $('printSend').textContent = t('print.send');
    }
  };
})();
