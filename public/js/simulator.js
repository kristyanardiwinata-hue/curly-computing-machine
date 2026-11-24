// A small GRBL 1.1 emulator so the app can be explored without a machine.
// It speaks the same serial protocol as the real firmware: line-based commands
// answered with ok / error:N, realtime bytes (?, !, ~, Ctrl-X, overrides,
// jog cancel), status reports, $ commands, homing, probing and work offsets.

import { GcodeInterpreter, cleanLine, parseWords } from './gcode.js';

const PLANNER_SIZE = 15;
const MAX_RATE = 5000;           // mm/min rapid rate
const HOME_RATE = 4000;
const PROBE_SURFACE_Z = -60;     // machine Z where the simulated probe plate sits
const TICK_MS = 20;

const SUPPORTED_G = new Set([0, 1, 2, 3, 4, 10, 17, 18, 19, 20, 21, 28, 28.1, 30, 30.1, 38.2, 38.3, 38.4, 38.5,
  40, 43.1, 49, 53, 54, 55, 56, 57, 58, 59, 61, 80, 90, 91, 91.1, 92, 92.1, 93, 94]);
const SUPPORTED_M = new Set([0, 1, 2, 3, 4, 5, 7, 8, 9, 30, 56]);
const ALLOWED_LETTERS = new Set('GMXYZIJKRFSPLNT'.split(''));

const DEFAULT_SETTINGS = {
  0: 10, 1: 25, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 10: 1, 11: 0.010, 12: 0.002, 13: 0,
  20: 0, 21: 0, 22: 1, 23: 0, 24: 25, 25: 500, 26: 250, 27: 1, 30: 1000, 31: 0, 32: 0,
  100: 199.100, 101: 199.100, 102: 199.100, 110: 5000, 111: 5000, 112: 2000,
  120: 500, 121: 500, 122: 300, 130: 800, 131: 800, 132: 120,
};

const fmt = (v) => v.toFixed(3);
const xyz = (p) => `${fmt(p.x)},${fmt(p.y)},${fmt(p.z)}`;

