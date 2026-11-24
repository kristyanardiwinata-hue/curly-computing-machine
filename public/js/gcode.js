// G-code utilities: line cleaning, word parsing and a small modal interpreter
// that turns G-code blocks into straight-line toolpath segments (arcs are
// linearised). Shared by the 3D viewer and the built-in GRBL simulator.

/** Remove comments, block-delete markers and surrounding whitespace. */
export function cleanLine(raw) {
  let line = raw.replace(/\([^)]*\)/g, '');   // ( paren comments )
  const semi = line.indexOf(';');
  if (semi >= 0) line = line.slice(0, semi);   // ; line comments
  line = line.trim();
  if (line === '%') return '';
  return line;
}

/** Split a cleaned block into [letter, number] pairs. */
export function parseWords(line) {
  const words = [];
  const re = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/gi;
  let m;
  while ((m = re.exec(line))) words.push([m[1].toUpperCase(), parseFloat(m[2])]);
  return words;
}

const PLANES = {
  17: ['x', 'y', 'z', 'i', 'j'],
  18: ['z', 'x', 'y', 'k', 'i'],
  19: ['y', 'z', 'x', 'j', 'k'],
};

export class GcodeInterpreter {
  constructor() { this.reset(); }

  reset() {
    this.pos = { x: 0, y: 0, z: 0 };
    this.motion = 0;          // 0,1,2,3, 38.2 ...
    this.absolute = true;     // G90 / G91
    this.inches = false;      // G20 / G21
    this.plane = 17;
    this.feed = 0;
    this.spindle = 0;
    this.arcTolerance = 0.01; // mm chord error for arc linearisation
  }

  /**
   * Interpret one cleaned block.
   * Returns { segments, nonModal, axes, gcodes, mcodes, s, p }
   * segments: [{ rapid:boolean, probe:boolean, feed, from:{x,y,z}, points:[[x,y,z],...] }]
   * axes holds the raw axis words in mm (for G10/G92 handling by callers).
   */
  run(line) {
    const words = parseWords(line.toUpperCase());
    const out = { segments: [], nonModal: null, axes: {}, gcodes: [], mcodes: [], s: null, p: null, machine: false };
    const vals = {};
    for (const [L, v] of words) {
      if (L === 'G') out.gcodes.push(v);
      else if (L === 'M') out.mcodes.push(v);
      else vals[L] = v;
    }
    let motion = this.motion;
    for (const g of out.gcodes) {
      if (g === 0 || g === 1 || g === 2 || g === 3) motion = g;
      else if (g >= 38.2 && g <= 38.5) motion = g;
      else if (g === 80) motion = null;
      else if (g === 17 || g === 18 || g === 19) this.plane = g;
      else if (g === 20) this.inches = true;
      else if (g === 21) this.inches = false;
      else if (g === 90) this.absolute = true;
      else if (g === 91) this.absolute = false;
      else if (g === 53) out.machine = true;
      else if (g === 4 || g === 10 || g === 28 || g === 30 || g === 28.1 || g === 30.1 || g === 92 || g === 92.1) out.nonModal = g;
    }
    const scale = this.inches ? 25.4 : 1;
    if (vals.F !== undefined) this.feed = vals.F * scale;
    if (vals.S !== undefined) { out.s = vals.S; this.spindle = vals.S; }
    if (vals.P !== undefined) out.p = vals.P;
    for (const a of ['X', 'Y', 'Z']) if (vals[a] !== undefined) out.axes[a.toLowerCase()] = vals[a] * scale;
    if (vals.L !== undefined) out.l = vals.L;

    // Non-modal commands that use axis words for something other than motion.
    if (out.nonModal !== null && out.nonModal !== 4) {
      if (motion !== null && motion !== undefined) this.motion = motion;
      return out;
    }
    if (motion !== undefined) this.motion = motion;
    const hasAxis = Object.keys(out.axes).length > 0;
    // G53 targets are machine coordinates; callers that know the work offset handle them.
    if (!hasAxis || motion === null || out.machine) return out;

    const from = { ...this.pos };
    const target = { ...this.pos };
    for (const a of ['x', 'y', 'z']) {
      if (out.axes[a] === undefined) continue;
      target[a] = this.absolute ? out.axes[a] : this.pos[a] + out.axes[a];
    }

    if (motion === 2 || motion === 3) {
      const pts = this._arc(from, target, motion === 2, vals, scale);
      out.segments.push({ rapid: false, probe: false, feed: this.feed, from, points: pts });
    } else {
      out.segments.push({
        rapid: motion === 0,
        probe: motion >= 38,
        feed: motion === 0 ? Infinity : this.feed,
        from,
        points: [[target.x, target.y, target.z]],
      });
    }
    this.pos = target;
    return out;
  }

