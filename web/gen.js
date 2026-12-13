/* Rabisco CNC - geometria e geração de G-code (funciona no navegador e no Node) */
(function (root) {
  const D2R = Math.PI / 180;

  // placa -> mesa (coordenadas de trabalho)
  function xform(p, pl) {
    const c = Math.cos(pl.ang * D2R), s = Math.sin(pl.ang * D2R);
    return [pl.ox + p[0] * c - p[1] * s, pl.oy + p[0] * s + p[1] * c];
  }

  function circlePoly(cx, cy, r, n = 32) {
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * 2 * Math.PI;
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    return pts;
  }

  function norm(v) {
    const l = Math.hypot(v[0], v[1]) || 1;
    return [v[0] / l, v[1] / l];
  }

  // deslocamento lateral de uma polilinha (miter limitado)
  function offsetPolyline(pts, d) {
    if (pts.length < 2) return pts;
    const segN = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const t = norm([pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]]);
      segN.push([-t[1], t[0]]);
    }
    return pts.map((p, i) => {
      let n;
      if (i === 0) n = segN[0];
      else if (i === pts.length - 1) n = segN[segN.length - 1];
      else {
        const m = norm([segN[i - 1][0] + segN[i][0], segN[i - 1][1] + segN[i][1]]);
        const k = Math.max(m[0] * segN[i][0] + m[1] * segN[i][1], 0.4);
        n = [m[0] / k, m[1] / k];
      }
      return [p[0] + n[0] * d, p[1] + n[1] * d];
    });
  }

  function trackPaths(t, penW) {
    if (t.w <= penW * 1.05) return [t.pts];
    const extra = t.w - penW;
    const n = Math.ceil(extra / (penW * 0.8)) + 1;
    const out = [];
    for (let i = 0; i < n; i++) {
      const d = -extra / 2 + (extra * i) / (n - 1);
      out.push(offsetPolyline(t.pts, d));
    }
    return out;
  }

  function padPaths(p, penW) {
    const R = p.d / 2 - penW / 2;
    if (R <= 0.02) return [[[p.x, p.y], [p.x, p.y]]];
    const out = [];
    let r = R;
    while (r > 0.02) {
      out.push(circlePoly(p.x, p.y, r));
      r -= penW * 0.8;
    }
    if (r + penW * 0.8 > penW * 0.9) out.push([[p.x, p.y], [p.x, p.y]]);
    return out;
  }

  /* ---- formas: rect (x,y = canto inf-esq, w, h, rot), circle (x,y centro, d), poly (x,y centro, d circunscrito, n, rot) ---- */
  function rotAround(pts, cx, cy, deg) {
    if (!deg) return pts;
    const c = Math.cos(deg * D2R), s = Math.sin(deg * D2R);
    return pts.map(([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c]);
  }

  // contorno fechado da forma, recuado 'inset' mm para dentro; null se não sobrar nada
  function shapePath(it, inset) {
    if (it.type === 'rect' || it.type === 'art') { // 'art' = só a caixa envolvente (para seleção)
      const w = it.w - 2 * inset, h = it.h - 2 * inset;
      if (w <= 0 || h <= 0) return null;
      const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
      const pts = [[cx - w / 2, cy - h / 2], [cx + w / 2, cy - h / 2], [cx + w / 2, cy + h / 2], [cx - w / 2, cy + h / 2], [cx - w / 2, cy - h / 2]];
      return rotAround(pts, cx, cy, it.rot || 0);
    }
    if (it.type === 'circle') {
      const r = it.d / 2 - inset;
      return r > 0 ? circlePoly(it.x, it.y, r, 48) : null;
    }
    if (it.type === 'poly') {
      const n = Math.max(3, Math.round(it.n || 3)), R = it.d / 2;
      const a = R * Math.cos(Math.PI / n) - inset; // apótema recuado
      if (a <= 0) return null;
      const R2 = a / Math.cos(Math.PI / n), pts = [];
      for (let k = 0; k <= n; k++) {
        const ang = (it.rot || 0) * D2R + Math.PI / 2 + (k * 2 * Math.PI) / n;
        pts.push([it.x + R2 * Math.cos(ang), it.y + R2 * Math.sin(ang)]);
      }
      return pts;
    }
    return null;
  }

  function shapeCenter(it) {
    return it.type === 'rect' || it.type === 'art' ? [it.x + it.w / 2, it.y + it.h / 2] : [it.x, it.y];
  }

  // a tinta final ocupa exatamente o tamanho nominal (a caneta anda por dentro)
  function shapePaths(it, penW) {
    penW = Math.max(penW, 0.05);
    const first = shapePath(it, penW / 2);
    if (!first) { const c = shapeCenter(it); return [[c, c]]; }
    const out = [first];
    if (it.fill) {
      let ins = penW / 2 + penW * 0.8, p;
      while ((p = shapePath(it, ins))) { out.push(p); ins += penW * 0.8; }
    }
    return out;
  }


  /* ---- desenho importado (SVG): item {type:'art', x,y (canto inf-esq), w,h, rot, asp, st:[[ [u,v],... ]]} com u,v em 0..1 ---- */
  function artPaths(it) {
    const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
    return (it.st || []).map((p) => rotAround(p.map(([u, v]) => [it.x + u * it.w, it.y + v * it.h]), cx, cy, it.rot || 0));
  }

  function rdp(pts, eps) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let md = -1, mi = -1;
      const A = pts[a], B = pts[b], dx = B[0] - A[0], dy = B[1] - A[1], l2 = dx * dx + dy * dy;
      for (let i = a + 1; i < b; i++) {
        const P = pts[i];
        let d;
        if (l2 === 0) d = Math.hypot(P[0] - A[0], P[1] - A[1]);
        else { const t = Math.max(0, Math.min(1, ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / l2)); d = Math.hypot(P[0] - A[0] - t * dx, P[1] - A[1] - t * dy); }
        if (d > md) { md = d; mi = i; }
      }
      if (md > eps) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  const mmul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  const mapply = (m, p) => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];

  function parseTransform(str) {
    let m = [1, 0, 0, 1, 0, 0];
    if (!str) return m;
    const rx = /(\w+)\s*\(([^)]*)\)/g; let k;
    while ((k = rx.exec(str))) {
      const a = k[2].split(/[\s,]+/).filter(Boolean).map(Number), t = k[1];
      let n = null;
      if (t === 'matrix' && a.length >= 6) n = a.slice(0, 6);
      else if (t === 'translate') n = [1, 0, 0, 1, a[0] || 0, a[1] || 0];
      else if (t === 'scale') n = [a[0], 0, 0, a.length > 1 ? a[1] : a[0], 0, 0];
      else if (t === 'rotate') {
        const r = (a[0] || 0) * D2R, c = Math.cos(r), s = Math.sin(r);
        n = [c, s, -s, c, 0, 0];
        if (a.length >= 3) n = mmul(mmul([1, 0, 0, 1, a[1], a[2]], n), [1, 0, 0, 1, -a[1], -a[2]]);
      } else if (t === 'skewX') n = [1, 0, Math.tan((a[0] || 0) * D2R), 1, 0, 0];
      else if (t === 'skewY') n = [1, Math.tan((a[0] || 0) * D2R), 0, 1, 0, 0];
      if (n && n.every(Number.isFinite)) m = mmul(m, n);
    }
    return m;
  }

  function arcPts(x1, y1, rx, ry, phi, fa, fs, x2, y2) {
    rx = Math.abs(rx); ry = Math.abs(ry);
    if (!rx || !ry || (x1 === x2 && y1 === y2)) return [[x2, y2]];
    const c = Math.cos(phi * D2R), s = Math.sin(phi * D2R);
    const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
    const x1p = c * dx + s * dy, y1p = -s * dx + c * dy;
    const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if (lam > 1) { const q = Math.sqrt(lam); rx *= q; ry *= q; }
    const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p, den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
    let co = Math.sqrt(Math.max(0, num / den)); if (fa === fs) co = -co;
    const cxp = (co * rx * y1p) / ry, cyp = (-co * ry * x1p) / rx;
    const cx = c * cxp - s * cyp + (x1 + x2) / 2, cy = s * cxp + c * cyp + (y1 + y2) / 2;
    const ang = (ux, uy, vx, vy) => { const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
    const th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!fs && dth > 0) dth -= 2 * Math.PI; else if (fs && dth < 0) dth += 2 * Math.PI;
    const n = Math.max(4, Math.ceil(Math.abs(dth) / (Math.PI / 24))), out = [];
    for (let i = 1; i <= n; i++) {
      const t = th1 + (dth * i) / n, X = rx * Math.cos(t), Y = ry * Math.sin(t);
      out.push([c * X - s * Y + cx, s * X + c * Y + cy]);
    }
    out[out.length - 1] = [x2, y2];
    return out;
  }

  // atributo "d" de um <path> -> lista de polilinhas (curvas viram segmentos)
  function parsePathD(d) {
    const out = []; let cur = null, x = 0, y = 0, sx = 0, sy = 0, cmd = '', lc = null, lq = null, i = 0;
    const NUM = /[\s,]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
    const num = () => { NUM.lastIndex = i; const m = NUM.exec(d); if (!m) return null; i = NUM.lastIndex; return parseFloat(m[1]); };
    const flag = () => { while (i < d.length && /[\s,]/.test(d[i])) i++; const ch = d[i]; if (ch !== '0' && ch !== '1') return null; i++; return +ch; };
    const start = (px, py) => { cur = [[px, py]]; out.push(cur); };
    const N = 16;
    while (true) {
      while (i < d.length && /[\s,]/.test(d[i])) i++;
      if (i >= d.length) break;
      const ch = d[i];
      if (/[MmLlHhVvCcSsQqTtAaZz]/.test(ch)) { cmd = ch; i++; }
      else if (!cmd || cmd === 'Z' || cmd === 'z') break;
      const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase();
      if (C === 'Z') { if (cur) { cur.push([sx, sy]); x = sx; y = sy; cur = null; } lc = lq = null; continue; }
      if (C === 'M') {
        let a = num(), b = num(); if (a == null || b == null) break;
        if (rel) { a += x; b += y; }
        x = sx = a; y = sy = b; start(x, y); cmd = rel ? 'l' : 'L'; lc = lq = null; continue;
      }
      if (!cur) start(x, y);
      if (C === 'L') { let a = num(), b = num(); if (a == null || b == null) break; if (rel) { a += x; b += y; } x = a; y = b; cur.push([x, y]); lc = lq = null; }
      else if (C === 'H') { let a = num(); if (a == null) break; x = rel ? x + a : a; cur.push([x, y]); lc = lq = null; }
      else if (C === 'V') { let a = num(); if (a == null) break; y = rel ? y + a : a; cur.push([x, y]); lc = lq = null; }
      else if (C === 'C' || C === 'S') {
        let x1, y1;
        if (C === 'C') { x1 = num(); y1 = num(); if (x1 == null || y1 == null) break; if (rel) { x1 += x; y1 += y; } }
        else if (lc) { x1 = 2 * x - lc[0]; y1 = 2 * y - lc[1]; } else { x1 = x; y1 = y; }
        let x2 = num(), y2 = num(), x3 = num(), y3 = num(); if ([x2, y2, x3, y3].some((v) => v == null)) break;
        if (rel) { x2 += x; y2 += y; x3 += x; y3 += y; }
        for (let k = 1; k <= N; k++) {
          const t = k / N, u = 1 - t;
          cur.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
        }
        lc = [x2, y2]; lq = null; x = x3; y = y3;
      } else if (C === 'Q' || C === 'T') {
        let x1, y1;
        if (C === 'Q') { x1 = num(); y1 = num(); if (x1 == null || y1 == null) break; if (rel) { x1 += x; y1 += y; } }
        else if (lq) { x1 = 2 * x - lq[0]; y1 = 2 * y - lq[1]; } else { x1 = x; y1 = y; }
        let x2 = num(), y2 = num(); if (x2 == null || y2 == null) break;
        if (rel) { x2 += x; y2 += y; }
        for (let k = 1; k <= N; k++) { const t = k / N, u = 1 - t; cur.push([u * u * x + 2 * u * t * x1 + t * t * x2, u * u * y + 2 * u * t * y1 + t * t * y2]); }
        lq = [x1, y1]; lc = null; x = x2; y = y2;
      } else if (C === 'A') {
        const rx = num(), ry = num(), ph = num(), fa = flag(), fs = flag(); let x2 = num(), y2 = num();
        if ([rx, ry, ph, fa, fs, x2, y2].some((v) => v == null)) break;
        if (rel) { x2 += x; y2 += y; }
        cur.push(...arcPts(x, y, rx, ry, ph, fa, fs, x2, y2)); x = x2; y = y2; lc = lq = null;
      } else break;
    }
    return out;
  }

  // texto SVG -> {st: caminhos normalizados 0..1 (y para cima), asp: altura/largura, w0, h0}; null se vazio
  function parseSVG(text, DP) {
    const doc = new DP().parseFromString(text, 'image/svg+xml');
    if (doc.getElementsByTagName('parsererror').length || !doc.documentElement) throw new Error('SVG inválido');
    const lines = [];
    const SKIP = new Set(['defs', 'clippath', 'mask', 'symbol', 'marker', 'pattern', 'metadata', 'title', 'desc', 'style', 'script', 'text', 'image', 'use', 'foreignobject']);
    const A = (el, k) => el.getAttribute(k);
    const nv = (el, k, dflt = 0) => { const v = parseFloat(A(el, k)); return Number.isFinite(v) ? v : dflt; };
    const add = (pts, M, close) => { if (close && pts.length) pts = pts.concat([pts[0]]); if (pts.length > 1) lines.push(pts.map((p) => mapply(M, p))); };
    (function walk(el, M) {
      const tag = el.localName.toLowerCase();
      if (SKIP.has(tag)) return;
      if (A(el, 'display') === 'none' || /display\s*:\s*none/.test(A(el, 'style') || '')) return;
      const M2 = mmul(M, parseTransform(A(el, 'transform')));
      if (tag === 'path') parsePathD(A(el, 'd') || '').forEach((p) => add(p, M2, false));
      else if (tag === 'line') add([[nv(el, 'x1'), nv(el, 'y1')], [nv(el, 'x2'), nv(el, 'y2')]], M2, false);
      else if (tag === 'polyline' || tag === 'polygon') {
        const n = (A(el, 'points') || '').split(/[\s,]+/).filter(Boolean).map(Number), pts = [];
        for (let i = 0; i + 1 < n.length; i += 2) pts.push([n[i], n[i + 1]]);
        add(pts, M2, tag === 'polygon');
      } else if (tag === 'rect') {
        const x = nv(el, 'x'), y = nv(el, 'y'), w = nv(el, 'width'), h = nv(el, 'height');
        if (w > 0 && h > 0) add([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], M2, true);
      } else if (tag === 'circle' || tag === 'ellipse') {
        const rx = tag === 'circle' ? nv(el, 'r') : nv(el, 'rx'), ry = tag === 'circle' ? rx : nv(el, 'ry'), cx = nv(el, 'cx'), cy = nv(el, 'cy');
        if (rx > 0 && ry > 0) { const pts = []; for (let k = 0; k < 64; k++) { const a = (k / 64) * 2 * Math.PI; pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]); } add(pts, M2, true); }
      }
      for (const ch of Array.from(el.children)) walk(ch, M2);
    })(doc.documentElement, [1, 0, 0, 1, 0, 0]);
    if (!lines.length) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const l of lines) for (const [x, y] of l) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (![x0, x1, y0, y1].every(Number.isFinite)) return null;
    const big = Math.max(x1 - x0, y1 - y0);
    if (!(big > 0)) return null;
    const W = Math.max(x1 - x0, big * 1e-6), H = Math.max(y1 - y0, big * 1e-6);
    let st = lines.map((l) => rdp(l.map(([x, y]) => [(x - x0) / W, (y1 - y) / H], ), 0.0004));
    st = st.filter((p) => p.length > 1 && p.some((q) => q[0] !== p[0][0] || q[1] !== p[0][1]));
    if (!st.length) return null;
    return { st: st.map((p) => p.map(([u, v]) => [Math.round(u * 1e5) / 1e5, Math.round(v * 1e5) / 1e5])), asp: H / W, w0: W, h0: H };
  }

  /* ---- texto: fontes de traço único (y para cima, altura das maiúsculas = 6, largura típica = 4) ---- */
  const gl = (w, ...pl) => ({ w, s: pl.map((q) => q.split(' ').map((c) => c.split(',').map(Number))) });
  const SIMPLE = {
    ' ': gl(3),
    A: gl(4, '0,0 2,6 4,0', '0.9,2.2 3.1,2.2'),
    B: gl(4, '0,0 0,6 2.6,6 3.6,5.3 3.6,4.2 2.6,3.2 0,3.2', '2.6,3.2 3.8,2.5 3.8,0.9 2.8,0 0,0'),
    C: gl(4, '4,5 3.2,6 0.8,6 0,5 0,1 0.8,0 3.2,0 4,1'),
    D: gl(4, '0,0 0,6 2.4,6 3.6,5 4,4 4,2 3.6,1 2.4,0 0,0'),
    E: gl(4, '4,6 0,6 0,0 4,0', '0,3 3,3'),
    F: gl(4, '4,6 0,6 0,0', '0,3 3,3'),
    G: gl(4, '4,5 3.2,6 0.8,6 0,5 0,1 0.8,0 3.2,0 4,1 4,3 2.2,3'),
    H: gl(4, '0,0 0,6', '4,0 4,6', '0,3 4,3'),
    I: gl(2, '0.2,6 1.8,6', '1,6 1,0', '0.2,0 1.8,0'),
    J: gl(4, '4,6 4,1 3.2,0 0.8,0 0,1'),
    K: gl(4, '0,0 0,6', '4,6 0,2.6', '1.2,3.6 4,0'),
    L: gl(4, '0,6 0,0 4,0'),
    M: gl(4, '0,0 0,6 2,3 4,6 4,0'),
    N: gl(4, '0,0 0,6 4,0 4,6'),
    O: gl(4, '0.8,0 0,1 0,5 0.8,6 3.2,6 4,5 4,1 3.2,0 0.8,0'),
    P: gl(4, '0,0 0,6 2.8,6 3.8,5.2 3.8,3.8 2.8,3 0,3'),
    Q: gl(4, '0.8,0 0,1 0,5 0.8,6 3.2,6 4,5 4,1 3.2,0 0.8,0', '2.4,1.6 4,-0.4'),
    R: gl(4, '0,0 0,6 2.8,6 3.8,5.2 3.8,3.8 2.8,3 0,3', '1.8,3 4,0'),
    S: gl(4, '4,5 3.2,6 0.8,6 0,5 0,4 0.8,3.2 3.2,2.8 4,2 4,1 3.2,0 0.8,0 0,1'),
    T: gl(4, '0,6 4,6', '2,6 2,0'),
    U: gl(4, '0,6 0,1 0.8,0 3.2,0 4,1 4,6'),
    V: gl(4, '0,6 2,0 4,6'),
    W: gl(4, '0,6 1,0 2,4 3,0 4,6'),
    X: gl(4, '0,0 4,6', '0,6 4,0'),
    Y: gl(4, '0,6 2,3 4,6', '2,3 2,0'),
    Z: gl(4, '0,6 4,6 0,0 4,0'),
    0: gl(4, '0.8,0 0,1 0,5 0.8,6 3.2,6 4,5 4,1 3.2,0 0.8,0', '1,1.2 3,4.8'),
    1: gl(2, '0,4.6 1.5,6 1.5,0'),
    2: gl(4, '0,5 0.8,6 3.2,6 4,5 4,4 3.6,3.2 0,0 4,0'),
    3: gl(4, '0,5 0.8,6 3.2,6 4,5 4,4 3.2,3.2 1.6,3.2', '3.2,3.2 4,2.4 4,1 3.2,0 0.8,0 0,1'),
    4: gl(4, '3,0 3,6 0,2 4,2'),
    5: gl(4, '4,6 0.4,6 0,3.4 2.6,3.8 3.6,3.4 4,2.4 4,1 3.2,0 0.8,0 0,1'),
    6: gl(4, '3.6,6 1,6 0,4.8 0,1 0.8,0 3.2,0 4,1 4,2.6 3.2,3.6 0.8,3.6 0,2.6'),
    7: gl(4, '0,6 4,6 1.6,0'),
    8: gl(4, '0.8,3 0,4 0,5 0.8,6 3.2,6 4,5 4,4 3.2,3 0.8,3 0,2 0,1 0.8,0 3.2,0 4,1 4,2 3.2,3'),
    9: gl(4, '0.4,0 3,0 4,1.2 4,5 3.2,6 0.8,6 0,5 0,3.4 0.8,2.4 3.2,2.4 4,3.4'),
    '.': gl(0.4, '0,0 0.05,0'),
    ',': gl(1, '0.5,0.3 0.5,0 0,-1.2'),
    '-': gl(3, '0,3 3,3'),
    '_': gl(4, '0,-0.8 4,-0.8'),
    '+': gl(4, '2,1.2 2,4.8', '0.4,3 3.6,3'),
    '=': gl(4, '0.2,2 3.8,2', '0.2,4 3.8,4'),
    '/': gl(4, '0,-0.5 4,6.5'),
    '\\': gl(4, '0,6.5 4,-0.5'),
    ':': gl(0.4, '0,1 0.05,1', '0,4 0.05,4'),
    ';': gl(1, '0.5,4 0.55,4', '0.5,1 0.5,0.6 0,-0.6'),
    '!': gl(0.4, '0,6 0,2', '0,0 0.05,0'),
    '?': gl(4, '0,5 0.8,6 3.2,6 4,5 4,4 2,2.8 2,1.8', '2,0 2.05,0'),
    '(': gl(2, '2,6.5 0.8,5 0.2,3 0.8,1 2,-0.5'),
    ')': gl(2, '0,6.5 1.2,5 1.8,3 1.2,1 0,-0.5'),
    '[': gl(2, '2,6.5 0,6.5 0,-0.5 2,-0.5'),
    ']': gl(2, '0,6.5 2,6.5 2,-0.5 0,-0.5'),
    "'": gl(0.4, '0,6 0,4.4'),
    '"': gl(2, '0,6 0,4.6', '1.6,6 1.6,4.6'),
    '*': gl(4, '2,4.8 2,1.2', '0.4,4 3.6,2', '0.4,2 3.6,4'),
    '#': gl(4, '1.2,0 1.6,6', '2.6,0 3,6', '0,2 4,2', '0,4 4,4'),
    '%': gl(4, '0.6,6 0,5.4 0.6,4.8 1.2,5.4 0.6,6', '3.4,1.2 2.8,0.6 3.4,0 4,0.6 3.4,1.2', '0,0 4,6'),
    '<': gl(3, '3,5 0,3 3,1'),
    '>': gl(3, '0,5 3,3 0,1'),
    '@': gl(4, '3,2.2 3,3.8 2,4.2 1.2,3.6 1.2,2.4 2,1.8 3,2.4', '4,1 3.2,0 0.8,0 0,1 0,5 0.8,6 3.2,6 4,5 4,2.4'),
    '&': gl(4, '4,0 1.2,3.4 0.8,4.4 1,5.4 1.8,6 2.6,5.4 2.8,4.4 0,1.6 0.4,0.4 1.4,0 2.4,0.4 4,3'),
    '$': gl(4, '4,4.6 3.2,5.4 0.8,5.4 0,4.4 0.8,3.4 3.2,2.6 4,1.6 3.2,0.6 0.8,0.6 0,1.6', '2,6.4 2,-0.4'),
  };
  // acentos (desenhados sobre a letra, centrados numa largura de 4)
  const MARKS = {
    '́': ['1.4,6.6 2.8,7.9'], '̀': ['1.2,7.9 2.6,6.6'], '̂': ['1,6.6 2,7.9 3,6.6'],
    '̃': ['0.7,6.8 1.4,7.7 2.6,6.9 3.3,7.8'], '̈': ['1,7.3 1.06,7.3', '3,7.3 3.06,7.3'], '̧': ['2,0 2.3,-0.9 1.5,-1.6'],
  };
  // 14 segmentos (display "digital")
  const SEG = {
    A: '0.3,6 3.7,6', B: '4,5.7 4,3.3', C: '4,2.7 4,0.3', D: '0.3,0 3.7,0', E: '0,2.7 0,0.3', F: '0,5.7 0,3.3',
    G: '0.3,3 1.8,3', g: '2.2,3 3.7,3', H: '0.4,5.6 1.8,3.4', I: '2,5.7 2,3.3', J: '3.6,5.6 2.2,3.4',
    K: '0.4,0.4 1.8,2.6', L: '2,2.7 2,0.3', M: '3.6,0.4 2.2,2.6',
  };
  const DIGI = {
    0: 'ABCDEF', 1: 'BC', 2: 'ABDEGg', 3: 'ABCDg', 4: 'BCFGg', 5: 'ACDFGg', 6: 'ACDEFGg', 7: 'ABC', 8: 'ABCDEFGg', 9: 'ABCDFGg',
    A: 'ABCEFGg', B: 'ABCDILg', C: 'ADEF', D: 'ABCDIL', E: 'ADEFGg', F: 'AEFGg', G: 'ACDEFg', H: 'BCEFGg', I: 'ADIL', J: 'BCDE',
    K: 'EFGJM', L: 'DEF', M: 'BCEFHJ', N: 'BCEFHM', O: 'ABCDEF', P: 'ABEFGg', Q: 'ABCDEFM', R: 'ABEFGgM', S: 'ACDFGg', T: 'AIL',
    U: 'BCDEF', V: 'EFJK', W: 'BCEFKM', X: 'HJKM', Y: 'HJL', Z: 'ADJK',
  };
  function glyphOf(ch, font) {
    if (font === 'digital' && DIGI[ch]) return { w: 4, s: DIGI[ch].split('').map((k) => SEG[k].split(' ').map((c) => c.split(',').map(Number))) };
    return SIMPLE[ch] || null;
  }
  // texto -> {st (0..1, y para cima), asp (altura/largura), wu, hu (tamanho em unidades da fonte; maiúscula = 6)}
  function textArt(str, font, o) {
    o = o || {};
    const tn = Math.tan((o.slant || 0) * D2R), gap = o.gap != null ? o.gap : 1.6;
    const cs = Array.from(String(str || '').normalize('NFD'));
    const paths = []; let pen = 0, any = false;
    for (let i = 0; i < cs.length; i++) {
      if (/[̀-ͯ]/.test(cs[i])) continue;
      const base = cs[i], marks = [];
      while (i + 1 < cs.length && /[̀-ͯ]/.test(cs[i + 1])) marks.push(cs[++i]);
      for (const ch of base.toUpperCase()) {
        const g = glyphOf(ch, font) || SIMPLE['?'];
        const ox = pen, strokes = g.s.slice();
        for (const m of marks) if (MARKS[m]) strokes.push(...MARKS[m].map((q) => q.split(' ').map((c) => c.split(',').map(Number)).map(([x, y]) => [x + (g.w - 4) / 2, y])));
        for (const st of strokes) paths.push(st.map(([x, y]) => [ox + x + y * tn, y]));
        if (g.s.length) any = true;
        pen += g.w + gap;
      }
    }
    if (!any) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of paths) for (const [x, y] of p) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const W = Math.max(x1 - x0, 1e-3), H = Math.max(y1 - y0, 1e-3);
    const st = paths.map((p) => p.map(([x, y]) => [Math.round(((x - x0) / W) * 1e5) / 1e5, Math.round(((y - y0) / H) * 1e5) / 1e5]));
    return { st, asp: H / W, wu: W, hu: H };
  }

  function polyLen(p) {
    let l = 0;
    for (let i = 1; i < p.length; i++) l += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
    return l;
  }

  // ordena caminhos pelo vizinho mais próximo (podendo inverter caminhos abertos)
  function order(paths, start) {
    const left = paths.slice(), out = [];
    let cur = start;
    while (left.length) {
      let bi = 0, bd = Infinity, brev = false;
      left.forEach((p, i) => {
        const a = p[0], b = p[p.length - 1];
        const da = Math.hypot(a[0] - cur[0], a[1] - cur[1]);
        const db = Math.hypot(b[0] - cur[0], b[1] - cur[1]);
        if (da < bd) { bd = da; bi = i; brev = false; }
        if (db < bd) { bd = db; bi = i; brev = true; }
      });
      let p = left.splice(bi, 1)[0];
      if (brev) p = p.slice().reverse();
      out.push(p);
      cur = p[p.length - 1];
    }
    return out;
  }

  const f3 = (v) => (Math.round(v * 1000) / 1000).toString();

  function holesOf(design) {
    const h = [];
    for (const it of design.items) {
      if (it.type === 'hole') h.push({ x: it.x, y: it.y, d: it.d });
      else if (it.type === 'pad' && it.hole > 0) h.push({ x: it.x, y: it.y, d: it.hole });
    }
    return h;
  }

  /* prm: {mode:'pen'|'drill', zUp, zDown, penW, feedXY, feedZ, drillZ} */
  function generate(design, pl, prm) {
    const L = [], worldPaths = [];
    let len = 0, travel = 0;
    L.push('G21', 'G90', 'G94', 'G0 Z' + f3(prm.zUp));
    let cur = [pl.ox, pl.oy];

    if (prm.mode === 'drill') {
      const pts = order(holesOf(design).map((h) => [[h.x, h.y]]), [0, 0]);
      for (const [p] of pts) {
        const w = xform(p, pl);
        L.push('G0 X' + f3(w[0]) + ' Y' + f3(w[1]));
        L.push('G1 Z' + f3(prm.drillZ) + ' F' + f3(prm.feedZ));
        L.push('G0 Z' + f3(prm.zUp));
        travel += Math.hypot(w[0] - cur[0], w[1] - cur[1]);
        cur = w;
        worldPaths.push([w, w]);
      }
      len = pts.length * Math.abs(prm.zUp - prm.drillZ) * 2;
    } else {
      let paths = [];
      for (const it of design.items) {
        if (it.type === 'track' && it.pts.length > 1) paths.push(...trackPaths(it, prm.penW));
        else if (it.type === 'pad') paths.push(...padPaths(it, prm.penW));
        else if (it.type === 'rect' || it.type === 'circle' || it.type === 'poly') paths.push(...shapePaths(it, prm.penW));
        else if (it.type === 'art') paths.push(...artPaths(it).map((q) => rdp(q, Math.max(0.04, prm.penW * 0.1)))); // menos linhas, mesmo traço
      }
      paths = order(paths, [0, 0]);
      for (const p of paths) {
        const w = p.map((q) => xform(q, pl));
        L.push('G0 X' + f3(w[0][0]) + ' Y' + f3(w[0][1]));
        L.push('G1 Z' + f3(prm.zDown) + ' F' + f3(prm.feedZ));
        for (let i = 1; i < w.length; i++) L.push('G1 X' + f3(w[i][0]) + ' Y' + f3(w[i][1]) + (i === 1 ? ' F' + f3(prm.feedXY) : ''));
        if (w.length === 2 && w[0][0] === w[1][0] && w[0][1] === w[1][1]) L.push('G4 P0.2');
        L.push('G0 Z' + f3(prm.zUp));
        travel += Math.hypot(w[0][0] - cur[0], w[0][1] - cur[1]);
        cur = w[w.length - 1];
        len += polyLen(w);
        worldPaths.push(w);
      }
    }
    L.push('G0 X' + f3(pl.ox) + ' Y' + f3(pl.oy));
    L.push('M2');
    const feed = prm.feedXY || 300;
    const secs = (len / feed) * 60 + (travel / 1500) * 60 + worldPaths.length * 0.6;
    return { lines: L, paths: worldPaths, stats: { len, travel, n: worldPaths.length, secs } };
  }

  // percorre o contorno da placa em altura segura (para conferir o alinhamento)
  function outline(design, pl, prm) {
    const b = design.board;
    const c = [[0, 0], [b.w, 0], [b.w, b.h], [0, b.h], [0, 0]].map((p) => xform(p, pl));
    const L = ['G21', 'G90', 'G94', 'G0 Z' + f3(prm.zUp)];
    L.push('G0 X' + f3(c[0][0]) + ' Y' + f3(c[0][1]));
    for (let i = 1; i < c.length; i++) L.push('G1 X' + f3(c[i][0]) + ' Y' + f3(c[i][1]) + ' F1500');
    L.push('M2');
    return { lines: L, paths: [c], stats: { len: 0, travel: 0, n: 1, secs: 0 } };
  }

  const api = { xform, circlePoly, offsetPolyline, trackPaths, padPaths, shapePath, shapePaths, artPaths, textArt, parseSVG, parsePathD, rdp, holesOf, generate, outline };
  if (typeof module !== 'undefined') module.exports = api;
  else root.Gen = api;
})(typeof window !== 'undefined' ? window : globalThis);
