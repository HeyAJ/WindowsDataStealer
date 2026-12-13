import { Line, fmtNum, NUM_RE } from './line.js';
import { Machine } from './machine.js';
import { sound, buzz } from './sound.js';
import { buildPrintout, decodePreview, encodePreview, copyCanvas, fmtSize, clock } from './printout.js';

const $ = (id) => document.getElementById(id);
const ui = {
  myNum: $('myNum'), netDot: $('netDot'), qrBtn: $('qrBtn'), linkBtn: $('linkBtn'), soundBtn: $('soundBtn'),
  dialForm: $('dialForm'), dialIn: $('dialIn'), dialBtn: $('dialBtn'),
  book: $('book'), chips: $('chips'), editBook: $('editBook'),
  lineRow: $('lineRow'), lineNum: $('lineNum'), pathBadge: $('pathBadge'), hangBtn: $('hangBtn'),
  status: $('status'), feedBtn: $('feedBtn'), fileIn: $('fileIn'), out: $('out'), tapNote: $('tapNote'),
  paperActions: $('paperActions'), openBtn: $('openBtn'), saveBtn: $('saveBtn'), shareBtn: $('shareBtn'), tearBtn: $('tearBtn'),
  busyActions: $('busyActions'), cancelTxBtn: $('cancelTxBtn'), cancelRxBtn: $('cancelRxBtn'),
  report: $('report'), log: $('log'),
  toast: $('toast'), toastTxt: $('toastTxt'), toastBtn: $('toastBtn'), toastClose: $('toastClose'),
  qrDlg: $('qrDlg'), qrBox: $('qrBox'), qrNum: $('qrNum'),
  ringDlg: $('ringDlg'), ringFrom: $('ringFrom'), acceptBtn: $('acceptBtn'), declineBtn: $('declineBtn'),
  tabDlg: $('tabDlg'), useHereBtn: $('useHereBtn'),
};

const line = new Line();
const machine = new Machine();
window.pocketFax = line; // handy in the console; also used by the end-to-end tests
let onPaper = null;            // the received file whose print-out is hanging from the slot
let printChain = Promise.resolve();
let intakeRunning = false;
let ringTimer = 0;
let printing = '';             // name of the page on the printer, for the LCD
let editing = false;

// Files the browser may show inline. Anything else (HTML, SVG…) is only ever downloaded,
// so a stranger can't run a web page inside this app's origin.
const INLINE_OK = /^(application\/pdf|image\/(png|jpeg|gif|webp|avif|bmp)|text\/plain)$/;
const PATH_LABEL = { direct: 'direct', turn: 'direct (TURN)', relay: 'encrypted relay' };

// ---------- small helpers ----------

