// JADRI - servidor
// El servidor guarda el estado "oficial" de cada sala: posición y giro de cada
// pieza, qué grupos están unidos y quién está arrastrando cada grupo.
// Las partidas se guardan en disco (carpeta data/rooms) para poder continuarlas
// después, incluso si el servidor se reinicia.

const express = require('express');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Server } = require('socket.io');
const G = require('./public/geometry.js'); // misma geometría que usa el navegador

const PORT = process.env.PORT || 3000;
const MAX_PIECES = 3000;        // lo que puede pedir el jugador
const MAX_REAL_PIECES = 3300;   // algunas formas generan unas piezas de más
const COLORS = ['#ff5d73', '#3ddc97', '#4f8bff', '#ffa94d', '#c77dff', '#3fd0e0', '#ff7ad9', '#c3e85b', '#ffd43b', '#a0a8ff'];
const UNLOAD_MS = 10 * 60 * 1000;            // sacar de memoria salas vacías tras 10 min (siguen en disco)
const KEEP_MS = 60 * 24 * 60 * 60 * 1000;    // borrar del disco partidas sin jugar en 60 días
const MAX_PLAYERS = 15;                       // jugadores a la vez en una sala (tope)
const MIN_PLAYERS = 4;                        // aun en rompecabezas chicos caben al menos 4
const PIECES_PER_PLAYER = 10;                 // 1 jugador por cada 10 piezas
const roomCap = room => Math.max(MIN_PLAYERS, Math.min(MAX_PLAYERS, Math.floor(room.pieces.length / PIECES_PER_PLAYER)));
const MAX_GAMES = 10;                         // partidas sin terminar que puede tener creadas cada usuario
const OWNER_RE = /^[A-Za-z0-9-]{8,64}$/;      // id anónimo que genera cada navegador
const SAVE_DELAY_MS = 1500;                  // agrupar cambios antes de escribir
// En Railway, al conectar un Volume se define RAILWAY_VOLUME_MOUNT_PATH automáticamente
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const ROOMS_DIR = path.join(DATA_DIR, 'rooms');
fs.mkdirSync(ROOMS_DIR, { recursive: true });

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 12e6 });
// Los enlaces de sala (/?sala=ABCD) son la misma portada: que los buscadores no los indexen
app.use((req, res, next) => {
  if (req.query.sala) res.set('X-Robots-Tag', 'noindex, follow');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.get('/admin', (req, res) => res.set('X-Robots-Tag', 'noindex').sendFile(path.join(__dirname, 'public', 'admin.html')));

// ---------------- Prueba de interés: rompecabezas impreso ----------------
// Cada clic en "¿Lo quieres impreso?" y cada formulario enviado se agrega como una línea JSON.
// Para ver el resumen: /api/print-interest?key=... (variable de entorno ADMIN_KEY; sin ella está apagado).
const crypto = require('crypto');
const INTEREST_FILE = path.join(DATA_DIR, 'print-interest.jsonl');
const PRINT_SIZES = ['252', '500', '1000', 'unsure'];
const PRINT_PRICES = ['lt20', '20-30', '30-40', 'gt40'];
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const interestHits = new Map(); // ip -> [tiempos], para frenar abusos (no se guarda la ip)
app.set('trust proxy', 1); // Railway pasa la ip real del visitante en X-Forwarded-For

app.post('/api/print-interest', express.json({ limit: '4kb' }), (req, res) => {
  const now = Date.now();
  const hits = (interestHits.get(req.ip) || []).filter(t => now - t < 3600e3);
  if (hits.length >= 30) return res.status(429).json({ ok: false });
  hits.push(now); interestHits.set(req.ip, hits);

  const b = req.body || {};
  const code = CODE_RE.test(b.code) ? b.code : null;
  const entry = { at: new Date(now).toISOString(), type: b.type === 'form' ? 'form' : 'click', code,
    lang: b.lang === 'en' ? 'en' : 'es' };
  const room = code && rooms.get(code);
  if (room) Object.assign(entry, { pieces: room.pieces.length, shape: room.spec.shape, photo: room.image.type === 'data' });
  if (entry.type === 'form') {
    const email = String(b.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ ok: false, error: 'email' });
    entry.email = email;
    entry.size = PRINT_SIZES.includes(b.size) ? b.size : 'unsure';
    entry.price = PRINT_PRICES.includes(b.price) ? b.price : null;
    entry.note = String(b.note || '').slice(0, 500);
  }
  fs.appendFile(INTEREST_FILE, JSON.stringify(entry) + '\n', err => {
    if (err) { console.error('No se pudo guardar el interés', err.message); return res.status(500).json({ ok: false }); }
    res.json({ ok: true });
  });
});

// La clave va en el encabezado X-Admin-Key (o ?key=); sin ADMIN_KEY configurada todo esto está apagado
function isAdmin(req) {
  const key = String(req.get('x-admin-key') || req.query.key || '');
  const admin = process.env.ADMIN_KEY || '';
  return !!admin && key.length === admin.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(admin));
}

