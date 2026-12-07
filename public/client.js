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

  const cv = $('cv'), ctx = cv.getContext('2d');
  const hctx = document.createElement('canvas').getContext('2d'); // para detectar clics

  // ---------------- Tema (claro / oscuro / sistema) ----------------
  const T = window.JadriTheme;
  const THEME_NAMES = { system: 'Sistema', light: 'Claro', dark: 'Oscuro' };
  let colors = {};
  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = name => cs.getPropertyValue(name).trim();
    colors = { bg: v('--canvas-bg'), table: v('--table'), frameFill: v('--frame-fill'), frameStroke: v('--frame-stroke') };
  }
  function renderThemeUI() {
    for (const b of document.querySelectorAll('[data-theme-pref]')) b.classList.toggle('on', b.dataset.themePref === T.pref);
    $('gearBtn').title = `Ajustes · Tema: ${THEME_NAMES[T.pref]}`;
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
  $('name').value = localStorage.getItem('jadri-name') || '';
  if (params.get('sala')) { $('code').value = params.get('sala').toUpperCase(); $('code').focus(); }

  const getName = () => {
    const n = $('name').value.trim() || 'Jugador';
    localStorage.setItem('jadri-name', n);
    return n;
  };
  const showErr = m => { $('err').textContent = m; };

  // ---- Partidas recientes (guardadas en este navegador) ----
  let pendingJoin = null;
  const RECENT_KEY = 'jadri-recent';
  const loadRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; } };
  const saveRecent = list => localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 12)));

  function rememberGame(pct) {
    if (!room) return;
    const list = loadRecent().filter(g => g.code !== room.code);
    list.unshift({ code: room.code, n: room.pieces.length, pct, at: Date.now() });
    saveRecent(list);
  }
  function forgetGame(code) {
    saveRecent(loadRecent().filter(g => g.code !== code));
    renderRecent();
  }
  function ago(t) {
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return 'hace un momento';
    if (m < 60) return `hace ${m} min`;
    const h = Math.round(m / 60);
    if (h < 24) return `hace ${h} h`;
    const d = Math.round(h / 24);
    return `hace ${d} día${d === 1 ? '' : 's'}`;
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
      meta.textContent = `${g.n} piezas · ${g.pct >= 100 ? 'completado' : g.pct + '%'} · ${ago(g.at)}`;
      info.append(code, meta);
      const bar = document.createElement('div');
      bar.className = 'recent-bar';
      bar.innerHTML = '<i></i>';
      bar.firstChild.style.width = Math.min(100, g.pct) + '%';
      const go = document.createElement('button');
      go.className = 'primary';
      go.textContent = g.pct >= 100 ? 'Ver' : 'Continuar';
      go.onclick = () => { $('code').value = g.code; $('joinBtn').click(); };
      const del = document.createElement('button');
      del.className = 'icon';
      del.title = 'Quitar de la lista';
      del.setAttribute('aria-label', 'Quitar de la lista');
      del.innerHTML = '<svg class="ri" aria-hidden="true"><use href="icons.svg#ri-close-line"/></svg>';
      del.onclick = () => forgetGame(g.code);
      row.append(info, bar, go, del);
      $('recent').append(row);
    }
  }
  renderRecent();

  // ---- Opciones de la sala ----
  const MIN_PIECES = 4, MAX_PIECES = 3000;
  let upload = null; // { data, aspect } de la imagen subida

  const currentAspect = () => ($('imgType').value === 'upload' && upload ? upload.aspect : 1.5);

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
      if (!raw) return { error: 'Escribe cuántas piezas quieres' };
      if (!/^\d+$/.test(raw)) return { error: 'Usa solo números enteros' };
      n = parseInt(raw, 10);
      if (n < MIN_PIECES) return { error: `Mínimo ${MIN_PIECES} piezas` };
      if (n > MAX_PIECES) return { error: `Máximo ${MAX_PIECES} piezas` };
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
    if (r.error) { info.textContent = r.error; return; }
    let txt = `Se armará con ${r.count} piezas`;
    if (r.spec.shape === 'grid') txt += ` (${r.grid.cols} × ${r.grid.rows})`;
    if (r.count !== r.n) txt += ` — lo más cercano a ${r.n} que permite esta forma`;
    info.textContent = txt;
  }

  for (const id of ['size', 'shape', 'edges', 'mode']) $(id).onchange = updateGridInfo;
  $('customCount').oninput = updateGridInfo;
  $('imgType').onchange = () => { $('fileRow').hidden = $('imgType').value !== 'upload'; updateGridInfo(); };
  $('file').onchange = async () => {
    upload = null;
    const f = $('file').files[0];
    if (f) {
      try { upload = await loadUpload(f); } catch { showErr('No se pudo leer la imagen'); }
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
      if (!upload) return showErr('Elige una imagen primero');
      image = { type: 'data', data: upload.data };
    } else {
      image = { type: 'proc', seed: (Math.random() * 2 ** 31) | 0 };
    }
    $('createBtn').disabled = true;
    $('createBtn').textContent = 'Preparando piezas…';
    socket.emit('create', { name: getName(), spec: r.spec, opts: MODES[$('mode').value], image });
  };

  $('joinBtn').onclick = () => {
    const c = $('code').value.trim().toUpperCase();
    if (c.length < 4) return showErr('Escribe el código de 4 letras');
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
        const k = Math.min(1, 2400 / Math.max(im.width, im.height));
        const c = document.createElement('canvas');
        c.width = Math.round(im.width * k);
        c.height = Math.round(im.height * k);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        res({ data: c.toDataURL('image/jpeg', 0.85), aspect: c.width / c.height });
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
    return new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = image.data;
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

  function renderPlayers() {
    $('players').innerHTML = '';
    for (const p of players.values()) {
      const el = document.createElement('span');
      el.className = 'chip';
      const dot = document.createElement('i');
      dot.style.background = p.color;
      el.append(dot, p.name + (p.id === myId ? ' (tú)' : ''));
      $('players').append(el);
    }
  }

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
    $('solvedTime').textContent = 'Lo armaron en ' + fmt(room.solvedMs) + ' de juego.';
    $('solved').hidden = false;
  }

  // ---------------- Red ----------------
  socket.on('errorMsg', m => {
    showErr(m);
    $('createBtn').disabled = false;
    $('createBtn').textContent = 'Crear sala';
    if (pendingJoin) { forgetGame(pendingJoin); pendingJoin = null; }
  });

  // Si se cae la conexión (o se reinicia el servidor), volver a entrar solo
  socket.on('connect', () => {
    if (room) socket.emit('join', { code: room.code, name: getName() });
  });

  socket.on('state', async st => {
    pendingJoin = null;
    drag = null; pan = null;
    const geo = G.generate(st.spec); // misma receta = mismas piezas que el servidor
    if (geo.pieces.length !== st.pieces.length) {
      showErr('No se pudo reconstruir el rompecabezas de esta sala');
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
    catch { showErr('No se pudo cargar la imagen de la sala'); return; }
    buildPieces(geo);
    $('lobby').hidden = true;
    $('game').hidden = false;
    $('roomCode').textContent = st.code;
    showGhost = false;
    $('ghostBtn').classList.remove('on');
    $('ghostBtn').hidden = room.opts.noGuide || room.opts.noFrame;
    $('hint').textContent = IS_TOUCH
      ? 'Arrastra piezas · Arrastra el fondo para moverte · Pellizca para zoom' +
        (room.opts.rotate ? ' · Doble toque para girar' : '')
      : 'Arrastra piezas · Arrastra el fondo para moverte · Rueda para zoom' +
        (room.opts.rotate ? ' · Girar: clic derecho, R o doble toque' : '') + ' · Se guarda sola';
    resize(); fitView(); renderPlayers(); updateProgress();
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

  socket.on('update', ({ pieces, unlock }) => {
    if (!room) return;
    applyPieces(pieces);
    for (const g of unlock) if (!drag || drag.g !== g) locks.delete(g);
    if (pieces.length) bringIdsToTop(new Set(pieces.map(p => p.id)));
    updateProgress();
    dirty = true;
  });

  socket.on('solved', ({ solvedMs }) => {
    if (!room) return;
    room.solvedMs = solvedMs;
    rememberGame(100);
    showSolved();
  });

  socket.on('cursor', ({ id, x, y }) => { cursors.set(id, { x, y }); dirty = true; });
  socket.on('cursorGone', ({ id }) => { cursors.delete(id); dirty = true; });

  socket.on('disconnect', () => { if (room) toast('Conexión perdida… reconectando'); });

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

    const dg = drag ? room.pieces[drag.id].g : -1;
    const mine = [];
    // Solo dibujar lo que está en pantalla
    const vx0 = -view.ox / sc, vy0 = -view.oy / sc;
    const vx1 = (innerWidth - view.ox) / sc, vy1 = (innerHeight - view.oy) / sc;
    for (const id of order) {
      const p = room.pieces[id];
      if (p.g === dg) { mine.push(p); continue; }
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
      }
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
      return toast((pl ? pl.name : 'Alguien') + ' está moviendo esa pieza');
    }
    socket.emit('rotate', { id: p.id });
  }

  // Girar el grupo que estoy arrastrando (se ve al instante y se avisa al servidor)
  function rotateDragged() {
    if (!drag || !room.opts.rotate) return;
    const p = room.pieces[drag.id];
    rotateGroupLocal(p);
    socket.emit('rotate', { id: p.id });
    dirty = true;
  }

  cv.addEventListener('contextmenu', e => e.preventDefault());
  // Clic derecho (también funciona mientras se arrastra con el izquierdo)
  cv.addEventListener('mousedown', e => {
    if (e.button !== 2 || !room) return;
    if (drag) return rotateDragged();
    const [wx, wy] = toWorld(e);
    requestRotate(pieceAt(wx, wy));
  });
  addEventListener('keydown', e => {
    if (!room || e.target.tagName === 'INPUT') return;
    if (e.key === 'r' || e.key === 'R') {
      if (drag) rotateDragged();
      else if (lastHover) requestRotate(lastHover);
    }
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
    pan = null;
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

  const capture = e => { try { cv.setPointerCapture(e.pointerId); } catch {} };
  cv.addEventListener('pointerdown', e => {
    if (!room || e.button !== 0) return;
    if (e.pointerType === 'touch') {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) { capture(e); return startPinch(); }
      if (touches.size > 2 || pinch) return;
    }
    const [wx, wy] = toWorld(e);
    const p = pieceAt(wx, wy);
    capture(e);
    if (p) {
      const by = locks.get(p.g);
      if (by && by !== myId) {
        const pl = players.get(by);
        toast((pl ? pl.name : 'Alguien') + ' está moviendo esa pieza');
        return;
      }
      const g = p.g;
      drag = { id: p.id, g, offX: wx - p.x, offY: wy - p.y, sx: e.clientX, sy: e.clientY, t: performance.now() };
      locks.set(g, myId);
      bringToTop(g);
      dirty = true;
      socket.emit('grab', { id: p.id }, res => {
        if (res.ok) return;
        if (drag && drag.id === p.id) drag = null;
        if (res.by) locks.set(g, res.by); else locks.delete(g);
        applyPieces(res.pieces);
        dirty = true;
      });
    } else {
      pan = { x: e.clientX, y: e.clientY, ox: view.ox, oy: view.oy };
      cv.style.cursor = 'grabbing';
    }
  });

  cv.addEventListener('pointermove', e => {
    if (!room) return;
    if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch) { if (touches.size >= 2) movePinch(); return; }
    const [wx, wy] = toWorld(e);
    const now = performance.now();
    if (drag) {
      const p = room.pieces[drag.id];
      setGroupPos(p, wx - drag.offX, wy - drag.offY);
      dirty = true;
      if (now - lastMove > 33) {
        lastMove = now;
        socket.emit('move', { id: p.id, x: p.x, y: p.y });
      }
    } else if (pan) {
      view.ox = pan.ox + (e.clientX - pan.x);
      view.oy = pan.oy + (e.clientY - pan.y);
      dirty = true;
    } else {
      lastHover = pieceAt(wx, wy);
      cv.style.cursor = lastHover ? 'grab' : 'default';
    }
    if (now - lastCursor > 50) {
      lastCursor = now;
      socket.emit('cursor', { x: wx, y: wy });
    }
  });

  function endPointer(e) {
    if (drag) {
      const p = room.pieces[drag.id];
      socket.emit('drop', { id: p.id, x: p.x, y: p.y });
      // Doble toque sin mover = girar (útil en celulares)
      const now = performance.now();
      const isTap = e && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 6 && now - drag.t < 300;
      if (isTap && room.opts.rotate) {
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

  // ---------------- Botones del HUD ----------------
  // En celulares abre el menú de compartir del sistema (WhatsApp, Messenger…); en computadora copia el enlace
  const CAN_SHARE = IS_TOUCH && typeof navigator.share === 'function';
  if (CAN_SHARE) {
    $('copyBtn').title = 'Compartir enlace para invitar';
    $('copyBtn').querySelector('.lbl').textContent = ' Invitar';
    $('copyBtn').querySelector('use').setAttribute('href', 'icons.svg#ri-share-line');
  }
  $('copyBtn').onclick = async () => {
    const link = location.origin + '/?sala=' + room.code;
    if (CAN_SHARE) {
      try {
        await navigator.share({ title: 'JADRI Puzzles', text: '¡Ven a armar un rompecabezas conmigo! Sala ' + room.code, url: link });
        return;
      } catch (e) {
        if (e.name === 'AbortError') return; // cerró el menú sin compartir
      }
    }
    try { await navigator.clipboard.writeText(link); toast('Enlace copiado: ' + link); }
    catch { toast(link); }
  };
  $('ghostBtn').onclick = () => {
    showGhost = !showGhost;
    $('ghostBtn').classList.toggle('on', showGhost);
    dirty = true;
  };
  $('fitBtn').onclick = fitView;
  $('againBtn').onclick = () => { location.href = '/'; };
  $('exitBtn').onclick = () => { location.href = '/'; };
  $('closeSolved').onclick = () => { $('solved').hidden = true; };
})();
