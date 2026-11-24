// CNCDeck — UI wiring.
import { GrblController, RT } from './grbl.js';
import { BridgeTransport, RawSocketTransport, SimulatorTransport, WebSerialTransport } from './transports.js';
import { parseProgram } from './gcode.js';
import { ToolpathViewer } from './viewer.js';
import { SETTINGS, ALARMS } from './grbl-codes.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---------------------------------------------------------------- preferences
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(`cncdeck.${key}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`cncdeck.${key}`, JSON.stringify(value)); } catch { /* private mode etc. */ }
  },
};

const prefs = Object.assign({
  connType: 'bridge', bridgeUrl: BridgeTransport.defaultUrl(), bridgePort: '', baud: '115200', socketUrl: 'ws://fluidnc.local:81',
  jogStep: 1, jogFeed: 2000, zFeed: 500, jogMode: 'step', safeZ: 5, theme: 'auto', confirmRun: true, keys: true,
  probe: { thick: 15, dist: 25, feed: 100, retract: 5 },
}, store.get('prefs', {}));
const savePrefs = () => store.set('prefs', prefs);

const DEFAULT_MACROS = [
  { name: 'Park (machine Z top)', code: 'G53 G0 Z-1', color: 'blue' },
  { name: 'Go to work zero', code: 'G90 G0 Z5\nG0 X0 Y0', color: 'green' },
  { name: 'Spindle warm-up', code: 'M3 S8000\nG4 P30\nM3 S16000\nG4 P30\nM5', color: 'amber' },
  { name: 'Show offsets', code: '$#', color: '' },
  { name: 'Check mode on/off', code: '$C', color: 'purple' },
  { name: 'Clear G92', code: 'G92.1', color: '' },
];
let macros = store.get('macros', DEFAULT_MACROS);

// ---------------------------------------------------------------- core objects
const ctl = new GrblController();
const viewer = new ToolpathViewer($('#viewer'));
let program = null;       // parsed toolpath
let fileName = '';
let lastAlarm = null;
let wakeLock = null;
const bridge = new BridgeTransport();

// ---------------------------------------------------------------- helpers
function toast(text, kind = 'info', ms = 3500) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

function ask({ title, text = '', input = false, value = '', okText = 'OK', danger = false }) {
  const dlg = $('#askDialog');
  $('#askTitle').textContent = title;
  $('#askText').textContent = text;
  const inp = $('#askInput');
  inp.classList.toggle('hidden', !input);
  inp.value = value;
  const ok = $('#askOk');
  ok.textContent = okText;
  ok.className = `btn ${danger ? 'danger' : 'primary'}`;
  dlg.returnValue = '';
  dlg.showModal();
  if (input) setTimeout(() => { inp.focus(); inp.select(); }, 50);
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      if (dlg.returnValue !== 'ok') resolve(null);
      else resolve(input ? inp.value : true);
    }, { once: true });
  });
}

const fmt = (v) => (Math.abs(v) < 0.0005 ? 0 : v).toFixed(3);
const fmtTime = (ms) => {
  if (!isFinite(ms) || ms < 0) return '--:--';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};
const num = (v, d = 0) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };

function jobRunning() { return !!(ctl.job && ctl.job.running); }
function machineIdle() { return ctl.connected && ['Idle', 'Check'].includes(ctl.status.state) && !jobRunning(); }

// ---------------------------------------------------------------- console
const consoleEl = $('#console');
function log(text, kind = 'recv') {
  const atBottom = consoleEl.scrollHeight - consoleEl.scrollTop - consoleEl.clientHeight < 40;
  const div = document.createElement('div');
  div.className = kind;
  div.textContent = text;
  consoleEl.append(div);
  while (consoleEl.childElementCount > 800) consoleEl.firstElementChild.remove();
  if (atBottom) consoleEl.scrollTop = consoleEl.scrollHeight;
}
const applyVerbose = () => consoleEl.classList.toggle('verbose', $('#consoleVerbose').checked);
const style = document.createElement('style');
style.textContent = '.console:not(.verbose) .ok { display: none; }';
document.head.append(style);
$('#consoleVerbose').addEventListener('change', applyVerbose);
$('#btnClearConsole').addEventListener('click', () => { consoleEl.textContent = ''; });

const history = store.get('history', []);
let histPos = -1;
$('#consoleForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const inp = $('#consoleCmd');
  const cmd = inp.value.trim();
  if (!cmd) return;
  if (!ctl.connected) { toast('Not connected', 'warn'); return; }
  if (jobRunning() && !['?', '!', '~'].includes(cmd)) { toast('A job is running — commands are blocked', 'warn'); return; }
  ctl.send(cmd);
  if (history[0] !== cmd) history.unshift(cmd);
  history.length = Math.min(history.length, 50);
  store.set('history', history);
  histPos = -1;
  inp.value = '';
});
$('#consoleCmd').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' && history.length) { histPos = Math.min(history.length - 1, histPos + 1); e.target.value = history[histPos]; e.preventDefault(); }
  if (e.key === 'ArrowDown') { histPos = Math.max(-1, histPos - 1); e.target.value = histPos < 0 ? '' : history[histPos]; e.preventDefault(); }
});
$$('[data-cmd]').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.cmd === '$$') ctl.requestSettings(false); else ctl.send(b.dataset.cmd);
}));

// ---------------------------------------------------------------- controller events
ctl.addEventListener('log', (e) => log(e.detail.text, e.detail.kind));
ctl.addEventListener('status', (e) => renderStatus(e.detail));
ctl.addEventListener('alarm', (e) => { lastAlarm = e.detail; renderAlarm(); });
ctl.addEventListener('firmware', (e) => { $('#firmwareLabel').textContent = e.detail.text; });
ctl.addEventListener('modal', (e) => {
  const wcs = (e.detail.text.match(/G5[4-9]/) || ['G54'])[0];
  const units = /G20/.test(e.detail.text) ? 'inch' : 'mm';
  $('#wcsLabel').textContent = `Work (${wcs}) · ${units}`;
});
ctl.addEventListener('connection', (e) => {
  const { connected, label, reason } = e.detail;
  document.body.dataset.connected = connected;
  $('#btnConnect').textContent = connected ? 'Disconnect' : 'Connect';
  $('#btnConnect').classList.toggle('primary', !connected);
  $('#connLabel').textContent = connected ? label : 'Not connected';
  log(connected ? `Connected via ${label}` : `Disconnected${reason && reason !== 'Disconnected' ? `: ${reason}` : ''}`, 'sys');
  if (!connected && reason && reason !== 'Disconnected') toast(`Connection lost: ${reason}`, 'error', 6000);
  if (connected) {
    ensureJobLoaded();
    settingsCache.clear();
    setTimeout(() => ctl.connected && ctl.send('$G', { echo: false }), 1200);
  }
  updateEnabled();
});
ctl.addEventListener('progress', (e) => renderProgress(e.detail));
let lastJobState = 'none';
ctl.addEventListener('job', (e) => {
  const { state, reason, elapsed } = e.detail;
  const resumed = state === 'running' && lastJobState === 'paused';
  lastJobState = state;
  document.body.dataset.job = state;
  if (state === 'running') { acquireWakeLock(); log(resumed ? 'Job resumed' : `Job ${fileName} started`, 'sys'); }
  if (state === 'paused' && reason) toast(`Job paused: ${reason}`, 'error', 8000);
  if (state === 'done') { toast(`Job finished in ${fmtTime(elapsed)}`, 'ok', 8000); log(`Job finished in ${fmtTime(elapsed)}`, 'sys'); }
  if (state === 'stopped') { toast('Job stopped', 'warn'); log('Job stopped', 'sys'); }
  if (state === 'aborted') { toast(`Job aborted: ${reason}`, 'error', 8000); log(`Job aborted: ${reason}`, 'sys'); }
  if (['done', 'stopped', 'aborted'].includes(state)) releaseWakeLock();
  if (state === 'done') renderProgress(ctl.jobProgress());
  updateEnabled();
});
ctl.addEventListener('probe', (e) => onProbe(e.detail));
ctl.addEventListener('setting', (e) => { settingsCache.set(e.detail.key, e.detail.value); scheduleSettingsRender(); });

// ---------------------------------------------------------------- status rendering
const droEls = Object.fromEntries(['x', 'y', 'z'].map((a) => [a, $(`.dro-row[data-axis="${a}"] .dro-value`)]));
let lastState = '';
function renderStatus(s) {
  for (const a of ['x', 'y', 'z']) {
    droEls[a].querySelector('.w').textContent = fmt(s.wpos[a]);
    droEls[a].querySelector('.m').textContent = `M ${fmt(s.mpos[a])}`;
  }
  const state = s.state;
  const pill = $('#statePill');
  pill.textContent = s.subState !== null && state === 'Hold' ? `Hold${s.subState === '1' ? '…' : ''}` : state;
  pill.dataset.state = state;
  document.body.dataset.state = state;
  $('#feedNow').textContent = Math.round(s.feed);
  $('#spindleNow').textContent = Math.round(s.spindle);
  $('#pinsNow').textContent = s.pins ? `Pins: ${s.pins}` : '';
  $('#ovFeed').textContent = `${s.ov.feed}%`;
  $('#ovRapid').textContent = `${s.ov.rapid}%`;
  $('#ovSpindle').textContent = `${s.ov.spindle}%`;
  $('#probeLed').classList.toggle('on', s.pins.includes('P'));
  const acc = s.accessories || '';
  $('#spCW').classList.toggle('on', acc.includes('S'));
  $('#spCCW').classList.toggle('on', acc.includes('C'));
  $('#clFlood').classList.toggle('on', acc.includes('F'));
  $('#clMist').classList.toggle('on', acc.includes('M'));
  viewer.setTool(s.wpos);
  if (state !== lastState) {
    lastState = state;
    if (state !== 'Alarm') lastAlarm = null;
    renderAlarm();
    updateEnabled();
  }
  if (jobRunning()) renderProgress(ctl.jobProgress());
}

function renderAlarm() {
  const show = ctl.status.state === 'Alarm';
  $('#alarmBanner').classList.toggle('hidden', !show);
  if (!show) return;
  $('#alarmTitle').textContent = lastAlarm ? `ALARM ${lastAlarm.code}` : 'ALARM — machine locked';
  $('#alarmText').textContent = lastAlarm ? (ALARMS[lastAlarm.code] || '') : 'Run the homing cycle, or unlock if you know the position is safe.';
}

function updateEnabled() {
  const connected = ctl.connected;
  const idle = machineIdle();
  const jogOk = connected && ['Idle', 'Jog', 'Check'].includes(ctl.status.state) && !jobRunning();
  const running = jobRunning();
  for (const el of $$('[data-needs]')) {
    const need = el.dataset.needs;
    let ok = connected;
    if (need === 'idle') ok = idle;
    if (need === 'job-ready') ok = idle && !!program && program.lines.length > 0;
    el.disabled = !ok;
  }
  $$('.jbtn').forEach((b) => { b.disabled = !jogOk; });
  $('#btnJogStop').disabled = !connected;
  $('#btnHome').disabled = !connected || running;
  $('#btnUnlock').disabled = !connected || running;
  $$('.macro').forEach((b) => { b.disabled = !editingMacros && (!connected || running); });
  const paused = (ctl.job && ctl.job.paused) || ctl.status.state === 'Hold';
  $('#btnPause').innerHTML = paused ? '▶ Resume' : '❚❚ Hold';
  $('#btnPause').classList.toggle('go', paused);
  $('#btnPause').classList.toggle('warn', !paused);
  $('#btnOpen').classList.toggle('disabled', running);
  $('#fileInput').disabled = running;
}

// ---------------------------------------------------------------- top bar actions
$('#btnHome').addEventListener('click', () => { ctl.send('$H'); });
$('#alarmHome').addEventListener('click', () => { ctl.send('$H'); });
$('#btnUnlock').addEventListener('click', () => { ctl.send('$X'); });
$('#alarmUnlock').addEventListener('click', () => { ctl.send('$X'); });
$('#btnReset').addEventListener('click', () => { ctl.reset(); log('Soft reset', 'sys'); });

// ---------------------------------------------------------------- DRO
$$('[data-zero]').forEach((b) => b.addEventListener('click', () => {
  ctl.send(`G10 L20 P0 ${b.dataset.zero.toUpperCase()}0`);
}));
$('#btnZeroAll').addEventListener('click', () => ctl.send('G10 L20 P0 X0 Y0 Z0'));
$('#btnZeroXY').addEventListener('click', () => ctl.send('G10 L20 P0 X0 Y0'));

function safeZLines() {
  const safe = num(prefs.safeZ, 5);
  return ctl.status.wpos.z < safe ? [`G21 G90 G0 Z${safe}`] : [];
}
$$('[data-goto]').forEach((b) => b.addEventListener('click', () => {
  const a = b.dataset.goto;
  const lines = a === 'z' ? ['G21 G90 G0 Z0'] : [...safeZLines(), `G21 G90 G0 ${a.toUpperCase()}0`];
  ctl.send(lines.join('\n'));
}));
$('#btnGotoXY').addEventListener('click', () => ctl.send([...safeZLines(), 'G21 G90 G0 X0 Y0'].join('\n')));

$$('[data-set]').forEach((b) => b.addEventListener('click', async () => {
  if (!machineIdle()) return;
  const a = b.dataset.set;
  const v = await ask({ title: `Set work ${a.toUpperCase()}`, text: 'Enter the current position of the tool in work coordinates (mm).', input: true, value: fmt(ctl.status.wpos[a]) });
  if (v === null) return;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) { toast('Not a number', 'error'); return; }
  ctl.send(`G10 L20 P0 ${a.toUpperCase()}${n}`);
}));

// ---------------------------------------------------------------- jogging
function setSeg(container, attr, value) {
  $$(`button`, container).forEach((b) => b.classList.toggle('on', b.dataset[attr] === String(value)));
}
setSeg($('#jogStep'), 'step', prefs.jogStep);
setSeg($('#jogMode'), 'mode', prefs.jogMode);
$('#jogFeed').value = prefs.jogFeed;
$('#jogFeedVal').textContent = prefs.jogFeed;
$('#jogZFeedVal').textContent = prefs.zFeed;
$('#jogStep').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  prefs.jogStep = num(b.dataset.step, 1); setSeg($('#jogStep'), 'step', b.dataset.step); savePrefs();
});
$('#jogMode').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  prefs.jogMode = b.dataset.mode; setSeg($('#jogMode'), 'mode', b.dataset.mode); savePrefs();
});
$('#jogFeed').addEventListener('input', (e) => {
  prefs.jogFeed = num(e.target.value, 2000); $('#jogFeedVal').textContent = prefs.jogFeed; savePrefs();
});

function parseJog(spec) {
  const axes = {};
  for (const part of spec.split(',')) axes[part[1]] = part[0] === '-' ? -1 : 1;
  return axes;
}
function jogFeedFor(axes) { return axes.z && !axes.x && !axes.y ? num(prefs.zFeed, 500) : num(prefs.jogFeed, 2000); }
function maxTravel() {
  const t = Math.max(num(ctl.settings[130], 0), num(ctl.settings[131], 0), num(ctl.settings[132], 0));
  return t > 0 ? t : 1000;
}
let activeJog = null;
function startJog(axes, el) {
  if (prefs.jogMode === 'step') {
    const step = num(prefs.jogStep, 1);
    const move = {};
    for (const [a, d] of Object.entries(axes)) move[a] = d * step;
    ctl.jog(move, jogFeedFor(axes));
  } else {
    activeJog = el || true;
    el?.classList.add('active');
    ctl.jog(axes, jogFeedFor(axes), { continuous: true, maxTravel: maxTravel() });
  }
}
function stopJog() {
  if (!activeJog) return;
  if (activeJog !== true) activeJog.classList.remove('active');
  activeJog = null;
  ctl.jogCancel();
}
$$('.jbtn[data-jog]').forEach((b) => {
  b.addEventListener('pointerdown', (e) => {
    if (b.disabled) return;
    e.preventDefault();
    b.setPointerCapture(e.pointerId);
    startJog(parseJog(b.dataset.jog), b);
  });
  b.addEventListener('pointerup', stopJog);
  b.addEventListener('pointercancel', stopJog);
  b.addEventListener('lostpointercapture', stopJog);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
});
$('#btnJogStop').addEventListener('click', () => { activeJog = activeJog || true; stopJog(); ctl.jogCancel(); });
window.addEventListener('blur', stopJog);
document.addEventListener('visibilitychange', () => { if (document.hidden) stopJog(); else if (jobRunning()) acquireWakeLock(); });

const KEYMAP = { ArrowLeft: '-x', ArrowRight: '+x', ArrowUp: '+y', ArrowDown: '-y', PageUp: '+z', PageDown: '-z' };
document.addEventListener('keydown', (e) => {
  if (!prefs.keys || !KEYMAP[e.key] || e.repeat) return;
  if (e.target.closest('input, textarea, select, dialog')) return;
  e.preventDefault();
  if (!ctl.connected || jobRunning()) return;
  startJog(parseJog(KEYMAP[e.key]), null);
});
document.addEventListener('keyup', (e) => { if (KEYMAP[e.key]) stopJog(); });

// ---------------------------------------------------------------- spindle / coolant / overrides
$('#spindleRpm').value = store.get('rpm', 12000);
$('#spindleRpm').addEventListener('change', (e) => store.set('rpm', num(e.target.value, 0)));
$('#spCW').addEventListener('click', () => ctl.send(`M3 S${num($('#spindleRpm').value, 0)}`));
$('#spCCW').addEventListener('click', () => ctl.send(`M4 S${num($('#spindleRpm').value, 0)}`));
$('#spOff').addEventListener('click', () => { if (jobRunning()) ctl.realtime(RT.SPINDLE_STOP); else ctl.send('M5'); });
$('#clFlood').addEventListener('click', () => { if (jobRunning()) ctl.realtime(RT.FLOOD); else ctl.send('M8'); });
$('#clMist').addEventListener('click', () => { if (jobRunning()) ctl.realtime(RT.MIST); else ctl.send('M7'); });
$('#clOff').addEventListener('click', () => { if (!jobRunning()) ctl.send('M9'); });
$$('[data-rt]').forEach((b) => b.addEventListener('click', () => ctl.realtime(RT[b.dataset.rt])));

// ---------------------------------------------------------------- file / job
async function loadFile(file) {
  if (jobRunning()) { toast('Stop the current job first', 'warn'); return; }
  const text = await file.text();
  const t0 = performance.now();
  program = parseProgram(text, { rapidRate: num(ctl.settings[110], 3000) });
  fileName = file.name;
  viewer.setProgram(program);
  ctl.loadJob(program.lines, fileName);
  const { min, max } = program.bounds;
  const size = `${(max.x - min.x).toFixed(1)} × ${(max.y - min.y).toFixed(1)} × ${(max.z - min.z).toFixed(1)} mm`;
  $('#fileInfo').innerHTML = '';
  const b = document.createElement('b');
  b.textContent = fileName;
  $('#fileInfo').append(b, ` · ${program.lines.length.toLocaleString()} lines · ${size} · est. ${fmtTime(program.stats.seconds * 1000)} · Z ${min.z.toFixed(2)} … ${max.z.toFixed(2)}`);
  renderProgress({ acked: 0, total: program.lines.length, percent: 0, elapsed: 0 });
  $('#btnDemo').classList.add('hidden');
  log(`Loaded ${fileName} (${program.lines.length} lines, parsed in ${Math.round(performance.now() - t0)} ms)`, 'sys');
  updateEnabled();
}

function ensureJobLoaded() {
  if (program && !jobRunning()) ctl.loadJob(program.lines, fileName);
}

$('#btnDemo').addEventListener('click', async () => {
  try {
    const res = await fetch('examples/demo.nc');
    if (!res.ok) throw new Error(res.statusText);
    await loadFile(new File([await res.text()], 'demo.nc'));
  } catch (err) { toast(`Could not load demo: ${err.message}`, 'error'); }
});
$('#fileInput').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) loadFile(f);
  e.target.value = '';
});
const wrap = $('#viewerWrap');
wrap.addEventListener('dragover', (e) => { e.preventDefault(); wrap.classList.add('drag'); });
wrap.addEventListener('dragleave', () => wrap.classList.remove('drag'));
wrap.addEventListener('drop', (e) => {
  e.preventDefault(); wrap.classList.remove('drag');
  const f = e.dataTransfer.files[0];
  if (f) loadFile(f);
});

$('#btnRun').addEventListener('click', async () => {
  if (!program) return;
  if (prefs.confirmRun) {
    const ok = await ask({
      title: `Run ${fileName}?`,
      text: 'Check that work zero is set, the bit is secure, the workpiece is clamped and the path is clear.',
      okText: '▶ Start job',
    });
    if (!ok) return;
  }
  try {
    ensureJobLoaded();
    viewer.setProgress(0);
    ctl.startJob();
  } catch (err) { toast(err.message, 'error'); }
});
$('#btnPause').addEventListener('click', () => {
  const paused = (ctl.job && ctl.job.paused) || ctl.status.state === 'Hold';
  if (paused) ctl.resumeJob(); else ctl.pauseJob();
  setTimeout(updateEnabled, 50);
});
$('#btnStop').addEventListener('click', async () => {
  if (jobRunning()) {
    const ok = await ask({ title: 'Stop job?', text: 'The machine will feed-hold and then reset. The job cannot be resumed.', okText: 'Stop', danger: true });
    if (!ok) return;
    ctl.stopJob();
  } else {
    ctl.realtime(RT.HOLD);
    setTimeout(() => ctl.reset(), 250);
  }
});

function renderProgress(p) {
  if (!p) return;
  $('#progressFill').style.width = `${p.percent.toFixed(1)}%`;
  $('#progressPct').textContent = `${Math.floor(p.percent)}%`;
  $('#progressLines').textContent = `${p.acked.toLocaleString()} / ${p.total.toLocaleString()} lines`;
  let remain = NaN;
  if (p.percent > 3 && p.elapsed > 5000) remain = p.elapsed / p.percent * (100 - p.percent);
  else if (program) remain = program.stats.seconds * 1000 * (1 - p.percent / 100);
  $('#progressTime').textContent = p.elapsed ? `${fmtTime(p.elapsed)} · ${fmtTime(remain)} left` : `est. ${fmtTime(remain)}`;
  viewer.setProgress(p.acked);
}

async function acquireWakeLock() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { /* not allowed */ }
}
function releaseWakeLock() { try { wakeLock?.release(); } catch { /* ignore */ } wakeLock = null; }
window.addEventListener('beforeunload', (e) => { if (jobRunning()) { e.preventDefault(); e.returnValue = ''; } });

// ---------------------------------------------------------------- viewer tools
$$('[data-view]').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.view === 'fit') viewer.fit(); else viewer.view(b.dataset.view);
}));

// ---------------------------------------------------------------- tabs
$('.tab-bar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]'); if (!b) return;
  $$('.tab-bar button').forEach((x) => x.classList.toggle('on', x === b));
  $$('.tab-panel').forEach((p) => p.classList.toggle('on', p.dataset.panel === b.dataset.tab));
  store.set('tab', b.dataset.tab);
  if (b.dataset.tab === 'settings' && ctl.connected && !settingsCache.size) ctl.requestSettings(true);
});
const savedTab = store.get('tab', 'console');
$(`.tab-bar [data-tab="${savedTab}"]`)?.click();

// ---------------------------------------------------------------- macros
let editingMacros = false;
let editingIndex = -1;
function renderMacros() {
  const grid = $('#macroGrid');
  grid.textContent = '';
  grid.classList.toggle('editing', editingMacros);
  macros.forEach((m, i) => {
    const b = document.createElement('button');
    b.className = 'macro';
    b.dataset.color = m.color || '';
    const name = document.createElement('span');
    name.textContent = m.name;
    const code = document.createElement('small');
    code.textContent = m.code.split('\n').join(' · ');
    b.append(name, code);
    b.addEventListener('click', () => {
      if (editingMacros) { openMacro(i); return; }
      if (!ctl.connected) { toast('Not connected', 'warn'); return; }
      if (jobRunning()) { toast('A job is running', 'warn'); return; }
      ctl.send(m.code);
    });
    grid.append(b);
  });
  updateEnabled();
}
function openMacro(i) {
  editingIndex = i;
  const m = macros[i] || { name: '', code: '', color: '' };
  $('#macroDialogTitle').textContent = i < 0 ? 'New macro' : 'Edit macro';
  $('#macroName').value = m.name;
  $('#macroCode').value = m.code;
  $('#macroColor').value = m.color || '';
  $('#macroDelete').classList.toggle('hidden', i < 0);
  $('#macroDialog').showModal();
}
$('#btnAddMacro').addEventListener('click', () => openMacro(-1));
$('#btnEditMacros').addEventListener('click', () => {
  editingMacros = !editingMacros;
  $('#btnEditMacros').textContent = editingMacros ? 'Done' : 'Edit';
  renderMacros();
});
$('#macroCancel').addEventListener('click', () => $('#macroDialog').close());
$('#macroDelete').addEventListener('click', () => {
  if (editingIndex >= 0) macros.splice(editingIndex, 1);
  store.set('macros', macros); $('#macroDialog').close(); renderMacros();
});
$('#macroForm').addEventListener('submit', () => {
  const m = { name: $('#macroName').value.trim() || 'Macro', code: $('#macroCode').value.trim(), color: $('#macroColor').value };
  if (editingIndex >= 0) macros[editingIndex] = m; else macros.push(m);
  store.set('macros', macros);
  renderMacros();
});
$('#btnExportMacros').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(macros, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'cncdeck-macros.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('#importMacros').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data)) throw new Error('Expected a list of macros');
    macros = data.filter((m) => m && typeof m.name === 'string' && typeof m.code === 'string')
      .map((m) => ({ name: m.name, code: m.code, color: typeof m.color === 'string' ? m.color : '' }));
    store.set('macros', macros); renderMacros(); toast(`Imported ${macros.length} macros`, 'ok');
  } catch (err) { toast(`Import failed: ${err.message}`, 'error'); }
  e.target.value = '';
});

// ---------------------------------------------------------------- probing
const probeFields = { thick: '#prThick', dist: '#prDist', feed: '#prFeed', retract: '#prRetract' };
for (const [k, sel] of Object.entries(probeFields)) {
  $(sel).value = prefs.probe[k];
  $(sel).addEventListener('change', (e) => { prefs.probe[k] = num(e.target.value, prefs.probe[k]); savePrefs(); });
}
let probing = false;
$('#btnProbeZ').addEventListener('click', async () => {
  const p = prefs.probe;
  const ok = await ask({ title: 'Probe Z?', text: `Plate (${p.thick} mm) under the bit and clip attached? Z will move down up to ${p.dist} mm at ${p.feed} mm/min.`, okText: 'Probe' });
  if (!ok) return;
  probing = true;
  $('#probeResult').textContent = 'Probing…';
  ctl.send(`G21 G91\nG38.2 Z-${Math.abs(num(p.dist, 25))} F${num(p.feed, 100)}\nG90`);
});
function onProbe({ pos, success }) {
  if (!probing) return;
  probing = false;
  const p = prefs.probe;
  if (!success) { $('#probeResult').textContent = 'Probe failed — no contact.'; return; }
  ctl.send(`G10 L20 P0 Z${num(p.thick, 0)}\nG21 G91 G0 Z${Math.abs(num(p.retract, 5))}\nG90`);
  $('#probeResult').textContent = `Contact at machine Z ${pos.z.toFixed(3)}. Work Z set to ${num(p.thick, 0)} mm at contact, retracted ${p.retract} mm.`;
  toast('Z zero set from probe', 'ok');
}

// ---------------------------------------------------------------- GRBL settings editor
const settingsCache = new Map();
let settingsTimer = null;
function scheduleSettingsRender() { clearTimeout(settingsTimer); settingsTimer = setTimeout(renderSettings, 150); }
function renderSettings() {
  const table = $('#settingsTable');
  table.textContent = '';
  const keys = [...settingsCache.keys()].sort((a, b) => a - b);
  for (const k of keys) {
    const row = document.createElement('div');
    row.className = 'setting';
    const code = document.createElement('code');
    code.textContent = `$${k}`;
    const desc = document.createElement('div');
    desc.className = 'desc';
    const [name, unit] = SETTINGS[k] || [`Setting ${k}`, ''];
    desc.textContent = name;
    const small = document.createElement('small');
    small.textContent = unit;
    desc.append(small);
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.inputMode = 'decimal';
    inp.value = settingsCache.get(k);
    inp.addEventListener('input', () => inp.classList.toggle('changed', inp.value !== settingsCache.get(k)));
    inp.addEventListener('change', async () => {
      const v = inp.value.trim();
      if (v === settingsCache.get(k)) return;
      if (!machineIdle() && ctl.status.state !== 'Alarm') { toast('Machine must be idle to change settings', 'warn'); inp.value = settingsCache.get(k); return; }
      const ok = await ask({ title: `Change $${k}?`, text: `${name}: ${settingsCache.get(k)} → ${v}` });
      if (!ok) { inp.value = settingsCache.get(k); inp.classList.remove('changed'); return; }
      ctl.send(`$${k}=${v}`);
      setTimeout(() => ctl.requestSettings(true), 400);
    });
    row.append(code, desc, inp);
    table.append(row);
  }
  if (!keys.length) table.innerHTML = '<p class="muted small">No settings received yet.</p>';
}
$('#btnReadSettings').addEventListener('click', () => { settingsCache.clear(); ctl.requestSettings(true); });

// ---------------------------------------------------------------- app settings
function applyTheme() {
  if (prefs.theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = prefs.theme;
  viewer.invalidate();
}
$('#setSafeZ').value = prefs.safeZ;
$('#setZFeed').value = prefs.zFeed;
$('#setTheme').value = prefs.theme;
$('#setConfirmRun').checked = prefs.confirmRun;
$('#setKeys').checked = prefs.keys;
$('#setSafeZ').addEventListener('change', (e) => { prefs.safeZ = num(e.target.value, 5); savePrefs(); });
$('#setZFeed').addEventListener('change', (e) => { prefs.zFeed = num(e.target.value, 500); $('#jogZFeedVal').textContent = prefs.zFeed; savePrefs(); });
$('#setTheme').addEventListener('change', (e) => { prefs.theme = e.target.value; savePrefs(); applyTheme(); });
$('#setConfirmRun').addEventListener('change', (e) => { prefs.confirmRun = e.target.checked; savePrefs(); });
$('#setKeys').addEventListener('change', (e) => { prefs.keys = e.target.checked; savePrefs(); });
window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => viewer.invalidate());
applyTheme();

// ---------------------------------------------------------------- connect dialog
const connDlg = $('#connectDialog');
function setConnType(type) {
  prefs.connType = type;
  setSeg($('#connType'), 'type', type);
  $$('.conn-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== type));
  $('.baud-row').classList.toggle('hidden', type === 'socket' || type === 'sim');
  $('#connectErr').textContent = '';
  if (type === 'serial' && !WebSerialTransport.supported) {
    $('#serialSupport').innerHTML = 'Web Serial is <b>not available</b> in this browser. Use Chrome or Edge on a computer, or the <b>Bridge</b> option (works on iPad).';
  }
  if (type === 'bridge' && $('#bridgePort').options.length <= 1) refreshPorts();
}
$('#connType').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setConnType(b.dataset.type); });
$('#bridgeUrl').value = prefs.bridgeUrl;
$('#socketUrl').value = prefs.socketUrl;
$('#baudRate').value = prefs.baud;

async function refreshPorts() {
  const sel = $('#bridgePort');
  $('#connectErr').textContent = '';
  sel.innerHTML = '<option value="">Searching…</option>';
  try {
    const ports = await bridge.listPorts($('#bridgeUrl').value.trim());
    sel.textContent = '';
    if (!ports.length) sel.innerHTML = '<option value="">No serial ports found</option>';
    for (const p of ports) {
      const o = document.createElement('option');
      o.value = p.path;
      o.textContent = p.manufacturer ? `${p.path} — ${p.manufacturer}` : p.path;
      sel.append(o);
    }
    if (ports.some((p) => p.path === prefs.bridgePort)) sel.value = prefs.bridgePort;
  } catch (err) {
    sel.innerHTML = '<option value="">— not reachable —</option>';
    $('#connectErr').textContent = err.message;
  }
}
$('#btnRefreshPorts').addEventListener('click', refreshPorts);

$('#btnConnect').addEventListener('click', async () => {
  if (ctl.connected) {
    if (jobRunning()) {
      const ok = await ask({ title: 'Disconnect during a job?', text: 'Streaming will stop and the machine will halt once its buffer runs out.', okText: 'Disconnect', danger: true });
      if (!ok) return;
    }
    await ctl.disconnect();
    return;
  }
  setConnType(prefs.connType);
  connDlg.showModal();
});
$('#btnConnCancel').addEventListener('click', () => connDlg.close());
$('#btnConnGo').addEventListener('click', async () => {
  const type = prefs.connType;
  const baudRate = num($('#baudRate').value, 115200);
  prefs.baud = String(baudRate);
  $('#connectErr').textContent = '';
  const go = $('#btnConnGo');
  go.disabled = true; go.textContent = 'Connecting…';
  try {
    if (type === 'bridge') {
      const url = $('#bridgeUrl').value.trim();
      const path = $('#bridgePort').value;
      if (!path) throw new Error('Pick a serial port (tap Refresh).');
      prefs.bridgeUrl = url; prefs.bridgePort = path;
      try {
        await ctl.connect(bridge, { url, path, baudRate });
      } catch (err) {
        if (err.code !== 'IN_USE') throw err;
        const ok = await ask({ title: 'Port in use', text: `${path} is being used by another browser. Take over the connection?`, okText: 'Take over', danger: true });
        if (!ok) throw new Error('Port is in use by another client');
        await ctl.connect(bridge, { url, path, baudRate, force: true });
      }
    } else if (type === 'serial') {
      await ctl.connect(new WebSerialTransport(), { baudRate });
    } else if (type === 'socket') {
      const url = $('#socketUrl').value.trim();
      prefs.socketUrl = url;
      await ctl.connect(new RawSocketTransport(), { url });
    } else {
      await ctl.connect(new SimulatorTransport(), {});
    }
    savePrefs();
    connDlg.close();
  } catch (err) {
    $('#connectErr').textContent = err.message || String(err);
  } finally {
    go.disabled = false; go.textContent = 'Connect';
  }
});

// ---------------------------------------------------------------- boot
renderMacros();
updateEnabled();
log('CNCDeck ready. Tap Connect to choose Bridge, USB, Network or Simulator.', 'sys');
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
// Expose for debugging from the browser console.
window.cncdeck = { ctl, viewer, get program() { return program; } };