app.get('/api/print-interest', (req, res) => {
  if (!isAdmin(req)) return res.status(404).end();
  let rows = [];
  try { rows = fs.readFileSync(INTEREST_FILE, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch {}
  const forms = rows.filter(r => r.type === 'form');
  const count = (list, k) => list.reduce((o, r) => (o[r[k]] = (o[r[k]] || 0) + 1, o), {});
  res.set('Cache-Control', 'no-store').json({
    clicks: rows.length - forms.length, forms: forms.length,
    uniqueEmails: new Set(forms.map(f => f.email)).size,
    bySize: count(forms, 'size'), byPrice: count(forms, 'price'), byLang: count(forms, 'lang'),
    entries: forms,
  });
});

const rooms = new Map(); // salas cargadas en memoria

// Galería de fotos incluidas en el sitio (public/gallery/index.json)
let GALLERY = new Set();
try { GALLERY = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'gallery', 'index.json'), 'utf8')).map(g => g.id)); }
catch (e) { console.error('No se pudo leer la galería:', e.message); }
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = v => Math.round(v * 10) / 10;

const CODE_RE = /^[A-HJ-NP-Z2-9]{4}$/; // también evita rutas raras en los nombres de archivo
const stateFile = code => path.join(ROOMS_DIR, code + '.json');
const imageFile = code => path.join(ROOMS_DIR, code + '.img');

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s;
  do {
    s = '';
    for (let i = 0; i < 4; i++) s += A[Math.floor(Math.random() * A.length)];
  } while (rooms.has(s) || fs.existsSync(stateFile(s)));
  return s;
}

// Giro en pasos de 90°: rot = 0, 1, 2, 3
const COS = [1, 0, -1, 0], SIN = [0, 1, 0, -1];
const rotV = (k, x, y) => [x * COS[k] - y * SIN[k], x * SIN[k] + y * COS[k]];

// ---------------- Validación de lo que pide el jugador ----------------
function cleanSpec(d = {}) {
  if (!G.SHAPES.includes(d.shape)) return { error: { key: 'err.shape' } };
  if (!G.EDGES.includes(d.edges)) return { error: { key: 'err.edges' } };
  const n = Number(d.n);
  if (!Number.isInteger(n)) return { error: { key: 'err.int' } };
  if (n < 4) return { error: { key: 'err.min', n: 4 } };
  if (n > MAX_PIECES) return { error: { key: 'err.max', n: MAX_PIECES } };
  const aspect = clamp(+d.aspect || 1.5, 0.25, 4);
  return { spec: { shape: d.shape, edges: d.edges, n, aspect, seed: (Math.random() * 2 ** 31) | 0 } };
}

function cleanOpts(o = {}) {
  return { rotate: !!o.rotate, noGuide: !!o.noGuide, noFrame: !!o.noFrame };
}

// ---------------- Salas ----------------
// Tamaño de la mesa: espacio para el marco + todas las piezas sueltas
function layout(geo) {
  const { W, H, s } = geo, n = geo.pieces.length;
  const area = W * H * 2.2 + n * (s * 1.7) ** 2 * 1.6;
  let ww = Math.sqrt(area * 1.55), wh = area / ww;
  ww = Math.max(ww, W * 1.6, 2000); wh = Math.max(wh, H * 1.6, 1300);
  const world = { w: Math.round(ww), h: Math.round(wh) };
  return { world, frame: { x: (world.w - W) / 2, y: (world.h - H) / 2 } };
}

