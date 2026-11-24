#!/usr/bin/env node
// CNCDeck bridge: serves the web app and relays a USB serial port to browsers
// over WebSocket. Run it on the computer / Raspberry Pi that is plugged into
// the CNC controller, then open http://<that-machine>:8080 on an iPad.
//
// WebSocket protocol (path /ws):
//   text frames   = JSON control messages
//     client -> server: {type:'list'} | {type:'open', path, baudRate, force} | {type:'close'}
//     server -> client: {type:'ports', ports} | {type:'opened', path} | {type:'closed', reason}
//                       {type:'error', message, code?}
//   binary frames = raw serial bytes in both directions

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

let SerialPort = null;
let serialLoadError = null;
try {
  ({ SerialPort } = await import('serialport'));
} catch (err) {
  serialLoadError = err;
}

// ---------------------------------------------------------------- static files
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon', '.nc': 'text/plain', '.gcode': 'text/plain',
};

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
  if (urlPath.endsWith('/')) urlPath += 'index.html';
  const file = path.join(ROOT, path.normalize(urlPath));
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403).end(); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  });
});

// ---------------------------------------------------------------- serial relay
let port = null;        // the open SerialPort
let owner = null;       // the WebSocket client that owns it

const send = (ws, msg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };

function closePort(reason) {
  const p = port, o = owner;
  port = null; owner = null;
  if (p && p.isOpen) p.close(() => {});
  if (o) send(o, { type: 'closed', reason });
}

async function listPorts() {
  if (!SerialPort) throw new Error(`serialport module unavailable: ${serialLoadError?.message}`);
  let ports;
  try {
    ports = await SerialPort.list();
  } catch (err) {
    // Minimal Linux images (some Pi/Docker setups) lack udevadm; fall back to scanning /dev.
    if (process.platform !== 'linux') throw err;
    ports = fs.readdirSync('/dev')
      .filter((n) => /^tty(USB|ACM|AMA|S)\d+$/.test(n) && !/^ttyS([4-9]|\d\d)$/.test(n))
      .map((n) => ({ path: `/dev/${n}` }));
  }
  return ports.map((p) => ({ path: p.path, manufacturer: p.manufacturer || '', serialNumber: p.serialNumber || '', vendorId: p.vendorId || '', productId: p.productId || '' }));
}

function openPort(ws, { path: portPath, baudRate = 115200, force = false }) {
  if (!SerialPort) { send(ws, { type: 'error', message: `serialport module unavailable: ${serialLoadError?.message}` }); return; }
  if (!portPath) { send(ws, { type: 'error', message: 'No port selected' }); return; }
  if (port && owner !== ws) {
    if (!force) { send(ws, { type: 'error', code: 'IN_USE', message: `${port.path} is in use by another client` }); return; }
    closePort('Another client took over the connection');
  } else if (port) {
    closePort('Reopening');
  }
  const p = new SerialPort({ path: portPath, baudRate: Number(baudRate), autoOpen: false });
  p.open((err) => {
    if (err) { send(ws, { type: 'error', message: `Could not open ${portPath}: ${err.message}` }); return; }
    port = p; owner = ws;
    log(`opened ${portPath} @ ${baudRate} for ${ws.remote}`);
    send(ws, { type: 'opened', path: portPath });
  });
  p.on('data', (buf) => { if (port === p && owner?.readyState === owner?.OPEN) owner.send(buf, { binary: true }); });
  p.on('close', () => { if (port === p) { log(`${portPath} closed`); closePort('Serial port closed (cable unplugged?)'); } });
  p.on('error', (e) => { if (port === p) { log(`serial error: ${e.message}`); closePort(`Serial error: ${e.message}`); } });
}

// ---------------------------------------------------------------- websocket
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  ws.remote = req.socket.remoteAddress;
  log(`client connected ${ws.remote}`);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', async (data, isBinary) => {
    if (isBinary) {
      if (port && owner === ws) port.write(data);
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    try {
      if (msg.type === 'list') send(ws, { type: 'ports', ports: await listPorts() });
      else if (msg.type === 'open') openPort(ws, msg);
      else if (msg.type === 'close') {
        if (owner === ws) closePort('Disconnected'); else send(ws, { type: 'closed', reason: 'Not open' });
      }
    } catch (err) {
      send(ws, { type: 'error', message: err.message });
    }
  });
  ws.on('close', () => {
    log(`client left ${ws.remote}`);
    if (owner === ws) closePort('Client disconnected');
  });
});

// Drop dead connections (e.g. an iPad that went to sleep) so the port is released.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 10000).unref();

function log(...args) { console.log(new Date().toISOString().slice(11, 19), ...args); }

server.listen(PORT, HOST, () => {
  console.log(`\nCNCDeck bridge running on port ${PORT}`);
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  Network: http://${a.address}:${PORT}   <- open this on your iPad`);
  }
  if (!SerialPort) console.warn(`\n  WARNING: serial support unavailable (${serialLoadError?.message}). Run "npm install".`);
  console.log('');
});

process.on('SIGINT', () => { closePort('Bridge shutting down'); process.exit(0); });
