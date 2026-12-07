// JADRI - geometría de las piezas (compartida entre servidor y navegador)
//
// A partir de una "receta" { shape, edges, n, aspect, seed } genera siempre las
// mismas piezas: el servidor la usa para saber centros y vecinos (para encajar),
// el navegador además construye el contorno de cada pieza para dibujarla.
//
// Cada pieza empieza como un polígono cuyas aristas saben con qué pieza vecina
// limitan. Luego cada arista compartida se convierte en una curva (pestaña, onda
// o recta) que las dos piezas recorren igual, una al derecho y otra al revés.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.JadriGeometry = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const SHAPES = ['grid', 'triangles', 'hex', 'diamond', 'voronoi'];
  const EDGES = ['tabs', 'waves', 'straight'];
  const MIN_PIECE = 60;  // tamaño mínimo promedio de una pieza (unidades de mesa)
  const MAX_SIDE = 100;  // máximo de filas o columnas en cuadrículas

  function mulberry32(a) {
    return () => {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  // Cuadrícula filas × columnas con total cercano a n y celdas casi cuadradas
  function bestGrid(n, aspect) {
    let best = null;
    for (let cols = 1; cols <= MAX_SIDE; cols++) {
      for (const rows of [Math.floor(n / cols), Math.ceil(n / cols)]) {
        if (rows < 1 || rows > MAX_SIDE || rows * cols < 2) continue;
        const countErr = Math.abs(rows * cols - n) / n;
        const shapeErr = Math.abs(Math.log(aspect * rows / cols));
        const score = countErr * 4 + shapeErr;
        if (!best || score < best.score) best = { rows, cols, score };
      }
    }
    return best;
  }

  // Tamaño del rompecabezas armado: crece si las piezas quedarían muy pequeñas
  function puzzleSize(n, aspect) {
    let W = 1000, H = W / aspect;
    if (H > 700) { H = 700; W = H * aspect; }
    const k = Math.max(1, MIN_PIECE / Math.sqrt(W * H / n));
    W *= k; H *= k;
    return { W, H, s: Math.sqrt(W * H / n) };
  }

  // ---------------- Teselados (polígonos con vecinos por arista) ----------------
  // Cada polígono: { pts: [[x,y],...], nb: [vecino de la arista pts[k]→pts[k+1], ...] }
  // nb = -1 significa borde exterior del rompecabezas.

  function gridPolys(rows, cols, W, H) {
    const pw = W / cols, ph = H / rows, polys = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const id = r * cols + c, x0 = c * pw, y0 = r * ph, x1 = x0 + pw, y1 = y0 + ph;
        polys.push({
          pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
          nb: [r > 0 ? id - cols : -1, c < cols - 1 ? id + 1 : -1, r < rows - 1 ? id + cols : -1, c > 0 ? id - 1 : -1],
        });
      }
    }
    return polys;
  }

  function trianglePolys(rows, cols, W, H, rng) {
    const pw = W / cols, ph = H / rows;
    const diag = Array.from({ length: rows * cols }, () => (rng() < 0.5 ? 0 : 1)); // 0 = "\", 1 = "/"
    const tid = (r, c, k) => (r * cols + c) * 2 + k;
    // Qué triángulo de la celda (r,c) toca el lado indicado
    const touching = (r, c, side) => {
      if (r < 0 || c < 0 || r >= rows || c >= cols) return -1;
      const d = diag[r * cols + c];
      if (d === 0) return tid(r, c, side === 'top' || side === 'right' ? 0 : 1);
      return tid(r, c, side === 'top' || side === 'left' ? 0 : 1);
    };
    const polys = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const TL = [c * pw, r * ph], TR = [(c + 1) * pw, r * ph], BR = [(c + 1) * pw, (r + 1) * ph], BL = [c * pw, (r + 1) * ph];
        const up = touching(r - 1, c, 'bottom'), down = touching(r + 1, c, 'top');
        const left = touching(r, c - 1, 'right'), right = touching(r, c + 1, 'left');
        if (diag[r * cols + c] === 0) {
          polys.push({ pts: [TL, TR, BR], nb: [up, right, tid(r, c, 1)] });
          polys.push({ pts: [TL, BR, BL], nb: [tid(r, c, 0), down, left] });
        } else {
          polys.push({ pts: [TL, TR, BL], nb: [up, tid(r, c, 1), left] });
          polys.push({ pts: [TR, BR, BL], nb: [right, down, tid(r, c, 0)] });
        }
      }
    }
    return polys;
  }

  // Recorta un polígono con el semiplano más cercano a un sitio que a otro (Voronoi)
  function clip(pts, nb, nx, ny, mx, my, j) {
    const out = [], onb = [], n = pts.length;
    const side = p => (p[0] - mx) * nx + (p[1] - my) * ny;
    for (let k = 0; k < n; k++) {
      const P = pts[k], Q = pts[(k + 1) % n], L = nb[k];
      const sp = side(P), sq = side(Q);
      if (sp <= 0) {
        out.push(P); onb.push(L);
        if (sq > 0) { const t = sp / (sp - sq); out.push([P[0] + (Q[0] - P[0]) * t, P[1] + (Q[1] - P[1]) * t]); onb.push(j); }
      } else if (sq <= 0) {
        const t = sp / (sp - sq); out.push([P[0] + (Q[0] - P[0]) * t, P[1] + (Q[1] - P[1]) * t]); onb.push(L);
      }
    }
    // Quitar vértices repetidos (aristas de largo cero)
    const fp = [], fnb = [];
    for (let k = 0; k < out.length; k++) {
      const P = out[k], Q = out[(k + 1) % out.length];
      if (Math.hypot(Q[0] - P[0], Q[1] - P[1]) < 1e-7) continue;
      fp.push(P); fnb.push(onb[k]);
    }
    return { pts: fp, nb: fnb };
  }

  function voronoiPolys(sites, W, H, spacing) {
    const buckets = new Map();
    const key = (gx, gy) => gx + ',' + gy;
    sites.forEach(([x, y], i) => {
      const k = key(Math.floor(x / spacing), Math.floor(y / spacing));
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(i);
    });
    return sites.map(([sx, sy], i) => {
      const gx = Math.floor(sx / spacing), gy = Math.floor(sy / spacing);
      const cand = [];
      for (let ix = gx - 3; ix <= gx + 3; ix++) {
        for (let iy = gy - 3; iy <= gy + 3; iy++) {
          for (const j of buckets.get(key(ix, iy)) || []) {
            if (j !== i) cand.push([j, Math.hypot(sites[j][0] - sx, sites[j][1] - sy)]);
          }
        }
      }
      cand.sort((a, b) => a[1] - b[1]);
      let poly = { pts: [[0, 0], [W, 0], [W, H], [0, H]], nb: [-1, -1, -1, -1] };
      for (const [j, d] of cand) {
        let maxR = 0;
        for (const p of poly.pts) maxR = Math.max(maxR, Math.hypot(p[0] - sx, p[1] - sy));
        if (d / 2 > maxR) break; // los demás sitios están aún más lejos: ya no recortan
        const [tx, ty] = sites[j];
        poly = clip(poly.pts, poly.nb, tx - sx, ty - sy, (sx + tx) / 2, (sy + ty) / 2, j);
      }
      return poly;
    });
  }

  function hexSites(W, H, n) {
    const A = W * H / n;
    let dx = Math.sqrt(A * 2 / Math.sqrt(3)), dy = dx * Math.sqrt(3) / 2;
    const cols = Math.max(1, Math.round(W / dx)), rows = Math.max(1, Math.round(H / dy));
    dx = W / cols; dy = H / rows;
    const sites = [];
    for (let r = 0; r < rows; r++) {
      const y = (r + 0.5) * dy;
      if (r % 2 === 0) for (let c = 0; c < cols; c++) sites.push([(c + 0.5) * dx, y]);
      else for (let c = 0; c <= cols; c++) sites.push([c * dx, y]);
    }
    return { sites, spacing: Math.max(dx, dy) };
  }

  function diamondSites(W, H, n) {
    const A = W * H / n;
    let dx = Math.sqrt(2 * A), dy = dx / 2;
    const cols = Math.max(1, Math.round(W / dx)), rows = Math.max(1, Math.round(H / dy));
    dx = W / cols; dy = H / rows;
    const sites = [];
    for (let r = 0; r <= rows; r++) {
      const y = r * dy;
      if (r % 2 === 0) for (let c = 0; c <= cols; c++) sites.push([c * dx, y]);
      else for (let c = 0; c < cols; c++) sites.push([(c + 0.5) * dx, y]);
    }
    return { sites, spacing: dx };
  }

  function crystalSites(W, H, n, aspect, rng) {
    const g = bestGrid(n, aspect);
    const pw = W / g.cols, ph = H / g.rows, sites = [];
    for (let r = 0; r < g.rows; r++) {
      for (let c = 0; c < g.cols; c++) {
        sites.push([(c + 0.5 + (rng() - 0.5) * 0.75) * pw, (r + 0.5 + (rng() - 0.5) * 0.75) * ph]);
      }
    }
    return { sites, spacing: Math.max(pw, ph), grid: g };
  }

  // ---------------- Bordes (curvas de las aristas compartidas) ----------------
  // Pestaña simétrica: (posición a lo largo de la arista, altura hacia afuera)
  const TAB = [
    [0.35, 0], [0.39, 0.02], [0.40, 0.08], [0.37, 0.14],
    [0.33, 0.22], [0.42, 0.27], [0.50, 0.27],
    [0.58, 0.27], [0.67, 0.22], [0.63, 0.14],
    [0.60, 0.08], [0.61, 0.02], [0.65, 0],
  ];

  // Una curva = lista de tramos bezier [c1, c2, fin]; las rectas también se guardan así
  const line = (a, b) => [[a[0] + (b[0] - a[0]) / 3, a[1] + (b[1] - a[1]) / 3], [a[0] + (b[0] - a[0]) * 2 / 3, a[1] + (b[1] - a[1]) * 2 / 3], b];

  function makeCurve(a, b, style, s, rng) {
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    const ux = dx / len, uy = dy / len, nx = uy, ny = -ux;
    if (style === 'tabs' && len >= 0.45 * s) {
      const K = Math.min(len, s), t = rng() < 0.5 ? 1 : -1;
      const pt = ([u, h]) => [a[0] + ux * u * len + nx * h * K * t, a[1] + uy * u * len + ny * h * K * t];
      const segs = [line(a, pt(TAB[0]))];
      for (let i = 1; i < TAB.length; i += 3) segs.push([pt(TAB[i]), pt(TAB[i + 1]), pt(TAB[i + 2])]);
      segs.push(line(pt(TAB[TAB.length - 1]), b));
      return segs;
    }
    if (style === 'waves' && len >= 0.25 * s) {
      const k1 = (0.1 + rng() * 0.08) * (rng() < 0.5 ? 1 : -1);
      const k2 = (0.1 + rng() * 0.08) * (rng() < 0.5 ? 1 : -1);
      return [[
        [a[0] + dx / 3 + nx * k1 * len, a[1] + dy / 3 + ny * k1 * len],
        [a[0] + dx * 2 / 3 + nx * k2 * len, a[1] + dy * 2 / 3 + ny * k2 * len],
        b,
      ]];
    }
    return [line(a, b)];
  }

  function reverseSegs(start, segs) {
    const out = [];
    for (let k = segs.length - 1; k >= 0; k--) out.push([segs[k][1], segs[k][0], k > 0 ? segs[k - 1][2] : start]);
    return out;
  }

  function centroid(pts) {
    let A = 0, cx = 0, cy = 0;
    for (let i = 0; i < pts.length; i++) {
      const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % pts.length];
      const cr = x0 * y1 - x1 * y0;
      A += cr; cx += (x0 + x1) * cr; cy += (y0 + y1) * cr;
    }
    if (Math.abs(A) < 1e-9) return pts[0].slice();
    return [cx / (3 * A), cy / (3 * A)];
  }

  // Construye el contorno de cada pieza en coordenadas locales (origen = centro)
  function buildPaths(pieces, polys, edges, s, rng) {
    const curves = new Map();
    for (const p of pieces) {
      const { pts, nb } = polys[p.id];
      const [cx, cy] = p.c;
      const cmds = [['M', pts[0][0] - cx, pts[0][1] - cy]];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k < pts.length; k++) {
        const a = pts[k], b = pts[(k + 1) % pts.length], L = nb[k];
        let segs;
        if (L < 0 || edges === 'straight') {
          segs = [line(a, b)];
        } else {
          const key = Math.min(p.id, L) + '_' + Math.max(p.id, L);
          let cv = curves.get(key);
          if (!cv) { cv = { owner: p.id, start: a, segs: makeCurve(a, b, edges, s, rng) }; curves.set(key, cv); }
          segs = cv.owner === p.id ? cv.segs : reverseSegs(cv.start, cv.segs);
        }
        for (const [c1, c2, e] of segs) {
          const cmd = ['C', c1[0] - cx, c1[1] - cy, c2[0] - cx, c2[1] - cy, e[0] - cx, e[1] - cy];
          cmds.push(cmd);
          for (let i = 1; i < 7; i += 2) {
            x0 = Math.min(x0, cmd[i]); x1 = Math.max(x1, cmd[i]);
            y0 = Math.min(y0, cmd[i + 1]); y1 = Math.max(y1, cmd[i + 1]);
          }
        }
      }
      p.path = cmds;
      p.bbox = [x0 - 2, y0 - 2, x1 + 2, y1 + 2];
    }
  }

  // ---------------- Generador principal ----------------
  function generate(spec, { noPaths = false } = {}) {
    const { shape, edges, n, aspect, seed } = spec;
    const { W, H, s } = puzzleSize(n, aspect);
    const topo = mulberry32(seed >>> 0);                       // azar de la forma
    const edgeRng = mulberry32(((seed ^ 0x5bd1e995) >>> 0));   // azar de los bordes
    let polys, grid = null;

    if (shape === 'grid') {
      grid = bestGrid(n, aspect);
      polys = gridPolys(grid.rows, grid.cols, W, H);
    } else if (shape === 'triangles') {
      grid = bestGrid(Math.max(2, Math.round(n / 2)), aspect);
      polys = trianglePolys(grid.rows, grid.cols, W, H, topo);
    } else {
      let st;
      if (shape === 'hex' || shape === 'diamond') {
        const make = shape === 'hex' ? hexSites : diamondSites;
        st = make(W, H, n);
        // Las piezas cortadas del borde suman de más: ajustar la densidad una vez
        if (Math.abs(st.sites.length - n) / n > 0.03) {
          const alt = make(W, H, Math.max(2, n * n / st.sites.length));
          if (Math.abs(alt.sites.length - n) < Math.abs(st.sites.length - n)) st = alt;
        }
      } else { st = crystalSites(W, H, n, aspect, topo); grid = st.grid; }
      polys = voronoiPolys(st.sites, W, H, st.spacing);
    }

    const extra = edges === 'straight' ? 0 : 0.32 * s; // lo que sobresalen pestañas u ondas
    const pieces = polys.map((pl, id) => {
      const c = centroid(pl.pts);
      const nb = [];
      let border = false; // la pieza toca el borde del rompecabezas
      pl.nb.forEach((L, k) => {
        const a = pl.pts[k], b = pl.pts[(k + 1) % pl.pts.length];
        const long = Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-3;
        if (L >= 0 && long && !nb.includes(L)) nb.push(L);
        if (L < 0 && long) border = true;
      });
      let rad = 0;
      for (const p of pl.pts) rad = Math.max(rad, Math.hypot(p[0] - c[0], p[1] - c[1]));
      return { id, c, nb, rad: rad + extra, border };
    });

    if (!noPaths) buildPaths(pieces, polys, edges, s, edgeRng);
    return { W, H, s, pieces, grid: grid && { rows: grid.rows, cols: grid.cols } };
  }

  return { SHAPES, EDGES, generate, bestGrid };
});