function buildRoom(code, spec, opts, image, geo) {
  const { world, frame } = layout(geo);
  return {
    code, spec, opts, image, W: geo.W, H: geo.H, s: geo.s, world, frame,
    // c = centro de la pieza en la imagen armada, nb = vecinas, x/y = centro en la mesa
    pieces: geo.pieces.map(gp => ({ id: gp.id, c: gp.c, nb: gp.nb, rad: gp.rad, border: gp.border, x: 0, y: 0, rot: 0, g: gp.id })),
    locks: new Map(),   // grupo -> socket.id
    players: new Map(), // socket.id -> { id, name, color }
    playedMs: 0,        // tiempo jugado acumulado (solo cuenta con alguien en la sala)
    activeSince: null,  // desde cuándo hay jugadores conectados
    solvedMs: null,     // tiempo jugado al completarlo
    createdAt: Date.now(),
    emptySince: null,
    saveTimer: null,
    lastArrange: 0,
  };
}

// ---------------- Partidas por usuario ----------------
// dueño -> códigos de sus partidas sin terminar (las terminadas no cuentan)
const owned = new Map();
function addOwned(owner, code) {
  if (!owner) return;
  if (!owned.has(owner)) owned.set(owner, new Set());
  owned.get(owner).add(code);
}
function dropOwned(owner, code) {
  const set = owner && owned.get(owner);
  if (!set) return;
  set.delete(code);
  if (!set.size) owned.delete(owner);
}
const ownedCount = owner => (owned.get(owner) || { size: 0 }).size;

function createRoom(spec, opts, image, geo, owner) {
  const code = makeCode();
  const room = buildRoom(code, spec, opts, image, geo);
  room.owner = owner || null;
  addOwned(room.owner, code);
  const { world, frame, W, H } = room;
  // Repartir piezas por la mesa, fuera del área del marco
  for (const p of room.pieces) {
    const m = p.rad + 10;
    let x, y, tries = 0;
    do {
      x = m + Math.random() * (world.w - 2 * m);
      y = m + Math.random() * (world.h - 2 * m);
      tries++;
    } while (tries < 60 && x > frame.x - m && x < frame.x + W + m && y > frame.y - m && y < frame.y + H + m);
    p.x = x; p.y = y;
    p.rot = opts.rotate ? Math.floor(Math.random() * 4) : 0;
  }
  rooms.set(code, room);
  if (image.type === 'data') writeAtomic(imageFile(code), image.data); // la imagen se guarda una sola vez
  saveRoom(room);
  return room;
}

function publicState(room, you) {
  return {
    code: room.code, spec: room.spec, opts: room.opts, image: room.image,
    W: room.W, H: room.H, s: room.s, frame: room.frame, world: room.world,
    pieces: room.pieces.map(p => [r1(p.x), r1(p.y), p.rot, p.g]),
    locks: Object.fromEntries(room.locks),
    players: [...room.players.values()],
    playedMs: room.playedMs, activeSince: room.activeSince, solvedMs: room.solvedMs,
    cap: roomCap(room), now: Date.now(), you,
  };
}

// ---------------- Guardado ----------------
function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function playedMs(room, now = Date.now()) {
  return room.playedMs + (room.activeSince ? now - room.activeSince : 0);
}

function saveRoom(room) {
  clearTimeout(room.saveTimer);
  room.saveTimer = null;
  if (room.deleted) return;
  const data = {
    v: 2,
    code: room.code, spec: room.spec, opts: room.opts,
    image: room.image.type === 'data' ? { type: 'data' } : room.image, // la foto subida va en su propio archivo
    // [x, y, giro, grupo] por pieza; la forma se regenera con la receta (spec)
    pieces: room.pieces.map(p => [r1(p.x), r1(p.y), p.rot, p.g]),
    playedMs: playedMs(room), solvedMs: room.solvedMs,
    createdAt: room.createdAt, lastActive: Date.now(),
    owner: room.owner || null,
  };
  try { writeAtomic(stateFile(room.code), JSON.stringify(data)); }
  catch (e) { console.error('No se pudo guardar la sala', room.code, e.message); }
}

function scheduleSave(room) {
  if (!room.saveTimer) room.saveTimer = setTimeout(() => saveRoom(room), SAVE_DELAY_MS);
}

