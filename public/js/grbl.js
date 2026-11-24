// GRBL controller: parses responses, keeps machine state, and streams G-code
// using GRBL's character-counting protocol (keeps the 128-byte RX buffer full
// without ever overflowing it).

import { ERRORS, ALARMS } from './grbl-codes.js';

export const RT = {
  STATUS: '?', HOLD: '!', RESUME: '~', RESET: '\x18', JOG_CANCEL: '\x85',
  FEED_100: '\x90', FEED_PLUS10: '\x91', FEED_MINUS10: '\x92', FEED_PLUS1: '\x93', FEED_MINUS1: '\x94',
  RAPID_100: '\x95', RAPID_50: '\x96', RAPID_25: '\x97',
  SPINDLE_100: '\x99', SPINDLE_PLUS10: '\x9a', SPINDLE_MINUS10: '\x9b', SPINDLE_PLUS1: '\x9c', SPINDLE_MINUS1: '\x9d',
  SPINDLE_STOP: '\x9e', FLOOD: '\xa0', MIST: '\xa1',
};

const RX_BUFFER_SIZE = 127;

const xyzOf = (s) => {
  const [x = 0, y = 0, z = 0, a] = s.split(',').map(Number);
  const p = { x, y, z };
  if (a !== undefined && !Number.isNaN(a)) p.a = a;
  return p;
};

export class GrblController extends EventTarget {
  constructor() {
    super();
    this.transport = null;
    this.status = this._blankStatus();
    this.settings = {};
    this.resetStreaming();
  }

  _blankStatus() {
    return {
      state: 'Disconnected', subState: null,
      mpos: { x: 0, y: 0, z: 0 }, wpos: { x: 0, y: 0, z: 0 }, wco: { x: 0, y: 0, z: 0 },
      feed: 0, spindle: 0, ov: { feed: 100, rapid: 100, spindle: 100 },
      pins: '', accessories: '', buffer: null, line: null,
    };
  }

  resetStreaming() {
    this.queue = [];            // { line, source }
    this.inFlight = [];         // { line, len, source }
    this.bufferUsed = 0;
    this.job = null;
  }

  get connected() { return !!this.transport; }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // ---- connection -------------------------------------------------------------
  async connect(transport, opts) {
    if (this.transport) await this.disconnect();
    this.rxText = '';
    this.resetStreaming();
    this.status = this._blankStatus();
    this.status.state = 'Connecting';
    this.firmware = null;
    this._onData = (e) => this._receive(e.detail);
    this._onClose = (e) => this._closed(e.detail);
    transport.addEventListener('data', this._onData);
    transport.addEventListener('close', this._onClose);
    try {
      await transport.connect(opts);
    } catch (err) {
      transport.removeEventListener('data', this._onData);
      transport.removeEventListener('close', this._onClose);
      this.status.state = 'Disconnected';
      this.emit('status', this.status);
      throw err;
    }
    this.transport = transport;
    this.emit('connection', { connected: true, label: transport.label });
    this.emit('status', this.status);
    // Some boards don't print a banner on connect; poke them.
    this.welcomeTimer = setTimeout(() => {
      if (!this.firmware && this.transport) this.writeRaw('\r\n$I\n');
    }, 1500);
    this.pollTimer = setInterval(() => this.writeRaw(RT.STATUS), 200);
  }

  async disconnect() {
    const t = this.transport;
    if (!t) return;
    await t.disconnect();
  }

  _closed(reason) {
    if (!this.transport) return;
    this.transport.removeEventListener('data', this._onData);
    this.transport.removeEventListener('close', this._onClose);
    this.transport = null;
    clearInterval(this.pollTimer);
    clearTimeout(this.welcomeTimer);
    const hadJob = this.job && !this.job.done;
    this.resetStreaming();
    this.status = this._blankStatus();
    this.emit('status', this.status);
    if (hadJob) this.emit('job', { state: 'aborted', reason });
    this.emit('connection', { connected: false, reason });
  }

  // ---- low-level output ----------------------------------------------------------
  writeRaw(data) {
    if (!this.transport) return;
    try { this.transport.write(data); } catch (e) { this.emit('log', { kind: 'error', text: String(e) }); }
  }

  realtime(cmd) {
    this.writeRaw(cmd);
  }

