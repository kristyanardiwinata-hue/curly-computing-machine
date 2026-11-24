import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProgram, cleanLine } from '../public/js/gcode.js';
import { GrblController } from '../public/js/grbl.js';
import { SimulatorTransport } from '../public/js/transports.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await wait(20); }
}

test('cleanLine strips comments', () => {
  assert.equal(cleanLine('G1 X1 (move) Y2 ; tail'), 'G1 X1  Y2');
  assert.equal(cleanLine('%'), '');
});

test('parseProgram linearises arcs and measures bounds', () => {
  const p = parseProgram('G21 G90\nG0 X0 Y0 Z1\nG1 Z-1 F300\nG2 X0 Y0 I10 J0 F600\nG0 Z5');
  assert.ok(p.stats.segments > 20);
  assert.ok(Math.abs(p.bounds.max.x - 20) < 0.05);
  assert.ok(Math.abs(p.bounds.min.y + 10) < 0.05);
  assert.equal(p.bounds.min.z, -1);
});

test('inch and incremental modes', () => {
  const p = parseProgram('G20 G91\nG1 X1 F10\nG1 X1');
  assert.ok(Math.abs(p.bounds.max.x - 50.8) < 1e-6);
});

async function connected() {
  const ctl = new GrblController();
  const logs = [];
  ctl.addEventListener('log', (e) => logs.push(e.detail.text));
  await ctl.connect(new SimulatorTransport(), {});
  await until(() => ctl.status.state === 'Alarm');
  return { ctl, logs };
}

test('controller + simulator: unlock, home, zero, jog, stream job', async () => {
  const { ctl, logs } = await connected();
  ctl.send('$H');
  await until(() => ctl.status.state === 'Idle' && Math.abs(ctl.status.mpos.x) < 1e-3, 20000);
  ctl.send('G0 X-100 Y-100 Z-20');
  await wait(300);
  await until(() => ctl.status.state === 'Idle');
  ctl.send('G10 L20 P0 X0 Y0 Z0');
  await until(() => Math.abs(ctl.status.wco.x + 100) < 1e-3);
  ctl.jog({ x: 5 }, 3000);
  await wait(300);
  await until(() => ctl.status.state === 'Idle' && Math.abs(ctl.status.wpos.x - 5) < 1e-3);

  const prog = parseProgram('G90 G21\nG0 X0 Y0 Z2\nG1 Z-1 F2000\n' +
    Array.from({ length: 60 }, (_, i) => `G1 X${(i % 2) * 10} Y${i * 0.5} F5000`).join('\n') + '\nG2 X10 Y30 R5\nG0 Z5\nM5');
  ctl.loadJob(prog.lines, 'test.nc');
  let done = null;
  ctl.addEventListener('job', (e) => { if (e.detail.state === 'done') done = e.detail; });
  let maxBuf = 0;
  ctl.addEventListener('progress', () => { maxBuf = Math.max(maxBuf, ctl.bufferUsed); });
  ctl.startJob();
  await until(() => done, 20000);
  assert.ok(maxBuf <= 127, 'never overflow GRBL RX buffer');
  assert.ok(Math.abs(ctl.status.wpos.x - 10) < 1e-3, `x=${ctl.status.wpos.x}`);
  assert.ok(Math.abs(ctl.status.wpos.y - 30) < 1e-3);
  assert.ok(Math.abs(ctl.status.wpos.z - 5) < 1e-3);
  assert.ok(!logs.some((l) => l.startsWith('error')), logs.filter((l) => l.startsWith('error')).join('\n'));
  await ctl.disconnect();
});

test('errors pause the job, probing reports contact', async () => {
  const { ctl } = await connected();
  ctl.send('$X');
  await until(() => ctl.status.state === 'Idle');
  ctl.loadJob(['G0 X-10', 'G1 X-20', 'G0 X-30'], 'bad.nc'); // G1 with no feed -> error:22
  let paused = null;
  ctl.addEventListener('job', (e) => { if (e.detail.state === 'paused') paused = e.detail; });
  ctl.startJob();
  await until(() => paused);
  assert.match(paused.reason, /error:22/);
  ctl.stopJob();
  await wait(600);
  ctl.send('$X');
  await until(() => ctl.status.state === 'Idle');
  let probe = null;
  ctl.addEventListener('probe', (e) => { probe = e.detail; });
  ctl.send('G91\nG38.2 Z-100 F3000\nG90');
  await until(() => probe, 10000);
  assert.equal(probe.success, true);
  assert.ok(Math.abs(probe.pos.z + 60) < 1e-3);
  await ctl.disconnect();
});