function loadRoom(code) {
  if (!CODE_RE.test(code)) return null;
  let data;
  try { data = JSON.parse(fs.readFileSync(stateFile(code), 'utf8')); } catch { return null; }
  if (data.v !== 2) return null; // partidas de versiones anteriores del juego
  let image = data.image;
  if (image.type === 'data') {
    try { image = { type: 'data', data: fs.readFileSync(imageFile(code), 'utf8') }; }
    catch { return null; }
  }
  const geo = G.generate(data.spec, { noPaths: true });
  if (geo.pieces.length !== data.pieces.length) return null;
  const room = buildRoom(code, data.spec, cleanOpts(data.opts), image, geo);
  data.pieces.forEach(([x, y, rot, g], id) => Object.assign(room.pieces[id], { x, y, rot, g }));
  room.playedMs = data.playedMs || 0;
  room.solvedMs = data.solvedMs ?? null;
  room.createdAt = data.createdAt;
  room.owner = data.owner || null;
  room.emptySince = Date.now();
  rooms.set(code, room);
  return room;
}

const getRoom = code => rooms.get(code) || loadRoom(code);

// ---------------- Movimiento, giro y encaje ----------------
// Mueve todo el grupo de `piece` de modo que el centro de `piece` quede en (x, y)
function setGroupPos(room, piece, x, y) {
  x = clamp(+x || 0, 0, room.world.w);
  y = clamp(+y || 0, 0, room.world.h);
  for (const q of room.pieces) {
    if (q.g === piece.g) {
      const [ox, oy] = rotV(piece.rot, q.c[0] - piece.c[0], q.c[1] - piece.c[1]);
      q.x = x + ox; q.y = y + oy; q.rot = piece.rot;
    }
  }
}

// Gira el grupo 90° alrededor del centro de `piece`
function rotateGroup(room, piece) {
  piece.rot = (piece.rot + 1) % 4;
  setGroupPos(room, piece, piece.x, piece.y);
}

// Une el grupo g con piezas vecinas que estén cerca de su lugar correcto y con
// el mismo giro. Siempre se mueve el grupo más pequeño hacia el más grande.
// Devuelve el grupo resultante y las piezas que cambiaron (para enviar solo eso).
function snap(room, g) {
  const th = room.s * 0.3;
  const changed = new Set();
  let joined = false;
  let members = room.pieces.filter(p => p.g === g);
  if (!members.length) return { g, changed, joined }; // el grupo ya se unió a otro
  members.forEach(m => changed.add(m.id)); // el grupo soltado siempre cambió
  let merged = true;
  while (merged) {
    merged = false;
    outer:
    for (const p of members) {
      for (const nid of p.nb) {
        const n = room.pieces[nid];
        if (n.g === g || n.rot !== p.rot || room.locks.has(n.g)) continue;
        const [ox, oy] = rotV(p.rot, n.c[0] - p.c[0], n.c[1] - p.c[1]);
        const ex = p.x + ox, ey = p.y + oy;
        if (Math.abs(n.x - ex) < th && Math.abs(n.y - ey) < th) {
          let dx = n.x - ex, dy = n.y - ey;
          const other = room.pieces.filter(q => q.g === n.g);
          let mover = members, stay = other, newG = n.g;
          if (other.length < members.length) { mover = other; stay = members; newG = g; dx = -dx; dy = -dy; }
          for (const m of mover) { m.x += dx; m.y += dy; m.g = newG; changed.add(m.id); }
          g = newG;
          members = stay.concat(mover);
          merged = joined = true;
          break outer;
        }
      }
    }
  }
  // Encajar en el marco si el grupo está derecho y cerca de su posición final
  const p = members[0];
  if (!room.opts.noFrame && p.rot === 0) {
    const dx = room.frame.x + p.c[0] - p.x;
    const dy = room.frame.y + p.c[1] - p.y;
    if ((Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) && Math.abs(dx) < th && Math.abs(dy) < th) {
      for (const m of members) { m.x += dx; m.y += dy; changed.add(m.id); }
      joined = true;
    }
  }
  return { g, changed, joined };
}

