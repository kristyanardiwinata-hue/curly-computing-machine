// Transports move bytes between the browser and a GRBL controller.
// Every transport exposes: connect(opts), disconnect(), write(string|Uint8Array)
// and dispatches 'data' (detail: string) and 'close' (detail: reason) events.
//
//  - WebSerialTransport : USB serial straight from Chrome/Edge on desktop.
//  - BridgeTransport    : WebSocket to the included Node bridge (works on iPad).
//  - RawSocketTransport : WebSocket straight to a networked controller (FluidNC etc).
//  - SimulatorTransport : in-browser GRBL emulator for trying things out safely.

import { GrblSimulator } from './simulator.js';

/** Strings are sent byte-for-byte (realtime commands live in 0x80-0xFF). */
export function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data.charCodeAt(i) & 0xff;
  return out;
}

class Transport extends EventTarget {
  emitData(str) { this.dispatchEvent(new CustomEvent('data', { detail: str })); }
  emitClose(reason) { this.dispatchEvent(new CustomEvent('close', { detail: reason })); }
}

export class WebSerialTransport extends Transport {
  static get supported() { return typeof navigator !== 'undefined' && 'serial' in navigator; }
  get label() { return 'USB (Web Serial)'; }

  async connect({ baudRate = 115200 } = {}) {
    if (!WebSerialTransport.supported) {
      throw new Error('Web Serial is not available in this browser. Use Chrome/Edge on desktop, or the Bridge on iPad.');
    }
    this.port = await navigator.serial.requestPort();
    await this.port.open({ baudRate, bufferSize: 4096 });
    this.writer = this.port.writable.getWriter();
    this.closing = false;
    this._readLoop();
  }

  async _readLoop() {
    const decoder = new TextDecoder();
    while (this.port?.readable && !this.closing) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) this.emitData(decoder.decode(value, { stream: true }));
        }
      } catch (e) {
        if (!this.closing) { this.emitClose(e.message || 'Serial read error'); return; }
      } finally {
        this.reader.releaseLock();
      }
    }
    if (!this.closing) this.emitClose('Serial port closed');
  }

  write(data) { return this.writer?.write(toBytes(data)); }

  async disconnect() {
    this.closing = true;
    try { await this.reader?.cancel(); } catch { /* ignore */ }
    try { this.writer?.releaseLock(); } catch { /* ignore */ }
    try { await this.port?.close(); } catch { /* ignore */ }
    this.port = null;
    this.emitClose('Disconnected');
  }
}

/** Talks to server/bridge.js, which owns the real serial port. */
export class BridgeTransport extends Transport {
  get label() { return 'Bridge'; }

  static defaultUrl() {
    if (typeof location !== 'undefined' && location.protocol.startsWith('http')) {
      return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    }
    return 'ws://localhost:8080/ws';
  }

  _open(url) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.url === url) return Promise.resolve();
    this.ws?.close();
    this.url = url;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.pending = [];
      const decoder = new TextDecoder();
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`Could not reach bridge at ${url}`));
      ws.onclose = () => {
        if (this.portOpen) { this.portOpen = false; this.emitClose('Bridge connection lost'); }
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') { this.emitData(decoder.decode(ev.data, { stream: true })); return; }
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'closed' && this.portOpen) { this.portOpen = false; this.emitClose(msg.reason || 'Port closed'); }
        const waiter = this.pending.findIndex((p) => p.types.includes(msg.type));
        if (waiter >= 0) this.pending.splice(waiter, 1)[0].resolve(msg);
      };
    });
  }

  _request(msg, types, timeout = 8000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Bridge did not respond')), timeout);
      this.pending.push({ types, resolve: (m) => { clearTimeout(t); resolve(m); } });
      this.ws.send(JSON.stringify(msg));
    });
  }

  async listPorts(url) {
    await this._open(url);
    const msg = await this._request({ type: 'list' }, ['ports', 'error']);
    if (msg.type === 'error') throw new Error(msg.message);
    return msg.ports;
  }

  async connect({ url, path, baudRate = 115200, force = false }) {
    await this._open(url);
    const msg = await this._request({ type: 'open', path, baudRate, force }, ['opened', 'error']);
    if (msg.type === 'error') {
      const err = new Error(msg.message);
      err.code = msg.code;
      throw err;
    }
    this.portOpen = true;
  }

  write(data) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(toBytes(data));
  }

  async disconnect() {
    if (this.ws?.readyState === WebSocket.OPEN) {
      try { await this._request({ type: 'close' }, ['closed', 'error'], 3000); } catch { /* ignore */ }
    }
    this.portOpen = false;
    this.ws?.close();
    this.ws = null;
    this.emitClose('Disconnected');
  }
}

/** Plain WebSocket <-> serial stream, e.g. FluidNC (ws://fluidnc.local:81). */
export class RawSocketTransport extends Transport {
  get label() { return 'Network (WebSocket)'; }

  connect({ url }) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      const decoder = new TextDecoder();
      let opened = false;
      ws.onopen = () => { opened = true; this.ws = ws; resolve(); };
      ws.onerror = () => { if (!opened) reject(new Error(`Could not connect to ${url}`)); };
      ws.onclose = () => { if (opened && this.ws === ws) { this.ws = null; this.emitClose('Connection closed'); } };
      ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          // FluidNC sends some housekeeping messages as text ("CURRENT_ID:..." etc).
          if (/^(CURRENT_ID|ACTIVE_ID|PING):/.test(ev.data)) return;
          this.emitData(ev.data);
        } else this.emitData(decoder.decode(ev.data, { stream: true }));
      };
    });
  }

  write(data) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const bytes = toBytes(data);
    if (bytes.every((b) => b < 0x80)) this.ws.send(typeof data === 'string' ? data : new TextDecoder().decode(bytes));
    else this.ws.send(bytes);
  }

  async disconnect() {
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.emitClose('Disconnected');
  }
}

export class SimulatorTransport extends Transport {
  get label() { return 'Simulator'; }

  async connect() {
    this.sim = new GrblSimulator((text) => this.emitData(text));
    this.sim.start();
  }

  write(data) { this.sim?.receive(toBytes(data)); }

  async disconnect() {
    this.sim?.stop();
    this.sim = null;
    this.emitClose('Disconnected');
  }
}
