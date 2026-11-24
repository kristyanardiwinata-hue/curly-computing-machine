// Lightweight 3D toolpath viewer on a 2D canvas (orthographic projection).
// Touch: one finger orbits, two fingers pan + pinch-zoom. Mouse: left orbit,
// right / shift pan, wheel zoom.

export class ToolpathViewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.program = null;
    this.doneLine = 0;
    this.tool = { x: 0, y: 0, z: 0 };
    this.yaw = -Math.PI / 4;
    this.tilt = 0.95;             // 0 = top view, PI/2 = front view
    this.scale = 2;               // px per mm
    this.pan = { x: 0, y: 0 };
    this.center = { x: 0, y: 0, z: 0 };
    this.pointers = new Map();
    this.cache = document.createElement('canvas');
    this.cacheKey = '';
    this._resize();
    this._bind();
    this.fit();
  }

  // ---- public API -----------------------------------------------------------
  setProgram(program) {
    this.program = program;
    this.doneLine = 0;
    this.fit();
  }

  setProgress(doneLine) {
    if (doneLine === this.doneLine) return;
    this.doneLine = doneLine;
    const now = performance.now();
    if (!this.lastProgressDraw || now - this.lastProgressDraw > 200 || doneLine === 0) {
      this.lastProgressDraw = now;
      this.invalidate();
    } else if (!this.progressTimer) {
      this.progressTimer = setTimeout(() => { this.progressTimer = null; this.lastProgressDraw = performance.now(); this.invalidate(); }, 220);
    }
  }

  setTool(pos) {
    if (pos.x === this.tool.x && pos.y === this.tool.y && pos.z === this.tool.z) return;
    this.tool = { ...pos };
    this.request();
  }

  view(name) {
    if (name === 'top') { this.yaw = 0; this.tilt = 0; }
    if (name === 'front') { this.yaw = 0; this.tilt = Math.PI / 2; }
    if (name === 'right') { this.yaw = -Math.PI / 2; this.tilt = Math.PI / 2; }
    if (name === 'iso') { this.yaw = -Math.PI / 4; this.tilt = 0.95; }
    this.fit();
  }

  fit() {
    const b = this._bounds();
    this.center = { x: (b.min.x + b.max.x) / 2, y: (b.min.y + b.max.y) / 2, z: (b.min.z + b.max.z) / 2 };
    this.pan = { x: 0, y: 0 };
    // Measure the projected size of the bounding box corners.
    this.scale = 1;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) {
      const [sx, sy] = this._project(x, y, z, true);
      minX = Math.min(minX, sx); maxX = Math.max(maxX, sx);
      minY = Math.min(minY, sy); maxY = Math.max(maxY, sy);
    }
    const w = Math.max(maxX - minX, 1), h = Math.max(maxY - minY, 1);
    this.scale = Math.min(this.cssW / w, this.cssH / h) * 0.8;
    this.invalidate();
  }

  invalidate() { this.cacheKey = ''; this.request(); }

  request() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = null; this._draw(); });
  }

  // ---- geometry ------------------------------------------------------------------
  _bounds() {
    if (this.program && this.program.stats.segments) {
      const { min, max } = this.program.bounds;
      return { min: { x: Math.min(min.x, 0), y: Math.min(min.y, 0), z: min.z }, max: { x: Math.max(max.x, 0), y: Math.max(max.y, 0), z: max.z } };
    }
    return { min: { x: 0, y: 0, z: 0 }, max: { x: 100, y: 100, z: 0 } };
  }

  /** Returns [screenX, screenY] in CSS pixels. raw=true returns unscaled view coords. */
  _project(x, y, z, raw = false) {
    x -= this.center.x; y -= this.center.y; z -= this.center.z;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const x1 = x * cy - y * sy;
    const y1 = x * sy + y * cy;
    const v = y1 * Math.cos(this.tilt) + z * Math.sin(this.tilt);
    if (raw) return [x1, -v];
    return [this.cssW / 2 + this.pan.x + x1 * this.scale, this.cssH / 2 + this.pan.y - v * this.scale];
  }

  _resize() {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.cssW = Math.max(1, r.width); this.cssH = Math.max(1, r.height);
    this.canvas.width = Math.round(this.cssW * this.dpr);
    this.canvas.height = Math.round(this.cssH * this.dpr);
    this.cache.width = this.canvas.width;
    this.cache.height = this.canvas.height;
    this.invalidate();
  }

  // ---- interaction ---------------------------------------------------------------
  _bind() {
    const c = this.canvas;
    new ResizeObserver(() => this._resize()).observe(c);
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey });
      this.gesture = null;
    });
    c.addEventListener('pointermove', (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      if (this.pointers.size === 1) {
        const dx = e.clientX - p.x, dy = e.clientY - p.y;
        if (p.pan) { this.pan.x += dx; this.pan.y += dy; }
        else {
          this.yaw += dx * 0.01;
          this.tilt = Math.min(Math.PI / 2, Math.max(0, this.tilt - dy * 0.01));
        }
        p.x = e.clientX; p.y = e.clientY;
        this.invalidate();
      } else if (this.pointers.size === 2) {
        p.x = e.clientX; p.y = e.clientY;
        const [a, b] = [...this.pointers.values()];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (this.gesture) {
          this.pan.x += mid.x - this.gesture.mid.x;
          this.pan.y += mid.y - this.gesture.mid.y;
          this._zoomAt(dist / this.gesture.dist, mid);
        }
        this.gesture = { mid, dist };
        this.invalidate();
      }
    });
    const up = (e) => { this.pointers.delete(e.pointerId); this.gesture = null; };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this._zoomAt(Math.exp(-e.deltaY * 0.0015), { x: e.clientX, y: e.clientY });
      this.invalidate();
    }, { passive: false });
    c.addEventListener('dblclick', () => this.fit());
  }

  _zoomAt(factor, client) {
    const r = this.canvas.getBoundingClientRect();
    const px = client.x - r.left - this.cssW / 2 - this.pan.x;
    const py = client.y - r.top - this.cssH / 2 - this.pan.y;
    const ns = Math.min(500, Math.max(0.01, this.scale * factor));
    const k = ns / this.scale;
    this.pan.x -= px * (k - 1);
    this.pan.y -= py * (k - 1);
    this.scale = ns;
  }

  // ---- rendering ------------------------------------------------------------------
  _colors() {
    const cs = getComputedStyle(this.canvas);
    const v = (n, d) => cs.getPropertyValue(n).trim() || d;
    return {
      bg: v('--viewer-bg', '#0f141a'), grid: v('--viewer-grid', '#1e2833'), grid10: v('--viewer-grid-major', '#2a3846'),
      rapid: v('--viewer-rapid', '#8a96a3'), feed: v('--viewer-feed', '#3fa9ff'), done: v('--viewer-done', '#4cd07d'),
      tool: v('--viewer-tool', '#ffb020'),
    };
  }

  _draw() {
    const key = [this.yaw, this.tilt, this.scale, this.pan.x, this.pan.y, this.doneLine, this.cssW, this.cssH, !!this.program].join('|');
    const ctx = this.ctx;
    if (key !== this.cacheKey) {
      this.cacheKey = key;
      this.colors = this._colors();
      const cctx = this.cache.getContext('2d');
      cctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this._drawScene(cctx);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.cache, 0, 0);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this._drawTool(ctx);
  }

  _drawScene(ctx) {
    const C = this.colors;
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, this.cssW, this.cssH);
    this._drawGrid(ctx);
    this._drawAxes(ctx);
    const prog = this.program;
    if (!prog || !prog.stats.segments) return;
    const P = prog.positions, K = prog.kinds, L = prog.segLine;
    const n = K.length;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), ct = Math.cos(this.tilt), st = Math.sin(this.tilt);
    const ox = this.cssW / 2 + this.pan.x, oy = this.cssH / 2 + this.pan.y, s = this.scale;
    const cx0 = this.center.x, cy0 = this.center.y, cz0 = this.center.z;
    const stroke = (filter, color, width, dash) => {
      ctx.beginPath();
      let lastX = NaN, lastY = NaN;
      for (let i = 0; i < n; i++) {
        if (!filter(i)) continue;
        const j = i * 6;
        let x = P[j] - cx0, y = P[j + 1] - cy0, z = P[j + 2] - cz0;
        let ax = ox + (x * cy - y * sy) * s, ay = oy - ((x * sy + y * cy) * ct + z * st) * s;
        x = P[j + 3] - cx0; y = P[j + 4] - cy0; z = P[j + 5] - cz0;
        const bx = ox + (x * cy - y * sy) * s, by = oy - ((x * sy + y * cy) * ct + z * st) * s;
        if (Math.abs(ax - lastX) > 0.01 || Math.abs(ay - lastY) > 0.01) ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        lastX = bx; lastY = by;
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash || []);
      ctx.stroke();
      ctx.setLineDash([]);
    };
    const done = this.doneLine;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    stroke((i) => K[i] === 0, C.rapid, 0.8, [3, 3]);
    stroke((i) => K[i] === 1 && L[i] >= done, C.feed, 1.2);
    if (done > 0) stroke((i) => K[i] === 1 && L[i] < done, C.done, 1.6);
  }

  _drawGrid(ctx) {
    const b = this._bounds();
    const size = Math.max(b.max.x - b.min.x, b.max.y - b.min.y, 10);
    const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500];
    const step = steps.find((st) => size / st <= 30) || 1000;
    const pad = step * 2;
    const x0 = Math.floor((b.min.x - pad) / step) * step, x1 = Math.ceil((b.max.x + pad) / step) * step;
    const y0 = Math.floor((b.min.y - pad) / step) * step, y1 = Math.ceil((b.max.y + pad) / step) * step;
    const line = (ax, ay, bx, by, color) => {
      const [p, q] = this._project(ax, ay, 0);
      const [r, s] = this._project(bx, by, 0);
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.moveTo(p, q); ctx.lineTo(r, s); ctx.stroke();
    };
    ctx.lineWidth = 1;
    for (let x = x0; x <= x1 + 1e-9; x += step) line(x, y0, x, y1, Math.round(x / step) % 10 === 0 ? this.colors.grid10 : this.colors.grid);
    for (let y = y0; y <= y1 + 1e-9; y += step) line(x0, y, x1, y, Math.round(y / step) % 10 === 0 ? this.colors.grid10 : this.colors.grid);
    this.gridStep = step;
  }

  _drawAxes(ctx) {
    const len = 30 / this.scale + (this.gridStep || 10);
    const o = this._project(0, 0, 0);
    const axes = [['X', [len, 0, 0], '#ff5a5f'], ['Y', [0, len, 0], '#4cd07d'], ['Z', [0, 0, len], '#3fa9ff']];
    ctx.font = '600 11px system-ui, sans-serif';
    for (const [name, v, color] of axes) {
      const p = this._project(...v);
      ctx.strokeStyle = color; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(o[0], o[1]); ctx.lineTo(p[0], p[1]); ctx.stroke();
      ctx.fillStyle = color;
      ctx.fillText(name, p[0] + 4, p[1] - 4);
    }
  }

  _drawTool(ctx) {
    const { x, y, z } = this.tool;
    const tip = this._project(x, y, z);
    const h = 26;
    const top = this._project(x, y, z + h / this.scale);
    const dx = top[0] - tip[0], dy = top[1] - tip[1];
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len * 6, ny = dx / len * 6;
    ctx.fillStyle = this.colors?.tool || '#ffb020';
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.moveTo(tip[0], tip[1]);
    if (len < 4) { ctx.arc(tip[0], tip[1], 7, 0, Math.PI * 2); }
    else { ctx.lineTo(top[0] + nx, top[1] + ny); ctx.lineTo(top[0] - nx, top[1] - ny); ctx.closePath(); }
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(tip[0], tip[1], 2.5, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
  }
}