// Después de soltar o girar: encajar, avisar a todos y revisar si se completó.
// `gs` son los grupos que se soltaron (pueden ser varios con la selección múltiple).
function settleGroups(room, gs, unlock, by) {
  const changed = new Set();
  let joined = false;
  for (const g of gs) {
    const res = snap(room, g);
    res.changed.forEach(i => changed.add(i));
    if (res.joined) joined = true;
  }
  const list = [...changed].map(i => {
    const q = room.pieces[i];
    return { id: q.id, x: r1(q.x), y: r1(q.y), r: q.rot, g: q.g };
  });
  io.to(room.code).emit('update', { pieces: list, unlock, joined, by });
  const g0 = room.pieces[0].g;
  if (room.solvedMs == null && room.pieces.every(q => q.g === g0)) {
    room.solvedMs = playedMs(room);
    dropOwned(room.owner, room.code);
    room.playedMs = room.solvedMs;
    room.activeSince = null;
    io.to(room.code).emit('solved', { solvedMs: room.solvedMs });
    saveRoom(room);
  } else {
    scheduleSave(room);
  }
}
const settle = (room, g, unlock, by) => settleGroups(room, [g], unlock, by);

// Reacomoda las piezas sueltas (que no están unidas a nada ni en su lugar) en filas
// alrededor del marco: primero las del borde, más cerca del marco, y luego las demás.
function arrangeLoose(room) {
  const { s, world, frame, W, H } = room;
  const size = new Map();
  for (const p of room.pieces) size.set(p.g, (size.get(p.g) || 0) + 1);
  const placed = p => !room.opts.noFrame && p.rot === 0 &&
    Math.abs(p.x - (frame.x + p.c[0])) < 0.5 && Math.abs(p.y - (frame.y + p.c[1])) < 0.5;
  const loose = [], fixed = [];
  for (const p of room.pieces) {
    if (size.get(p.g) === 1 && !room.locks.has(p.g) && !placed(p)) loose.push(p); else fixed.push(p);
  }
  if (!loose.length) return [];
  loose.sort((a, b) => (b.border - a.border) || (a.y - b.y) || (a.x - b.x));

  let cell = s * (room.spec.edges === 'straight' ? 1.25 : 1.6);
  let spots = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    const cols = Math.floor(world.w / cell), rows = Math.floor(world.h / cell);
    const blocked = new Set();
    // Celdas ocupadas por grupos ya armados, piezas en el marco o que alguien arrastra
    for (const q of fixed) {
      const r = q.rad * 0.8;
      for (let i = Math.floor((q.x - r) / cell); i <= Math.floor((q.x + r) / cell); i++)
        for (let j = Math.floor((q.y - r) / cell); j <= Math.floor((q.y + r) / cell); j++) blocked.add(i + ',' + j);
    }
    const m = cell * 0.6; // separación del marco
    spots = [];
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const x = (i + 0.5) * cell, y = (j + 0.5) * cell;
      if (blocked.has(i + ',' + j)) continue;
      if (x > frame.x - m && x < frame.x + W + m && y > frame.y - m && y < frame.y + H + m) continue;
      const dx = Math.max(frame.x - x, 0, x - (frame.x + W)), dy = Math.max(frame.y - y, 0, y - (frame.y + H));
      spots.push({ x, y, d: Math.hypot(dx, dy) });
    }
    if (spots.length >= loose.length) break;
    cell *= 0.88; // no caben: juntar un poco más
  }
  spots.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
  const moved = [];
  loose.forEach((p, k) => {
    const sp = spots[k];
    if (!sp) return; // no hay lugar: se queda donde está
    p.x = sp.x; p.y = sp.y;
    moved.push({ id: p.id, x: r1(p.x), y: r1(p.y), r: p.rot, g: p.g });
  });
  return moved;
}