  _arc(from, to, clockwise, vals, scale) {
    const [A, B, C, IA, IB] = PLANES[this.plane];
    const sa = from[A], sb = from[B];
    const ea = to[A], eb = to[B];
    let ca, cb, r;
    if (vals.R !== undefined) {
      r = vals.R * scale;
      const x = ea - sa, y = eb - sb;
      let h2 = 4 * r * r - x * x - y * y;
      if (h2 < 0) h2 = 0; // radius too small: degrade gracefully to a half circle
      let h = -Math.sqrt(h2) / Math.hypot(x, y);
      if (!clockwise) h = -h;
      if (r < 0) { h = -h; r = -r; }
      ca = sa + 0.5 * (x - y * h);
      cb = sb + 0.5 * (y + x * h);
    } else {
      const ia = (vals[IA.toUpperCase()] || 0) * scale;
      const ib = (vals[IB.toUpperCase()] || 0) * scale;
      ca = sa + ia; cb = sb + ib;
      r = Math.hypot(ia, ib);
    }
    const a0 = Math.atan2(sb - cb, sa - ca);
    const a1 = Math.atan2(eb - cb, ea - ca);
    let sweep = a1 - a0;
    if (clockwise) { if (sweep >= -1e-9) sweep -= 2 * Math.PI; }
    else if (sweep <= 1e-9) sweep += 2 * Math.PI;

    const tol = Math.min(this.arcTolerance, r);
    const step = r > 0 ? 2 * Math.acos(Math.max(-1, 1 - tol / r)) : Math.PI;
    const n = Math.min(720, Math.max(1, Math.ceil(Math.abs(sweep) / step)));
    const pts = [];
    const dc = to[C] - from[C];
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const ang = a0 + sweep * t;
      const p = { ...from };
      p[A] = i === n ? ea : ca + r * Math.cos(ang);
      p[B] = i === n ? eb : cb + r * Math.sin(ang);
      p[C] = from[C] + dc * t;
      pts.push([p.x, p.y, p.z]);
    }
    return pts;
  }
}

/**
 * Parse a whole program into a compact toolpath for the viewer.
 * Returns { lines (cleaned, non-empty), lineMap (index -> original line number),
 *           positions Float32Array, kinds Uint8Array (0 rapid, 1 feed),
 *           segLine Uint32Array (cleaned line index of each segment),
 *           bounds, stats }
 */
export function parseProgram(text, { rapidRate = 3000 } = {}) {
  const raw = text.split(/\r?\n/);
  const lines = [];
  const interp = new GcodeInterpreter();
  interp.arcTolerance = 0.02;
  const pos = [];
  const kinds = [];
  const segLine = [];
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  let feedDist = 0, rapidDist = 0, seconds = 0;
  const grow = (x, y, z) => {
    if (x < min.x) min.x = x; if (y < min.y) min.y = y; if (z < min.z) min.z = z;
    if (x > max.x) max.x = x; if (y > max.y) max.y = y; if (z > max.z) max.z = z;
  };
  for (const r of raw) {
    const line = cleanLine(r);
    if (!line) continue;
    const idx = lines.length;
    lines.push(line);
    let res;
    try { res = interp.run(line); } catch { continue; }
    if (res.nonModal === 4 && res.p) seconds += res.p;
    for (const seg of res.segments) {
      let { x, y, z } = seg.from;
      for (const [nx, ny, nz] of seg.points) {
        pos.push(x, y, z, nx, ny, nz);
        kinds.push(seg.rapid ? 0 : 1);
        segLine.push(idx);
        grow(x, y, z); grow(nx, ny, nz);
        const d = Math.hypot(nx - x, ny - y, nz - z);
        if (seg.rapid) { rapidDist += d; seconds += d / rapidRate * 60; }
        else { feedDist += d; seconds += d / (seg.feed || 1000) * 60; }
        x = nx; y = ny; z = nz;
      }
    }
  }
  const empty = !isFinite(min.x);
  return {
    lines,
    positions: new Float32Array(pos),
    kinds: new Uint8Array(kinds),
    segLine: new Uint32Array(segLine),
    bounds: empty ? { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } } : { min, max },
    stats: { feedDist, rapidDist, seconds, segments: kinds.length },
  };
}