function say(text, kind = '') {
  ui.status.textContent = text;
  ui.status.className = `status ${kind}`;
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function blankCanvas() {
  const c = document.createElement('canvas');
  c.width = 384;
  c.height = 300;
  return c;
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

const link = (withToken) => `${location.origin}${location.pathname}#call=${line.num}${withToken ? `&k=${line.token}` : ''}`;

function fmtRate(bps) {
  if (!bps || !Number.isFinite(bps)) return '';
  return bps >= 1e6 ? `${(bps / 1e6).toFixed(bps >= 1e7 ? 0 : 1)} MB/S` : `${Math.max(1, Math.round(bps / 1e3))} KB/S`;
}
function fmtEta(sec) {
  if (!Number.isFinite(sec) || sec < 0 || sec > 359_999) return '';
  const s = Math.ceil(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
}

// Transfer speed, smoothed, for the LCD.
const meter = {
  key: null, t: 0, b: 0, rate: 0,
  sample(key, bytes) {
    const now = performance.now();
    if (key !== this.key) { Object.assign(this, { key, t: now, b: bytes, rate: 0 }); return; }
    const dt = now - this.t;
    if (dt < 500) return;
    const inst = ((bytes - this.b) / dt) * 1000;
    this.rate = this.rate ? this.rate * 0.6 + inst * 0.4 : inst;
    this.t = now;
    this.b = bytes;
  },
};

// ---------- the line card ----------

function render() {
  const s = line.state;
  const connected = s === 'connected';
  const calling = s === 'calling' || s === 'waiting';
  ui.myNum.textContent = line.num ? fmtNum(line.num) : '··· ···';
  ui.netDot.className = `net-dot ${line.online ? 'on' : s === 'connecting' ? '' : 'off'}`;
  ui.dialForm.hidden = connected;
  ui.lineRow.hidden = !connected;
  ui.lineNum.textContent = fmtNum(line.remote);
  const path = line.path;
  ui.pathBadge.textContent = PATH_LABEL[path] || 'connecting…';
  ui.pathBadge.className = `path ${path}`;
  ui.dialBtn.textContent = calling ? 'Cancel' : 'Dial';
  ui.dialBtn.disabled = calling ? false : !(s === 'idle' && line.online);
  ui.dialIn.disabled = calling || s === 'ringing';
  ui.qrBtn.disabled = ui.linkBtn.disabled = !line.num || !line.online;
  renderBook();
  machine.led(s === 'ringing' ? 'ring' : connected || calling ? 'on' : line.online || s === 'connecting' ? 'off' : 'err');
  lcdTick();
}

// "Stop" buttons under the machine, for whichever direction is busy.
function renderBusy() {
  const tx = line.tx || line.outbox[0];
  ui.cancelTxBtn.hidden = !tx;
  ui.cancelTxBtn.textContent = line.tx ? 'Stop sending' : 'Take page out';
  ui.cancelRxBtn.hidden = !line.rx;
  ui.busyActions.hidden = ui.cancelTxBtn.hidden && ui.cancelRxBtn.hidden;
}

function lcdTick() {
  renderBusy();
  const s = line.state;
  const who = fmtNum(line.remote);
  const queued = line.outbox.length;
  const { rx, tx } = line;
  const speed = (key, done, total) => {
    meter.sample(key, done);
    const rate = fmtRate(meter.rate);
    const eta = meter.rate > 0 ? fmtEta((total - done) / meter.rate) : '';
    return rate ? `${rate}${eta ? ` ${eta}` : ''}` : '';
  };
  if (rx && s === 'connected') {
    const p = Math.floor((rx.got / Math.max(1, rx.total)) * 100);
    machine.lcd(`RECEIVING ${p}%`, speed(rx, rx.got, rx.total) || rx.name);
  } else if (tx && s === 'connected' && tx.started) {
    const p = Math.floor((tx.acked / Math.max(1, tx.total)) * 100);
    machine.lcd(`SENDING ${p}%`, speed(tx, tx.acked, tx.total) || tx.file.name);
  } else if (machine.moving.rx && printing) machine.lcd('PRINTING…', printing);
  else if (s === 'connecting') machine.lcd('PLEASE WAIT', 'CONNECTING…');
  else if (s === 'replaced') machine.lcd('IN ANOTHER TAB', '');
  else if (s === 'calling') machine.lcd(line.ringing ? 'RINGING…' : 'DIALING', who);
  else if (s === 'waiting') machine.lcd('WAITING FOR', who);
  else if (s === 'ringing') machine.lcd('INCOMING CALL', `FROM ${who}`);
  else if (s === 'connected') machine.lcd('ON LINE', line.path ? who : 'CONNECTING…');
  else if (!line.online) machine.lcd('NO DIAL TONE', 'RECONNECTING…');
  else if (queued) machine.lcd(`${queued} DOC${queued > 1 ? 'S' : ''} LOADED`, 'DIAL A NUMBER');
  else machine.lcd('READY', `NO. ${fmtNum(line.num)}`);
}
setInterval(lcdTick, 200);

// Digits only, shown as "123 456".
ui.dialIn.addEventListener('input', () => {
  const d = ui.dialIn.value.replace(/\D/g, '').slice(0, 6);
  const v = d.length > 3 ? `${d.slice(0, 3)} ${d.slice(3)}` : d;
  if (v !== ui.dialIn.value) ui.dialIn.value = v;
});

ui.dialForm.addEventListener('submit', (e) => {
  e.preventDefault();
  sound.unlock();
  if (line.state === 'calling' || line.state === 'waiting') { line.hangup(); return; }
  placeCall(ui.dialIn.value);
});

function placeCall(raw, token = '') {
  const num = String(raw).replace(/\D/g, '');
  if (line.dial(num, token)) {
    ui.dialIn.value = fmtNum(num);
    machine.dial(num);
    say(`Calling ${fmtNum(num)}…`);
  }
}

ui.hangBtn.addEventListener('click', () => line.hangup());

ui.soundBtn.addEventListener('click', () => {
  sound.muted = !sound.muted;
  ui.soundBtn.setAttribute('aria-pressed', String(!sound.muted));
  if (!sound.muted) sound.done();
});
ui.soundBtn.setAttribute('aria-pressed', String(!sound.muted));

// Share: a plain link that rings you (no auto-answer token, so it's safe to post anywhere).
ui.linkBtn.addEventListener('click', async () => {
  const url = link(false);
  const text = `Fax me on Pocket Fax: ${fmtNum(line.num)}`;
  if (navigator.share) {
    try { await navigator.share({ title: 'Pocket Fax', text, url }); return; } catch (err) { if (err?.name === 'AbortError') return; }
  }
  say(await copyText(`${text} ${url}`) ? 'Link copied. Send it to the other phone.' : url);
});

// QR code: carries a one-time token, so the scan connects without you tapping Answer.
let qrLib = null;
function loadQr() {
  qrLib ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'vendor/qrcode.js';
    s.onload = () => resolve(window.qrcode);
    s.onerror = () => { qrLib = null; reject(new Error('QR code library failed to load')); };
    document.head.append(s);
  });
  return qrLib;
}
async function drawQr() {
  try {
    const qrcode = await loadQr();
    const qr = qrcode(0, 'M');
    qr.addData(link(true));
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `-3 -3 ${n + 6} ${n + 6}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code that calls this phone');
    svg.setAttribute('shape-rendering', 'crispEdges');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', '#1c1b19');
    svg.append(path);
    ui.qrBox.replaceChildren(svg);
  } catch {
    ui.qrBox.replaceChildren(el('p', '', 'Couldn’t draw the QR code. Use Share instead.'));
  }
}
ui.qrBtn.addEventListener('click', () => {
  ui.qrNum.textContent = fmtNum(line.num);
  ui.qrBox.replaceChildren();
  drawQr();
  ui.qrDlg.showModal();
});
line.addEventListener('token', () => { if (ui.qrDlg.open) drawQr(); });

// ---------- fax book ----------

let bookKey = '';
function renderBook() {
  const list = line.book.filter((e) => e.n !== line.num);
  const canCall = line.state === 'idle' && line.online;
  if (!list.length) editing = false;
  const key = JSON.stringify([list.map((e) => [e.n, line.isOnline(e.n)]), canCall, editing, line.state === 'connected']);
  if (key === bookKey) return;
  bookKey = key;
  ui.book.hidden = !list.length || line.state === 'connected';
  ui.chips.classList.toggle('editing', editing);
  ui.editBook.textContent = editing ? 'Done' : 'Edit';
  ui.editBook.setAttribute('aria-pressed', String(editing));
  ui.chips.replaceChildren(...list.map(({ n }) => {
    const on = line.isOnline(n);
    const b = el('button', `chip${on ? ' on' : ''}`);
    b.type = 'button';
    b.dataset.num = n;
    b.disabled = !editing && !canCall;
    b.append(el('span', 'pres'), fmtNum(n), el('span', 'x', '×'));
    b.setAttribute('aria-label', editing ? `Remove ${fmtNum(n)}` : `Call ${fmtNum(n)}${on ? ', online now' : ''}`);
    b.addEventListener('click', () => {
      sound.unlock();
      if (editing) { line.forget(n); return; }
      placeCall(n);
    });
    return b;
  }));
}
ui.editBook.addEventListener('click', () => { editing = !editing; renderBook(); });
line.addEventListener('presence', () => renderBook());

// Someone in your fax book just opened Pocket Fax.
let toastTimer = 0;
let toastNum = '';
function showToast(text, num) {
  toastNum = num;
  ui.toastTxt.textContent = text;
  ui.toastBtn.hidden = !num || line.state !== 'idle';
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 9000);
}
function hideToast() { ui.toast.hidden = true; toastNum = ''; }
ui.toastClose.addEventListener('click', hideToast);
ui.toastBtn.addEventListener('click', () => { const n = toastNum; hideToast(); sound.unlock(); if (n) placeCall(n); });

const baseTitle = document.title;
function flagTitle(text) {
  if (document.hidden) document.title = `● ${text}`;
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = baseTitle; });

line.addEventListener('arrived', ({ detail: { num } }) => {
  showToast(`${fmtNum(num)} is online`, num);
  flagTitle(`${fmtNum(num)} is online`);
  sound.online();
  buzz([40, 60, 40]);
});
line.addEventListener('came-online', ({ detail: { num } }) => {
  say(`${fmtNum(num)} just came online. Calling…`, 'ok');
  flagTitle(`${fmtNum(num)} is online`);
  sound.online();
  buzz([40, 60, 40]);
  machine.dial(num);
});

// ---------- calls ----------

line.addEventListener('ring', ({ detail }) => {
  ui.ringFrom.textContent = fmtNum(detail.from);
  if (!ui.ringDlg.open) ui.ringDlg.showModal();
  hideToast();
  flagTitle(`Call from ${fmtNum(detail.from)}`);
  const ring = () => { sound.ring(); buzz([300, 200, 300]); };
  ring();
  clearInterval(ringTimer);
  ringTimer = setInterval(ring, 3000);
});
function stopRinging() {
  clearInterval(ringTimer);
  if (ui.ringDlg.open) ui.ringDlg.close();
}
line.addEventListener('ring-stop', stopRinging);
ui.acceptBtn.addEventListener('click', () => { sound.unlock(); line.answer(); });
ui.declineBtn.addEventListener('click', () => line.decline());
ui.ringDlg.addEventListener('cancel', (e) => { e.preventDefault(); line.decline(); });

line.addEventListener('state', () => {
  if (line.state !== 'ringing') stopRinging();
  render();
});
line.addEventListener('path', () => render());
line.addEventListener('notice', ({ detail }) => say(detail.text, detail.kind));

line.addEventListener('ready', ({ detail }) => {
  if (detail.renewed) say(`You have a new fax number: ${fmtNum(detail.num)}.`, 'err');
  render();
});

line.addEventListener('connected', ({ detail }) => {
  sound.handshake();
  keepAwake(true);
  hideToast();
  const loaded = line.outbox.length;
  say(loaded ? `Connected to ${fmtNum(detail.remote)}. Sending…` : `Connected to ${fmtNum(detail.remote)}. Feed a PDF or photo into the machine.`, 'ok');
  render();
  runIntake();
});

line.addEventListener('ended', ({ detail }) => {
  keepAwake(false);
  if (detail.message) say(detail.message, detail.error ? 'err' : '');
  if (detail.error) sound.error();
  render();
});

line.net.addEventListener('down', ({ detail }) => {
  if (detail.stopped) return; // another tab took the number: the dialog explains
  if (line.state === 'connected') {
    say(line.path ? 'Switchboard dropped. Still connected directly.' : 'Connection dropped. Reconnecting…', line.path ? '' : 'err');
  } else if (line.state !== 'replaced') say('Lost the switchboard. Reconnecting…', 'err');
  render();
});
line.net.addEventListener('ready', () => {
  if (ui.status.classList.contains('err') && /Reconnecting|dropped/.test(ui.status.textContent)) say('Back online.', 'ok');
});

line.addEventListener('replaced', () => {
  stopRinging();
  if (!ui.tabDlg.open) ui.tabDlg.showModal();
  render();
});
ui.useHereBtn.addEventListener('click', () => { ui.tabDlg.close(); line.takeOver(); });
ui.tabDlg.addEventListener('cancel', (e) => e.preventDefault());

line.addEventListener('queue', () => { render(); runIntake(); });

// ---------- sending ----------

ui.feedBtn.addEventListener('click', () => { sound.unlock(); ui.fileIn.click(); });
ui.fileIn.addEventListener('change', () => {
  load([...ui.fileIn.files]);
  ui.fileIn.value = '';
});
addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
addEventListener('drop', (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  load([...e.dataTransfer.files]);
});

function load(files) {
  if (!files.length) return;
  for (const file of files) {
    // Each page gets its print-out drawn once: a canvas for this machine's intake,
    // and a PNG of the same image for the other phone's printer.
    const art = buildPrintout(file, { from: line.num }).then(async ({ canvas, pages }) => ({ canvas, pages, blob: await encodePreview(canvas) }));
    art.catch(() => {});
    line.enqueue(file, art);
  }
  if (line.state !== 'connected') {
    say(`${files.length > 1 ? `${files.length} files` : 'Page'} loaded. Now dial their fax number.`);
    if (line.state === 'idle') ui.dialIn.focus({ preventScroll: true });
  }
  $('intake').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// The intake shows the page being sent (or the next one waiting), one at a time.
async function runIntake() {
  if (intakeRunning) return;
  intakeRunning = true;
  try {
    for (;;) {
      const job = line.tx || line.outbox[0];
      if (!job) break;
      const art = await Promise.resolve(job.preview).catch(() => null);
      if (job.status === 'failed') { await new Promise((r) => setTimeout(r, 100)); continue; }
      const canvas = art ? copyCanvas(art.canvas) : blankCanvas();
      const feed = machine.feed(canvas, () => (job.status === 'done' ? 1 : job.status === 'failed' ? -1 : Math.min(0.995, job.acked / Math.max(1, job.total))));
      await feed.done;
    }
  } finally {
    intakeRunning = false;
  }
  render();
}

ui.cancelTxBtn.addEventListener('click', () => line.cancelTx(line.tx || line.outbox[0]));
ui.cancelRxBtn.addEventListener('click', () => line.cancelRx());

line.addEventListener('tx-start', ({ detail: { job } }) => {
  renderBusy();
  say(`Sending ${job.file.name}…`);
  runIntake();
});
line.addEventListener('tx-done', ({ detail: { job } }) => {
  renderBusy();
  sound.done();
  say(`Sent ${job.file.name} to ${fmtNum(line.remote)}${job.verified ? ' · checksum OK' : ''}.`, 'ok');
  logRow({ dir: 'tx', name: job.file.name, size: job.file.size, who: line.remote, note: job.verified ? 'OK · VERIFIED' : 'OK', seconds: job.seconds, via: job.via });
});
line.addEventListener('tx-fail', ({ detail: { job, message, cancelled } }) => {
  renderBusy();
  say(`${job.file.name}: ${message}`, cancelled ? '' : 'err');
  logRow({
    dir: 'tx', name: job.file.name, size: job.file.size, who: line.remote,
    note: cancelled ? 'CANCELLED' : 'FAILED', bad: true,
    retry: () => load([job.file]),
  });
});

// ---------- receiving ----------

line.addEventListener('rx-start', ({ detail: { rx } }) => {
  renderBusy();
  say(`Incoming: ${rx.name} (${fmtSize(rx.size)})`);
  buzz(30);
  const box = $('machine').getBoundingClientRect();
  if (box.top < 0 || box.bottom > innerHeight * 0.6) $('machine').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

line.addEventListener('rx-preview', ({ detail: { rx, blob } }) => {
  rx.art = decodePreview(blob).then((c) => c || buildPrintout({ name: rx.name, size: rx.size, type: rx.type }, { from: rx.from }).then((r) => r.canvas));
  printChain = printChain.then(() => printOne(rx)).catch(() => {});
});

async function printOne(rx) {
  if (rx.failed) return;
  if (machine.printed) { hidePaperUI(); await machine.tear(); }
  const canvas = await rx.art.catch(() => blankCanvas());
  printing = rx.name;
  const job = machine.print(canvas, () => (rx.failed ? -1 : rx.complete ? 1 : Math.min(0.995, rx.got / Math.max(1, rx.total))));
  rx.setTail = job.setTail;
  if (rx.complete) job.setTail(rx.tail);
  const ok = await job.done;
  printing = '';
  if (!ok) { await machine.tear(); return; }
  onPaper = rx.entry;
  showPaperUI();
}

line.addEventListener('rx-done', ({ detail: { rx, file, verified } }) => {
  renderBusy();
  rx.tail = `RX OK ${clock()}${verified ? ' ✓' : ''}`;
  rx.setTail?.(rx.tail);
  rx.entry = entryFor(file);
  sound.done();
  buzz([20, 60, 20]);
  say(`Received ${file.name}${verified ? ' · checksum OK' : ''}.`, 'ok');
  logRow({ dir: 'rx', name: file.name, size: file.size, who: rx.from, note: verified ? 'OK · VERIFIED' : 'OK', entry: rx.entry, seconds: rx.seconds, via: rx.via });
});

line.addEventListener('rx-fail', ({ detail: { rx, message, cancelled } }) => {
  renderBusy();
  say(`${rx.name}: ${message}`, cancelled ? '' : 'err');
  logRow({ dir: 'rx', name: rx.name, size: rx.size, who: rx.from, note: cancelled ? 'CANCELLED' : 'FAILED', bad: true });
});

function entryFor(file) {
  const inline = INLINE_OK.test(file.type);
  const url = URL.createObjectURL(inline ? file : new Blob([file], { type: 'application/octet-stream' }));
  return { file, url, inline };
}

function openEntry(entry) {
  if (!entry.inline) { saveEntry(entry); return; }
  const a = document.createElement('a');
  a.href = entry.url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.click();
}

function saveEntry(entry) {
  const a = document.createElement('a');
  a.href = entry.url;
  a.download = entry.file.name || 'fax';
  document.body.append(a);
  a.click();
  a.remove();
}

function canShare(entry) {
  try { return !!navigator.canShare?.({ files: [entry.file] }); } catch { return false; }
}

async function shareEntry(entry) {
  try {
    await navigator.share({ files: [entry.file], title: entry.file.name });
  } catch (err) {
    if (err?.name !== 'AbortError') say('Sharing didn’t work here. Use Save instead.', 'err');
  }
}

function showPaperUI() {
  if (!onPaper) return;
  ui.paperActions.hidden = false;
  ui.shareBtn.hidden = !canShare(onPaper);
  ui.openBtn.textContent = onPaper.inline ? 'Open' : 'Download';
  ui.saveBtn.hidden = !onPaper.inline;
  ui.tapNote.hidden = false;
}
function hidePaperUI() {
  ui.paperActions.hidden = true;
  ui.tapNote.hidden = true;
  onPaper = null;
}

ui.openBtn.addEventListener('click', () => onPaper && openEntry(onPaper));
ui.saveBtn.addEventListener('click', () => onPaper && saveEntry(onPaper));
ui.shareBtn.addEventListener('click', () => onPaper && shareEntry(onPaper));
ui.out.addEventListener('click', () => { if (onPaper && machine.printed) openEntry(onPaper); });
ui.out.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && onPaper && machine.printed) { e.preventDefault(); openEntry(onPaper); }
});
ui.tearBtn.addEventListener('click', async () => {
  sound.unlock();
  hidePaperUI();
  printChain = printChain.then(() => machine.tear());
});

// ---------- activity report ----------

function logRow({ dir, name, size, who, note, seconds = 0, via = '', bad = false, entry = null, retry = null }) {
  const li = el('li', bad ? 'bad' : '');
  const took = seconds >= 0.1 ? ` · ${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s` : '';
  const how = via ? ` · ${PATH_LABEL[via]}` : '';
  li.append(
    el('span', 'dir', dir === 'rx' ? 'RX' : 'TX'),
    el('span', 'name', name),
    el('span', 'time', clock()),
    el('span', 'meta', `${fmtSize(size)} · ${dir === 'rx' ? 'from' : 'to'} ${fmtNum(who) || '—'}${took}${how} · ${note}`),
  );
  const acts = el('span', 'acts');
  if (entry) {
    const open = el('button', 'main', entry.inline ? 'Open' : 'Download');
    open.type = 'button';
    open.addEventListener('click', () => openEntry(entry));
    acts.append(open);
    if (entry.inline) {
      const save = el('button', '', 'Save');
      save.type = 'button';
      save.addEventListener('click', () => saveEntry(entry));
      acts.append(save);
    }
    if (canShare(entry)) {
      const share = el('button', '', 'Share');
      share.type = 'button';
      share.addEventListener('click', () => shareEntry(entry));
      acts.append(share);
    }
  }
  if (retry) {
    const again = el('button', '', 'Send again');
    again.type = 'button';
    again.addEventListener('click', () => { again.disabled = true; retry(); });
    acts.append(again);
  }
  if (acts.childNodes.length) li.append(acts);
  ui.log.prepend(li);
  ui.report.hidden = false;
}

// ---------- keep the screen on during a call ----------

let wake = null;
let wantAwake = false;
async function keepAwake(on) {
  wantAwake = on;
  try {
    if (on && !wake && navigator.wakeLock && !document.hidden) {
      wake = await navigator.wakeLock.request('screen');
      wake.addEventListener('release', () => { wake = null; });
    } else if (!on && wake) {
      const w = wake;
      wake = null;
      await w.release();
    }
  } catch { /* not allowed here; fine */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && wantAwake) keepAwake(true); });
addEventListener('pointerdown', () => sound.unlock(), { once: true, capture: true });

// ---------- links: …/#call=482913 (rings) or …/#call=482913&k=<token> (from a QR code) ----------

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const num = (p.get('call') || '').replace(/\D/g, '');
  const k = (p.get('k') || '').replace(/[^a-f0-9]/g, '').slice(0, 32);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  return NUM_RE.test(num) ? { num, k } : null;
}

let invite = readHash();
function useInvite() {
  if (!invite || !line.online || line.state !== 'idle') return;
  const { num, k } = invite;
  invite = null;
  if (num === line.num) return;
  placeCall(num, k);
}
line.addEventListener('ready', useInvite);
addEventListener('hashchange', () => {
  const next = readHash();
  if (!next) return;
  if (line.state !== 'idle') { say('Hang up first, then open the link again.', 'err'); return; }
  invite = next;
  useInvite();
});

// ---------- start ----------

render();
say('Connecting…');
line.addEventListener('ready', () => {
  if (line.state === 'idle' && /^Connecting/.test(ui.status.textContent)) say('Share your fax number, or dial theirs.');
}, { once: true });
line.start();