// ---------------- Conexiones ----------------
io.on('connection', socket => {
  let room = null;

  function enter(r, name) {
    room = r;
    room.emptySince = null;
    // El cronómetro corre solo mientras hay alguien jugando
    if (!room.activeSince && room.solvedMs == null) room.activeSince = Date.now();
    const used = new Set([...room.players.values()].map(p => p.color));
    const color = COLORS.find(c => !used.has(c)) || COLORS[room.players.size % COLORS.length];
    room.players.set(socket.id, { id: socket.id, name: String(name || 'Jugador').slice(0, 16), color });
    socket.join(room.code);
    socket.emit('state', publicState(room, socket.id));
    io.to(room.code).emit('players', [...room.players.values()]);
  }

  socket.on('create', (data = {}) => {
    if (room) return;
    const owner = typeof data.owner === 'string' && OWNER_RE.test(data.owner) ? data.owner : null;
    if (owner && ownedCount(owner) >= MAX_GAMES) return socket.emit('errorMsg', { key: 'err.maxGames', n: MAX_GAMES });
    const { spec, error } = cleanSpec(data.spec);
    if (error) return socket.emit('errorMsg', error);
    const geo = G.generate(spec, { noPaths: true });
    if (geo.pieces.length < 2 || geo.pieces.length > MAX_REAL_PIECES) {
      return socket.emit('errorMsg', { key: 'err.combo' });
    }
    const img = data.image;
    let image;
    if (img && img.type === 'data' && typeof img.data === 'string' &&
        img.data.startsWith('data:image/') && img.data.length < 12e6) {
      image = { type: 'data', data: img.data };
    } else if (img && img.type === 'gallery' && GALLERY.has(img.id)) {
      image = { type: 'gallery', id: img.id };
    } else {
      image = { type: 'proc', seed: (img && img.seed) | 0 };
    }
    enter(createRoom(spec, cleanOpts(data.opts), image, geo, owner), data.name);
  });

  socket.on('join', ({ code, name } = {}) => {
    if (room) return;
    const r = getRoom(String(code || '').trim().toUpperCase());
    if (!r) return socket.emit('errorMsg', { key: 'err.noRoom' });
    if (r.players.size >= roomCap(r)) return socket.emit('errorMsg', { key: 'err.full', n: roomCap(r) });
    enter(r, name);
  });

  // Quitar una partida de "Continuar partida": deja de contar para el límite del dueño
  // (la sala sigue existiendo para los demás jugadores)
  socket.on('release', ({ code, owner } = {}) => {
    if (typeof owner !== 'string' || !OWNER_RE.test(owner)) return;
    const r = getRoom(String(code || '').trim().toUpperCase());
    if (!r || r.owner !== owner) return;
    dropOwned(owner, r.code);
    r.owner = null;
    saveRoom(r);
  });

  socket.on('grab', ({ id } = {}, ack) => {
    if (!room || typeof ack !== 'function') return;
    const p = room.pieces[id];
    if (!p) return ack({ ok: false, pieces: [] });
    const owner = room.locks.get(p.g);
    if (owner && owner !== socket.id) {
      const pieces = room.pieces.filter(q => q.g === p.g).map(q => ({ id: q.id, x: q.x, y: q.y, r: q.rot, g: q.g }));
      return ack({ ok: false, by: owner, pieces });
    }
    room.locks.set(p.g, socket.id);
    ack({ ok: true });
    io.to(room.code).emit('locked', { g: p.g, by: socket.id });
  });

  socket.on('move', ({ id, x, y } = {}) => {
    if (!room) return;
    const p = room.pieces[id];
    if (!p || room.locks.get(p.g) !== socket.id) return;
    setGroupPos(room, p, x, y);
    socket.to(room.code).volatile.emit('moved', { id, x: p.x, y: p.y });
  });

  socket.on('drop', ({ id, x, y } = {}) => {
    if (!room) return;
    const p = room.pieces[id];
    if (!p || room.locks.get(p.g) !== socket.id) return;
    const oldG = p.g;
    setGroupPos(room, p, x, y);
    room.locks.delete(oldG);
    settle(room, oldG, [oldG], socket.id);
  });

  // ---- Selección múltiple: tomar, mover y soltar varios grupos a la vez ----
  const ids = v => (Array.isArray(v) ? v.slice(0, MAX_REAL_PIECES) : []);
  socket.on('grabMany', ({ ids: list } = {}, ack) => {
    if (!room || typeof ack !== 'function') return;
    const granted = [], seen = new Set();
    for (const id of ids(list)) {
      const p = room.pieces[id];
      if (!p || seen.has(p.g)) continue;
      seen.add(p.g);
      const owner = room.locks.get(p.g);
      if (owner && owner !== socket.id) continue;
      room.locks.set(p.g, socket.id);
      granted.push(p.id);
      io.to(room.code).emit('locked', { g: p.g, by: socket.id });
    }
    ack({ granted });
  });

  socket.on('moveMany', ({ moves } = {}) => {
    if (!room || !Array.isArray(moves)) return;
    const out = [];
    for (const m of moves.slice(0, MAX_REAL_PIECES)) {
      const p = m && room.pieces[m.id];
      if (!p || room.locks.get(p.g) !== socket.id) continue;
      setGroupPos(room, p, m.x, m.y);
      out.push({ id: p.id, x: r1(p.x), y: r1(p.y) });
    }
    if (out.length) socket.to(room.code).volatile.emit('movedMany', out);
  });

  socket.on('dropMany', ({ moves } = {}) => {
    if (!room || !Array.isArray(moves)) return;
    const gs = [];
    for (const m of moves.slice(0, MAX_REAL_PIECES)) {
      const p = m && room.pieces[m.id];
      if (!p || room.locks.get(p.g) !== socket.id) continue;
      setGroupPos(room, p, m.x, m.y);
      gs.push(p.g);
    }
    for (const g of gs) room.locks.delete(g);
    if (gs.length) settleGroups(room, gs, gs, socket.id);
  });

  // ---- Reordenar las piezas sueltas ----
  socket.on('arrange', () => {
    if (!room || Date.now() - room.lastArrange < 1500) return;
    room.lastArrange = Date.now();
    const moved = arrangeLoose(room);
    const pl = room.players.get(socket.id);
    io.to(room.code).emit('arranged', { pieces: moved, by: socket.id, name: pl ? pl.name : 'Alguien' });
    if (moved.length) scheduleSave(room);
  });

  socket.on('rotate', ({ id } = {}) => {
    if (!room || !room.opts.rotate) return;
    const p = room.pieces[id];
    if (!p) return;
    const owner = room.locks.get(p.g);
    if (owner && owner !== socket.id) return;
    rotateGroup(room, p);
    if (owner === socket.id) {
      // Lo está arrastrando: él ya lo giró en su pantalla, avisar a los demás
      socket.to(room.code).emit('rotated', { id, x: p.x, y: p.y, r: p.rot });
    } else {
      settle(room, p.g, [], socket.id);
    }
  });

  socket.on('cursor', ({ x, y } = {}) => {
    if (!room) return;
    socket.to(room.code).volatile.emit('cursor', { id: socket.id, x: +x || 0, y: +y || 0 });
  });

  socket.on('disconnect', () => {
    if (!room) return;
    const freed = [];
    for (const [g, s] of room.locks) if (s === socket.id) { room.locks.delete(g); freed.push(g); }
    room.players.delete(socket.id);
    if (freed.length) io.to(room.code).emit('update', { pieces: [], unlock: freed });
    io.to(room.code).emit('players', [...room.players.values()]);
    io.to(room.code).emit('cursorGone', { id: socket.id });
    if (room.players.size === 0) {
      // Pausar el cronómetro y guardar al quedar vacía
      room.playedMs = playedMs(room);
      room.activeSince = null;
      room.emptySince = Date.now();
      saveRoom(room);
    } else {
      scheduleSave(room);
    }
  });
});