  /** Queue one or more lines (manual commands, macros). */
  send(text, { echo = true } = {}) {
    if (!this.transport) return false;
    const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (line === '?' || line === '!' || line === '~') { this.realtime(line); continue; }
      this.queue.push({ line, source: 'user', echo });
    }
    this._pump();
    return true;
  }

  _pump() {
    if (!this.transport) return;
    for (;;) {
      let item;
      if (this.queue.length) item = this.queue[0];
      else if (this.job && this.job.running && !this.job.paused && this.job.next < this.job.lines.length) {
        item = { line: this.job.lines[this.job.next], source: 'job', index: this.job.next };
      } else break;
      const len = item.line.length + 1;
      if (this.bufferUsed + len > RX_BUFFER_SIZE && this.inFlight.length) break;
      if (item.source === 'job') this.job.next++;
      else this.queue.shift();
      this.inFlight.push({ ...item, len });
      this.bufferUsed += len;
      this.writeRaw(item.line + '\n');
      if (item.source === 'user' && item.echo) this.emit('log', { kind: 'sent', text: item.line });
    }
  }

  // ---- input parsing -------------------------------------------------------------
  _receive(chunk) {
    this.rxText += chunk;
    let idx;
    while ((idx = this.rxText.search(/\r?\n/)) >= 0) {
      const line = this.rxText.slice(0, idx).trim();
      this.rxText = this.rxText.slice(idx + (this.rxText[idx] === '\r' ? 2 : 1));
      if (line) this._line(line);
    }
    // Status reports are sometimes not newline-terminated in a single chunk; handle a complete one.
    const m = this.rxText.match(/^\s*(<[^>]*>)/);
    if (m) { this._line(m[1]); this.rxText = this.rxText.slice(m[0].length); }
  }

  _line(line) {
    if (line.startsWith('<') && line.endsWith('>')) { this._status(line.slice(1, -1)); return; }
    if (line === 'ok') { this._ack(null); return; }
    let m = line.match(/^error:(\d+)/i);
    if (m) { this._ack(Number(m[1])); return; }
    m = line.match(/^ALARM:(\d+)/i);
    if (m) {
      const code = Number(m[1]);
      this.emit('log', { kind: 'alarm', text: `ALARM:${code} — ${ALARMS[code] || 'Unknown alarm'}` });
      this.emit('alarm', { code, message: ALARMS[code] });
      if (this.job && this.job.running) this._pauseJob(`Alarm ${code}`);
      return;
    }
    if (/^Grbl|^\[VER:/i.test(line) || /grblhal|fluidnc/i.test(line)) {
      const isBanner = /^Grbl/i.test(line);
      this.firmware = line;
      if (isBanner) {
        // A banner means the controller reset: everything in flight is gone.
        const hadJob = this.job && this.job.running && !this.job.done;
        this.inFlight = []; this.bufferUsed = 0; this.queue = [];
        if (hadJob) { this.job.running = false; this.emit('job', { state: 'aborted', reason: 'Controller reset' }); this.job = null; }
      }
      this.emit('log', { kind: 'info', text: line });
      this.emit('firmware', { text: line });
      if (isBanner) setTimeout(() => this.requestSettings(true), 200);
      return;
    }
    m = line.match(/^\$(\d+)=(.*)$/);
    if (m) {
      this.settings[Number(m[1])] = m[2].trim();
      this.emit('setting', { key: Number(m[1]), value: m[2].trim() });
      if (!this.quiet) this.emit('log', { kind: 'recv', text: line });
      return;
    }
    m = line.match(/^\[PRB:([^:]+):(\d)\]$/);
    if (m) {
      this.emit('probe', { pos: xyzOf(m[1]), success: m[2] === '1' });
    }
    m = line.match(/^\[GC:(.*)\]$/);
    if (m) this.emit('modal', { text: m[1] });
    this.emit('log', { kind: line.startsWith('[MSG') ? 'info' : 'recv', text: line });
  }

  _ack(errorCode) {
    const item = this.inFlight.shift();
    if (item) this.bufferUsed -= item.len;
    if (errorCode !== null) {
      const text = `error:${errorCode} — ${ERRORS[errorCode] || 'Unknown error'}${item ? `  [${item.line}]` : ''}`;
      this.emit('log', { kind: 'error', text });
      if (item && item.source === 'job' && this.job) {
        this._pauseJob(`error:${errorCode} on line ${item.index + 1}: ${item.line}`);
      }
    } else if (item && item.source === 'user' && item.echo) {
      this.emit('log', { kind: 'ok', text: 'ok' });
    }
    if (item && item.source === 'job' && this.job) {
      this.job.acked = item.index + 1;
      this.emit('progress', this.jobProgress());
      if (this.job.acked >= this.job.lines.length) this._finishJob();
    }
    if (item && item.quiet) this.quiet = false;
    this._pump();
  }

  _status(body) {
    const parts = body.split('|');
    const s = this.status;
    const [state, sub] = parts[0].split(':');
    s.state = state; s.subState = sub ?? null;
    let hasMpos = false, hasWpos = false;
    s.pins = '';
    let acc, ovSeen = false;
    for (const p of parts.slice(1)) {
      const [k, v = ''] = p.split(':');
      switch (k) {
        case 'MPos': s.mpos = xyzOf(v); hasMpos = true; break;
        case 'WPos': s.wpos = xyzOf(v); hasWpos = true; break;
        case 'WCO': s.wco = xyzOf(v); break;
        case 'FS': { const [f, sp] = v.split(',').map(Number); s.feed = f; s.spindle = sp; break; }
        case 'F': s.feed = Number(v); break;
        case 'Ov': { const [f, r, sp] = v.split(',').map(Number); s.ov = { feed: f, rapid: r, spindle: sp }; ovSeen = true; break; }
        case 'A': acc = v; break;
        case 'Pn': s.pins = v; break;
        case 'Bf': { const [blocks, bytes] = v.split(',').map(Number); s.buffer = { blocks, bytes }; break; }
        case 'Ln': s.line = Number(v); break;
        default: break;
      }
    }
    // GRBL only reports Ov/A every few reports; A: missing next to Ov means accessories are off.
    if (ovSeen || acc !== undefined) s.accessories = acc ?? '';
    if (hasMpos) s.wpos = { x: s.mpos.x - s.wco.x, y: s.mpos.y - s.wco.y, z: s.mpos.z - s.wco.z };
    else if (hasWpos) s.mpos = { x: s.wpos.x + s.wco.x, y: s.wpos.y + s.wco.y, z: s.wpos.z + s.wco.z };
    this.emit('status', s);
    if (this.job && this.job.waitIdle && state === 'Idle') { this.job.waitIdle = false; this._finishJob(true); }
  }

  // ---- job streaming ------------------------------------------------------------------
  loadJob(lines, name) {
    if (this.job && this.job.running) throw new Error('A job is running');
    this.job = { lines, name, next: 0, acked: 0, running: false, paused: false, done: false };
  }

  startJob() {
    if (!this.job) throw new Error('No file loaded');
    if (!this.transport) throw new Error('Not connected');
    if (this.status.state === 'Alarm') throw new Error('Machine is in alarm state. Home or unlock first.');
    Object.assign(this.job, { next: 0, acked: 0, running: true, paused: false, done: false, startedAt: Date.now(), pausedMs: 0, error: null });
    this.emit('job', { state: 'running' });
    this._pump();
  }

  pauseJob() {
    this.realtime(RT.HOLD);
    if (this.job && this.job.running) {
      this.job.paused = true;
      this.job.pausedAt = Date.now();
      this.emit('job', { state: 'paused' });
    }
  }

  resumeJob() {
    if (this.job && this.job.running && this.job.paused) {
      this.job.paused = false;
      this.job.error = null;
      if (this.job.pausedAt) this.job.pausedMs += Date.now() - this.job.pausedAt;
      this.emit('job', { state: 'running' });
    }
    this.realtime(RT.RESUME);
    this._pump();
  }

  _pauseJob(reason) {
    if (!this.job) return;
    this.job.paused = true;
    this.job.pausedAt = Date.now();
    this.job.error = reason;
    this.emit('job', { state: 'paused', reason });
  }

  stopJob() {
    const wasRunning = this.job && this.job.running;
    // Feed hold first so the machine decelerates, then reset to flush the planner.
    this.realtime(RT.HOLD);
    setTimeout(() => {
      this.realtime(RT.RESET);
      this.inFlight = []; this.bufferUsed = 0; this.queue = [];
    }, 250);
    if (this.job) { this.job.running = false; this.job.paused = false; }
    if (wasRunning) this.emit('job', { state: 'stopped' });
  }

  _finishJob(final = false) {
    if (!this.job || this.job.done) return;
    if (!final) { this.job.waitIdle = true; return; } // wait for the last moves to physically finish
    this.job.done = true;
    this.job.running = false;
    const elapsed = Date.now() - this.job.startedAt - (this.job.pausedMs || 0);
    this.emit('job', { state: 'done', elapsed });
  }

  jobProgress() {
    if (!this.job) return null;
    const total = this.job.lines.length;
    const elapsed = this.job.startedAt ? Date.now() - this.job.startedAt - (this.job.pausedMs || 0) : 0;
    return { acked: this.job.acked, sent: this.job.next, total, percent: total ? (this.job.acked / total) * 100 : 0, elapsed };
  }

  /** Soft reset. Clears all buffered commands. */
  reset() {
    this.realtime(RT.RESET);
    const hadJob = this.job && this.job.running;
    this.inFlight = []; this.bufferUsed = 0; this.queue = [];
    if (hadJob) { this.job.running = false; this.job.paused = false; this.emit('job', { state: 'stopped' }); }
  }

  // ---- convenience commands -------------------------------------------------------------
  jog(axes, feed, { continuous = false, maxTravel = 1000 } = {}) {
    const parts = Object.entries(axes)
      .filter(([, v]) => v)
      .map(([a, v]) => `${a.toUpperCase()}${continuous ? (Math.sign(v) * maxTravel).toFixed(3) : (+v).toFixed(4).replace(/\.?0+$/, '')}`);
    if (!parts.length) return;
    this.send(`$J=G91 G21 ${parts.join(' ')} F${Math.round(feed)}`, { echo: false });
  }

  jogCancel() { this.realtime(RT.JOG_CANCEL); }

  /** Ask for $$; quiet=true keeps the console tidy when done automatically. */
  requestSettings(quiet = false) {
    if (!this.transport) return;
    if (quiet) this.quiet = true;
    this.queue.push({ line: '$$', source: 'user', echo: !quiet, quiet });
    this._pump();
  }
}