export class GrblSimulator {
  constructor(output) {
    this.output = output;
    this.settings = { ...DEFAULT_SETTINGS };
    this.wcs = Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 0 }));
    this.g28 = { x: 0, y: 0, z: 0 };
    this.g30 = { x: 0, y: 0, z: 0 };
    this.mpos = { x: -412.5, y: -305.2, z: -18.4 };
    this.probe = { x: 0, y: 0, z: 0, ok: 0 };
    this.outBuf = '';
    this._powerOn();
  }

  // ---- lifecycle ---------------------------------------------------------
  start() {
    this.timer = setInterval(() => this._tick(TICK_MS / 1000), TICK_MS);
    this._welcome();
  }

  stop() { clearInterval(this.timer); }

  _powerOn() {
    this.g92 = { x: 0, y: 0, z: 0 };
    this.active = 0;
    this.interp = new GcodeInterpreter();
    this.interp.arcTolerance = this.settings[12];
    this.planner = [];
    this.rx = '';
    this.rxLines = [];
    this.state = this.settings[22] ? 'Alarm' : 'Idle';
    this.hold = false;
    this.check = false;
    this.feedOv = 100; this.rapidOv = 100; this.spindleOv = 100;
    this.spindleDir = 0; this.spindleSpeed = 0; this.flood = false; this.mist = false;
    this.curFeed = 0;
    this.reportCount = 0;
    this.blocking = false;
    this._syncInterp();
  }

  _welcome() {
    this._send("\r\nGrbl 1.1h ['$' for help]");
    if (this.state === 'Alarm') this._send("[MSG:'$H'|'$X' to unlock]");
  }

  _send(line) {
    this.outBuf += line + '\r\n';
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      setTimeout(() => { this.flushScheduled = false; const b = this.outBuf; this.outBuf = ''; this.output(b); }, 2);
    }
  }

  // ---- coordinate helpers ----------------------------------------------------
  get wco() {
    const w = this.wcs[this.active];
    return { x: w.x + this.g92.x, y: w.y + this.g92.y, z: w.z + this.g92.z };
  }

  /** Machine position at the end of everything already planned. */
  get plannedMachine() {
    const o = this.wco;
    return { x: this.interp.pos.x + o.x, y: this.interp.pos.y + o.y, z: this.interp.pos.z + o.z };
  }

  _syncInterp(machine = null) {
    const m = machine || this._plannerEnd();
    const o = this.wco;
    this.interp.pos = { x: m.x - o.x, y: m.y - o.y, z: m.z - o.z };
  }

  _plannerEnd() {
    for (let i = this.planner.length - 1; i >= 0; i--) {
      const it = this.planner[i];
      if (it.pts?.length) { const p = it.pts[it.pts.length - 1]; return { x: p.x, y: p.y, z: p.z }; }
    }
    return { ...this.mpos };
  }

  // ---- serial input ------------------------------------------------------------
  receive(bytes) {
    for (const b of bytes) {
      if (b === 0x3f) { this._statusReport(); continue; }              // ?
      if (b === 0x21) { this._feedHold(); continue; }                  // !
      if (b === 0x7e) { this._cycleStart(); continue; }                // ~
      if (b === 0x18) { this._softReset(); continue; }                 // Ctrl-X
      if (b >= 0x80) { this._realtime(b); continue; }
      if (b === 0x0a || b === 0x0d) {
        if (this.rx.length) this.rxLines.push(this.rx);
        this.rx = '';
      } else this.rx += String.fromCharCode(b);
    }
    this._processRx();
  }

  _realtime(b) {
    const clamp = (v) => Math.min(200, Math.max(10, v));
    switch (b) {
      case 0x85: this._jogCancel(); break;
      case 0x90: this.feedOv = 100; break;
      case 0x91: this.feedOv = clamp(this.feedOv + 10); break;
      case 0x92: this.feedOv = clamp(this.feedOv - 10); break;
      case 0x93: this.feedOv = clamp(this.feedOv + 1); break;
      case 0x94: this.feedOv = clamp(this.feedOv - 1); break;
      case 0x95: this.rapidOv = 100; break;
      case 0x96: this.rapidOv = 50; break;
      case 0x97: this.rapidOv = 25; break;
      case 0x99: this.spindleOv = 100; break;
      case 0x9a: this.spindleOv = clamp(this.spindleOv + 10); break;
      case 0x9b: this.spindleOv = clamp(this.spindleOv - 10); break;
      case 0x9c: this.spindleOv = clamp(this.spindleOv + 1); break;
      case 0x9d: this.spindleOv = clamp(this.spindleOv - 1); break;
      case 0xa0: this.flood = !this.flood; break;
      case 0xa1: this.mist = !this.mist; break;
      default: break;
    }
    this.reportCount = 0; // force overrides into next report
  }

  _processRx() {
    while (this.rxLines.length && !this.blocking && this.planner.length < PLANNER_SIZE) {
      const line = this.rxLines.shift();
      const res = this._execute(line);
      if (res === 'defer') { this.blocking = true; break; }
      this._send(res);
    }
  }

  // ---- realtime commands ---------------------------------------------------------
  _feedHold() {
    if (this.state === 'Jog') { this._jogCancel(); return; }
    if (this.state === 'Run') { this.hold = true; this.state = 'Hold:0'; }
  }

  _cycleStart() {
    if (this.hold) {
      this.hold = false;
      this.state = this.planner.length ? 'Run' : 'Idle';
    }
  }

  _jogCancel() {
    if (this.state !== 'Jog') return;
    this.planner = this.planner.filter((it) => !it.jog);
    this.state = 'Idle';
    this._syncInterp(this.mpos);
  }

  _softReset() {
    // A completed feed hold (Hold:0) has stopped motion, so resetting then is safe.
    const moving = ['Run', 'Jog', 'Home'].includes(this.state);
    const wasAlarm = this.state === 'Alarm';
    this._powerOn();
    this._syncInterp(this.mpos);
    if (moving) {
      this.state = 'Alarm';
      this._send('ALARM:3');
    } else if (!wasAlarm) {
      this.state = 'Idle';
    }
    this._welcome();
  }

  _statusReport() {
    let s = `<${this.state}|MPos:${xyz(this.mpos)}`;
    const spindle = this.spindleDir ? Math.round(this.spindleSpeed * this.spindleOv / 100) : 0;
    s += `|FS:${Math.round(this.curFeed)},${spindle}`;
    if (this.reportCount % 10 === 0) {
      s += `|WCO:${xyz(this.wco)}`;
    } else if (this.reportCount % 10 === 1) {
      s += `|Ov:${this.feedOv},${this.rapidOv},${this.spindleOv}`;
      let a = '';
      if (this.spindleDir === 1) a += 'S';
      if (this.spindleDir === -1) a += 'C';
      if (this.flood) a += 'F';
      if (this.mist) a += 'M';
      if (a) s += `|A:${a}`;
    }
    if (this.mpos.z <= PROBE_SURFACE_Z + 0.001) s += '|Pn:P';
    this.reportCount++;
    this._send(s + '>');
  }

  // ---- line execution ---------------------------------------------------------------
  /** Returns a response line, or 'defer' when the ok is sent after the motion completes. */
  _execute(raw) {
    const line = raw.trim();
    if (line.startsWith('$')) return this._system(line);
    const clean = cleanLine(line).toUpperCase();
    if (!clean) return 'ok';
    if (clean.length > 80) return 'error:11';
    if (this.state === 'Alarm' || this.state === 'Jog') return 'error:9';
    return this._gcode(clean, false);
  }

  _gcode(clean, jog) {
    if (/[^A-Z0-9.\s+-]/.test(clean)) return 'error:1';
    const words = parseWords(clean);
    if (!words.length) return 'error:1';
    for (const [L, v] of words) {
      if (!ALLOWED_LETTERS.has(L)) return 'error:20';
      if (L === 'G' && !SUPPORTED_G.has(v)) return 'error:20';
      if (L === 'M' && !SUPPORTED_M.has(v)) return 'error:20';
    }
    const gs = words.filter((w) => w[0] === 'G').map((w) => w[1]);
    const ms = words.filter((w) => w[0] === 'M').map((w) => w[1]);

    // Work coordinate system selection (handled here, not by the interpreter).
    for (const g of gs) {
      if (g >= 54 && g <= 59 && !jog) { this.active = g - 54; this._syncInterp(); }
    }

    const interp = jog ? this._jogInterp() : this.interp;
    const before = { absolute: interp.absolute, inches: interp.inches, motion: interp.motion, feed: interp.feed };
    const res = interp.run(clean);
    if (jog) {
      // Jogs never change the modal state of the main program.
      if (res.nonModal !== null || res.mcodes.length) return 'error:16';
    }
    const end = this.plannedMachine;
    const o = this.wco;
    const scale = interp.inches ? 25.4 : 1;

    // Non-modal commands
    if (res.nonModal === 10) {
      const p = res.p === undefined || res.p === null || res.p === 0 ? this.active : res.p - 1;
      if (p < 0 || p > 5) return 'error:29';
      const w = this.wcs[p];
      for (const a of ['x', 'y', 'z']) {
        if (res.axes[a] === undefined) continue;
        if (res.l === 20) w[a] = end[a] - res.axes[a] - (p === this.active ? this.g92[a] : 0);
        else w[a] = res.axes[a];
      }
      this._syncInterp(end);
    } else if (res.nonModal === 92) {
      const w = this.wcs[this.active];
      for (const a of ['x', 'y', 'z']) if (res.axes[a] !== undefined) this.g92[a] = end[a] - w[a] - res.axes[a];
      this._syncInterp(end);
    } else if (res.nonModal === 92.1) {
      this.g92 = { x: 0, y: 0, z: 0 };
      this._syncInterp(end);
    } else if (res.nonModal === 28.1) this.g28 = { ...end };
    else if (res.nonModal === 30.1) this.g30 = { ...end };
    else if (res.nonModal === 28 || res.nonModal === 30) {
      const stored = res.nonModal === 28 ? this.g28 : this.g30;
      this._plan([{ ...stored }], { rapid: true });
      this._syncInterp(stored);
    } else if (res.nonModal === 4) {
      if (!this.check) this.planner.push({ dwell: res.p || 0 });
    }

    // G53 machine-coordinate move
    if (res.machine && Object.keys(res.axes).length) {
      const t = { ...end };
      for (const a of ['x', 'y', 'z']) if (res.axes[a] !== undefined) t[a] = res.axes[a];
      const rapid = interp.motion === 0;
      if (!rapid && !interp.feed) return 'error:22';
      this._plan([t], { rapid, feed: interp.feed, jog });
      if (jog) this._syncInterp(this.plannedMachine); else this._syncInterp(t);
    }

    let deferred = false;
    for (const seg of res.segments) {
      if (!seg.rapid && !seg.feed) {
        Object.assign(interp, before);
        if (!jog) this._syncInterp();
        return 'error:22';
      }
      const pts = seg.points.map(([x, y, z]) => ({ x: x + o.x, y: y + o.y, z: z + o.z }));
      if (seg.probe) {
        if (this.check) continue;
        const g = interp.motion;
        this._plan(pts, { feed: seg.feed, probe: g, okAfter: true });
        deferred = true;
      } else {
        this._plan(pts, { rapid: seg.rapid, feed: seg.feed, jog });
      }
    }
    if (jog && res.segments.length) this.state = 'Jog';
    else if (res.segments.length && !this.hold && !this.check) this.state = 'Run';

    // Spindle / coolant / program end
    for (const m of ms) {
      if (m === 3) this.spindleDir = 1;
      else if (m === 4) this.spindleDir = -1;
      else if (m === 5) this.spindleDir = 0;
      else if (m === 7) this.mist = true;
      else if (m === 8) this.flood = true;
      else if (m === 9) { this.mist = false; this.flood = false; }
      else if (m === 2 || m === 30) {
        this.spindleDir = 0; this.mist = false; this.flood = false;
        this.active = 0; interp.absolute = true; interp.motion = 1; interp.plane = 17;
        this._syncInterp(end);
      }
    }
    if (res.s !== null) this.spindleSpeed = res.s;
    this.reportCount = this.reportCount - (this.reportCount % 10) + 1; // report accessories soon
    return deferred ? 'defer' : 'ok';
  }

  _jogInterp() {
    const j = new GcodeInterpreter();
    j.pos = { ...this.interp.pos };
    j.absolute = this.interp.absolute;
    j.inches = this.interp.inches;
    j.motion = 1;
    j.feed = 0;
    return j;
  }

  _plan(points, opts) {
    if (this.check) return;
    this.planner.push({ pts: points.map((p) => ({ ...p })), ...opts });
  }

  _system(line) {
    const cmd = line.toUpperCase().replace(/\s+/g, '');
    if (cmd === '$') {
      this._send('[HLP:$$ $# $G $I $N $x=val $Nx=line $J=line $SLP $C $X $H ~ ! ? ctrl-x]');
      return 'ok';
    }
    if (cmd === '$$') {
      for (const k of Object.keys(this.settings).map(Number).sort((a, b) => a - b)) {
        const v = this.settings[k];
        this._send(`$${k}=${Number.isInteger(v) ? v : v.toFixed(3)}`);
      }
      return 'ok';
    }
    if (cmd === '$#') {
      ['G54', 'G55', 'G56', 'G57', 'G58', 'G59'].forEach((n, i) => this._send(`[${n}:${xyz(this.wcs[i])}]`));
      this._send(`[G28:${xyz(this.g28)}]`);
      this._send(`[G30:${xyz(this.g30)}]`);
      this._send(`[G92:${xyz(this.g92)}]`);
      this._send('[TLO:0.000]');
      this._send(`[PRB:${xyz(this.probe)}:${this.probe.ok}]`);
      return 'ok';
    }
    if (cmd === '$G') {
      const i = this.interp;
      const motion = i.motion === null ? 80 : i.motion;
      const sp = this.spindleDir === 1 ? 'M3' : this.spindleDir === -1 ? 'M4' : 'M5';
      const cool = this.flood && this.mist ? 'M7 M8' : this.flood ? 'M8' : this.mist ? 'M7' : 'M9';
      this._send(`[GC:G${motion} G${54 + this.active} G${i.plane} G${i.inches ? 20 : 21} G${i.absolute ? 90 : 91} G94 ${sp} ${cool} T0 F${i.feed} S${this.spindleSpeed}]`);
      return 'ok';
    }
    if (cmd === '$I') {
      this._send('[VER:1.1h.20190825:Simulator]');
      this._send('[OPT:V,15,128]');
      return 'ok';
    }
    if (cmd === '$N') { this._send('$N0='); this._send('$N1='); return 'ok'; }
    if (cmd === '$X') {
      if (this.state === 'Alarm') { this.state = 'Idle'; this._send('[MSG:Caution: Unlocked]'); }
      return 'ok';
    }
    if (cmd === '$C') {
      if (this.state !== 'Idle' && this.state !== 'Check') return 'error:8';
      this.check = !this.check;
      this.state = this.check ? 'Check' : 'Idle';
      this._send(`[MSG:${this.check ? 'Enabled' : 'Disabled'}]`);
      if (!this.check) { this._softResetQuiet(); }
      return 'ok';
    }
    if (cmd === '$H') {
      if (!this.settings[22]) return 'error:5';
      if (this.state !== 'Idle' && this.state !== 'Alarm') return 'error:8';
      this.state = 'Home';
      this.planner.push({ pts: [{ x: this.mpos.x, y: this.mpos.y, z: 0 }], rapid: true, rate: HOME_RATE, home: true });
      this.planner.push({ pts: [{ x: 0, y: 0, z: 0 }], rapid: true, rate: HOME_RATE, home: true, okAfter: true });
      return 'defer';
    }
    if (cmd.startsWith('$J=')) {
      if (this.state !== 'Idle' && this.state !== 'Jog') return 'error:8';
      const body = cmd.slice(3);
      if (!/F/.test(body)) return 'error:22';
      if (/G[0-3](?![0-9.])|M\d/.test(body.replace(/G(20|21|53|90|91)/g, ''))) return 'error:16';
      return this._gcode(body, true);
    }
    if (cmd === '$SLP') { this.state = 'Sleep'; return 'ok'; }
    let m = cmd.match(/^\$(\d+)=([-+]?[\d.]+)$/);
    if (m) {
      const k = Number(m[1]);
      if (!(k in this.settings)) return 'error:3';
      if (this.state !== 'Idle' && this.state !== 'Alarm') return 'error:8';
      this.settings[k] = parseFloat(m[2]);
      return 'ok';
    }
    m = cmd.match(/^\$RST=([$#*])$/);
    if (m) {
      if (m[1] === '$' || m[1] === '*') this.settings = { ...DEFAULT_SETTINGS };
      if (m[1] === '#' || m[1] === '*') this.wcs = this.wcs.map(() => ({ x: 0, y: 0, z: 0 }));
      return 'ok';
    }
    return 'error:3';
  }

  _softResetQuiet() {
    const keepState = this.state;
    this._powerOn();
    this._syncInterp(this.mpos);
    this.state = keepState === 'Alarm' ? 'Alarm' : 'Idle';
    this._welcome();
  }

  // ---- motion -------------------------------------------------------------------------
  _tick(dt) {
    if (this.hold || this.state === 'Alarm' || this.state === 'Sleep') { this.curFeed = 0; return; }
    let budgetTime = dt;
    let moved = false;
    while (this.planner.length && budgetTime > 0) {
      const it = this.planner[0];
      if (it.dwell !== undefined) {
        it.dwell -= budgetTime;
        budgetTime = 0;
        this.curFeed = 0;
        if (it.dwell <= 0) this.planner.shift();
        moved = true;
        continue;
      }
      let rate;
      if (it.rate) rate = it.rate;
      else if (it.rapid) rate = MAX_RATE * this.rapidOv / 100;
      else rate = Math.min(MAX_RATE, it.feed * (it.jog ? 1 : this.feedOv / 100));
      const speed = rate / 60; // mm/s
      this.curFeed = rate;
      let dist = speed * budgetTime;
      while (it.pts.length && dist > 0) {
        const t = it.pts[0];
        const dx = t.x - this.mpos.x, dy = t.y - this.mpos.y, dz = t.z - this.mpos.z;
        const len = Math.hypot(dx, dy, dz);
        let step = Math.min(len, dist);
        // Probe contact
        if (it.probe && dz < 0 && this.mpos.z - (step / (len || 1)) * -dz <= PROBE_SURFACE_Z) {
          step = len ? (this.mpos.z - PROBE_SURFACE_Z) / (-dz / len) : 0;
          this._advance(dx, dy, dz, len, step);
          this._probeHit(it);
          return;
        }
        this._advance(dx, dy, dz, len, step);
        dist -= step;
        if (step >= len - 1e-9) { this.mpos = { ...t }; it.pts.shift(); }
      }
      budgetTime = speed > 0 ? dist / speed : 0;
      moved = true;
      if (!it.pts.length) {
        this.planner.shift();
        if (it.probe) { this._probeMiss(it); return; }
        if (it.okAfter) this._finishBlocking(it.home ? 'home' : 'ok');
      }
    }
    if (!this.planner.length) {
      this.curFeed = 0;
      if (['Run', 'Jog', 'Home'].includes(this.state) && !this.blocking) this.state = 'Idle';
    }
    if (moved || this.rxLines.length) this._processRx();
  }

  _advance(dx, dy, dz, len, step) {
    if (len <= 0) return;
    const k = step / len;
    this.mpos = { x: this.mpos.x + dx * k, y: this.mpos.y + dy * k, z: this.mpos.z + dz * k };
  }

  _finishBlocking(kind) {
    this.blocking = false;
    if (kind === 'home') { this.state = 'Idle'; this._syncInterp(this.mpos); }
    this._send('ok');
    this._processRx();
  }

  _probeHit() {
    this.planner = [];
    this.probe = { ...this.mpos, ok: 1 };
    this._send(`[PRB:${xyz(this.mpos)}:1]`);
    this.state = 'Idle';
    this._syncInterp(this.mpos);
    this._finishBlocking('ok');
  }

  _probeMiss(it) {
    this.probe = { ...this.mpos, ok: 0 };
    this._send(`[PRB:${xyz(this.mpos)}:0]`);
    this._syncInterp(this.mpos);
    if (it.probe === 38.2 || it.probe === 38.4) {
      this.planner = [];
      this.rxLines = [];
      this.blocking = false;
      this.state = 'Alarm';
      this._send('ALARM:5');
      return;
    }
    this.state = 'Idle';
    this._finishBlocking('ok');
  }
}