// Liberar memoria de salas vacías (siguen guardadas en disco)
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) {
    if (r.players.size === 0 && r.emptySince && now - r.emptySince > UNLOAD_MS) {
      saveRoom(r);
      rooms.delete(code);
    }
  }
}, 60 * 1000);

// Borrar del disco partidas que nadie juega hace mucho
function cleanupDisk() {
  const now = Date.now();
  for (const f of fs.readdirSync(ROOMS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const code = f.slice(0, -5);
    if (rooms.has(code)) continue;
    try {
      if (now - fs.statSync(stateFile(code)).mtimeMs > KEEP_MS) {
        for (const [o, set] of owned) if (set.has(code)) dropOwned(o, code);
        fs.rmSync(stateFile(code), { force: true });
        fs.rmSync(imageFile(code), { force: true });
      }
    } catch { /* ignorar */ }
  }
}
cleanupDisk();
setInterval(cleanupDisk, 24 * 60 * 60 * 1000);
for (const f of fs.readdirSync(ROOMS_DIR)) {
  if (!f.endsWith('.json')) continue;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(ROOMS_DIR, f), 'utf8'));
    if (d.owner && d.solvedMs == null) addOwned(d.owner, f.slice(0, -5));
  } catch { /* ignorar */ }
}

// ---------------- Administración de salas ----------------
// Página: /admin (pide la clave ADMIN_KEY). Solo datos de las salas, nada de los jugadores.
const progress = (pieces, groupOf) => {
  const n = pieces.length;
  if (n < 2) return 100;
  return Math.round((n - new Set(pieces.map(groupOf)).size) / (n - 1) * 100);
};

app.get('/api/admin/rooms', (req, res) => {
  if (!isAdmin(req)) return res.status(404).end();
  const list = [];
  let files = [];
  try { files = fs.readdirSync(ROOMS_DIR).filter(f => f.endsWith('.json')); } catch {}
  for (const f of files) {
    const code = f.slice(0, -5);
    if (!CODE_RE.test(code)) continue;
    const live = rooms.get(code);
    let d = null;
    if (!live) { try { d = JSON.parse(fs.readFileSync(stateFile(code), 'utf8')); } catch { continue; } }
    if (d && (d.v !== 2 || !d.spec || !Array.isArray(d.pieces))) continue; // formato antiguo: el juego tampoco la abre
    const src = live || d;
    list.push({
      code,
      pieces: src.pieces.length,
      shape: src.spec.shape, edges: src.spec.edges,
      progress: live ? progress(live.pieces, p => p.g) : progress(d.pieces, p => p[3]),
      solved: src.solvedMs != null,
      players: live ? live.players.size : 0,
      cap: live ? roomCap(live) : null,
      image: src.image.type,
      seed: src.image.type === 'proc' ? src.image.seed : undefined,
      photo: src.image.type === 'gallery' ? src.image.id : undefined,
      createdAt: src.createdAt || null,
      lastActive: live && live.players.size ? Date.now() : (d ? d.lastActive : null) || null,
    });
  }
  list.sort((a, b) => (b.players - a.players) || ((b.lastActive || 0) - (a.lastActive || 0)));
  res.set('Cache-Control', 'no-store').json({
    total: list.length,
    active: list.filter(r => r.players > 0).length,
    playersOnline: list.reduce((n, r) => n + r.players, 0),
    rooms: list,
  });
});

// Imagen subida por los jugadores de una sala
app.get('/api/admin/rooms/:code/image', (req, res) => {
  if (!isAdmin(req)) return res.status(404).end();
  const code = String(req.params.code).toUpperCase();
  if (!CODE_RE.test(code)) return res.status(404).end();
  let data;
  try { data = fs.readFileSync(imageFile(code), 'utf8'); } catch { return res.status(404).end(); }
  const m = /^data:(image\/[a-z+.-]+);base64,(.*)$/s.exec(data);
  if (!m) return res.status(404).end();
  res.set({ 'Content-Type': m[1], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.send(Buffer.from(m[2], 'base64'));
});

// Borrar una sala: saca a quien esté dentro y elimina sus archivos
app.delete('/api/admin/rooms/:code', (req, res) => {
  if (!isAdmin(req)) return res.status(404).end();
  const code = String(req.params.code).toUpperCase();
  if (!CODE_RE.test(code)) return res.status(404).end();
  const live = rooms.get(code);
  if (live) {
    live.deleted = true;
    clearTimeout(live.saveTimer);
    rooms.delete(code);
    io.to(code).emit('roomClosed');
    io.in(code).disconnectSockets(true);
  }
  for (const [o, set] of owned) if (set.has(code)) dropOwned(o, code);
  const existed = fs.existsSync(stateFile(code));
  fs.rmSync(stateFile(code), { force: true });
  fs.rmSync(imageFile(code), { force: true });
  console.log('Sala borrada desde el panel:', code);
  res.json({ ok: true, existed: existed || !!live });
});

// Guardar todo antes de apagar el servidor
function shutdown() {
  for (const r of rooms.values()) saveRoom(r);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, () => {
  console.log(`JADRI listo en http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  En tu red local: http://${a.address}:${PORT}`);
    }
  }
});
