import { Line, fmtId } from './link.js';
import { normId, isValidId, idProblem, recentContacts, deviceCode } from './identity.js';
import { Machine } from './machine.js';
import { sound, buzz } from './sound.js';
import { buildPrintout, decodePreview, toPng, copyCanvas, fmtSize, clock } from './printout.js';

const $ = (id) => document.getElementById(id);
const ui = {
  myId: $('myId'), renameBtn: $('renameBtn'), recents: $('recents'), lineTrust: $('lineTrust'), qrBtn: $('qrBtn'), linkBtn: $('linkBtn'), soundBtn: $('soundBtn'),
  dialForm: $('dialForm'), dialIn: $('dialIn'), dialBtn: $('dialBtn'),
  lineRow: $('lineRow'), lineTxt: $('lineTxt'), hangBtn: $('hangBtn'),
  status: $('status'), feedBtn: $('feedBtn'), fileIn: $('fileIn'), out: $('out'), tapNote: $('tapNote'),
  paperActions: $('paperActions'), openBtn: $('openBtn'), saveBtn: $('saveBtn'), shareBtn: $('shareBtn'), tearBtn: $('tearBtn'),
  busyActions: $('busyActions'), cancelTxBtn: $('cancelTxBtn'), cancelRxBtn: $('cancelRxBtn'),
  report: $('report'), log: $('log'),
  qrDlg: $('qrDlg'), qrBox: $('qrBox'), qrNum: $('qrNum'), qrShare: $('qrShare'),
  idDlg: $('idDlg'), idForm: $('idForm'), idIn: $('idIn'), idErr: $('idErr'), idCode: $('idCode'), idTitle: $('idTitle'),
  idEyebrow: $('idEyebrow'), idCancel: $('idCancel'), idSave: $('idSave'),
  trustDlg: $('trustDlg'), trustWho: $('trustWho'), trustWho2: $('trustWho2'), trustOk: $('trustOk'), trustHang: $('trustHang'),
  ringTrust: $('ringTrust'),
  ringDlg: $('ringDlg'), ringFrom: $('ringFrom'), acceptBtn: $('acceptBtn'), declineBtn: $('declineBtn'),
};

const line = new Line();
const machine = new Machine();
let onPaper = null;            // the received file whose print-out is hanging from the slot
let printChain = Promise.resolve();
let intakeRunning = false;
let ringTimer = 0;
let printing = '';             // name of the page on the printer, for the LCD

// Files the browser may show inline. Anything else (HTML, SVG…) is only ever downloaded,
// so a stranger can't run a web page inside this app's origin.
const INLINE_OK = /^(application\/pdf|image\/(png|jpeg|gif|webp|avif|bmp)|text\/plain)$/;

// ---------- small helpers ----------

function say(text, kind = '') {
  ui.status.textContent = text;
  ui.status.className = `status ${kind}`;
}

function shareLink() {
  return `${location.origin}${location.pathname}#to=${line.faxId}&k=${line.token}`;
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

// ---------- the line card ----------

function render() {
  const s = line.state;
  const who = fmtId(line.remote);
  const connected = s === 'connected';
  ui.dialForm.hidden = connected;
  ui.lineRow.hidden = !connected;
  ui.lineTxt.textContent = who;
  const badge = { verified: '✓ verified', new: 'new contact', approved: 'new device' }[line.trust] || '';
  ui.lineTrust.hidden = !connected || !badge;
  ui.lineTrust.textContent = badge;
  ui.lineTrust.classList.toggle('warn', line.trust === 'approved');
  ui.myId.textContent = line.faxId ? fmtId(line.faxId) : '@ · · ·';
  ui.renameBtn.disabled = !line.faxId || s !== 'idle';
  renderRecents();
  const calling = s === 'dialing' || s === 'waiting';
  ui.dialBtn.textContent = calling ? 'Cancel' : 'Dial';
  ui.dialBtn.disabled = !(s === 'idle' || calling) || !line.online && !calling;
  ui.dialIn.disabled = s !== 'idle';
  ui.qrBtn.disabled = ui.linkBtn.disabled = !line.faxId;
  machine.led(s === 'ringing' || s === 'answering' ? 'ring' : connected || calling ? 'on' : line.online || s === 'starting' ? 'off' : 'err');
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
  const who = fmtId(line.remote);
  const queued = line.outbox.length;
  const rx = line.rx;
  const tx = line.tx;
  if (rx && s === 'connected') {
    const p = rx.size ? Math.floor((rx.got / rx.size) * 100) : 100;
    machine.lcd(`RECEIVING ${p}%`, rx.name);
  } else if (tx && s === 'connected') {
    const p = tx.file.size ? Math.floor((tx.acked / tx.file.size) * 100) : 100;
    machine.lcd(`SENDING ${p}%`, tx.file.name);
  } else if (machine.moving.rx && printing) machine.lcd('PRINTING…', printing);
  else if (s === 'starting') machine.lcd('PLEASE WAIT', 'CLAIMING FAX ID');
  else if (s === 'dialing') machine.lcd('DIALING', who);
  else if (s === 'waiting') machine.lcd('RINGING…', who);
  else if (s === 'answering') machine.lcd('INCOMING…', who ? `FROM ${who}` : '');
  else if (s === 'ringing') machine.lcd('INCOMING CALL', `FROM ${who}`);
  else if (s === 'connected') machine.lcd('ON LINE', who);
  else if (!line.online) machine.lcd('NO DIAL TONE', 'RECONNECTING…');
  else if (queued) machine.lcd(`${queued} DOC${queued > 1 ? 'S' : ''} LOADED`, 'ENTER A FAX ID');
  else machine.lcd('READY', fmtId(line.faxId));
}
setInterval(lcdTick, 200);

// Keep what's typed a valid-looking fax ID: lower-case, no "@", spaces become "-".
function tidyInput(input) {
  const v = normId(input.value);
  if (v !== input.value) input.value = v;
}
ui.dialIn.addEventListener('input', () => tidyInput(ui.dialIn));

// One-tap calls to fax IDs this phone has talked to before (✓ = device key remembered).
let recentsKey = '';
function renderRecents() {
  const list = line.faxId ? recentContacts(6).filter((c) => c.id !== line.faxId) : [];
  const canCall = line.state === 'idle' && line.online;
  const key = JSON.stringify([list, canCall]);
  if (key === recentsKey) return;
  recentsKey = key;
  ui.recents.replaceChildren(...list.map(({ id, verified }) => {
    const b = el('button', '', fmtId(id));
    b.type = 'button';
    b.disabled = !canCall;
    b.setAttribute('aria-label', `Call ${fmtId(id)}${verified ? ', verified' : ''}`);
    if (verified) b.append(el('span', 'tick', '✓'));
    b.addEventListener('click', () => { sound.unlock(); ui.dialIn.value = id; placeCall(id); });
    return b;
  }));
  ui.recents.hidden = !list.length || line.state === 'connected';
}

ui.dialForm.addEventListener('submit', (e) => {
  e.preventDefault();
  sound.unlock();
  if (line.state === 'dialing' || line.state === 'waiting') { line.hangup(); return; }
  placeCall(ui.dialIn.value);
});

// Phone keypad letters (ABC=2 … WXYZ=9), so dialling "aditya" plays and presses 2-3-4-8-9-2.
const KEYPAD = { a: 2, b: 2, c: 2, d: 3, e: 3, f: 3, g: 4, h: 4, i: 4, j: 5, k: 5, l: 5, m: 6, n: 6, o: 6, p: 7, q: 7, r: 7, s: 7, t: 8, u: 8, v: 8, w: 9, x: 9, y: 9, z: 9 };
function placeCall(raw, token = '') {
  const id = normId(raw);
  if (isValidId(id) && id !== line.faxId && line.state === 'idle') {
    machine.dial([...id].map((ch) => (/[0-9]/.test(ch) ? ch : KEYPAD[ch] ?? '')).join('').slice(0, 16));
  }
  line.dial(id, token);
}

ui.hangBtn.addEventListener('click', () => line.hangup());

ui.soundBtn.addEventListener('click', () => {
  sound.muted = !sound.muted;
  ui.soundBtn.setAttribute('aria-pressed', String(!sound.muted));
  if (!sound.muted) sound.done();
});
ui.soundBtn.setAttribute('aria-pressed', String(!sound.muted));

ui.linkBtn.addEventListener('click', async () => {
  const url = shareLink();
  if (navigator.share) {
    try { await navigator.share({ title: 'Fax me on Pocket Fax', url }); return; } catch (err) { if (err?.name === 'AbortError') return; }
  }
  say(await copyText(url) ? 'Link copied. Send it to the other phone.' : url);
});
if (navigator.share) ui.linkBtn.textContent = 'Share link';

ui.qrBtn.addEventListener('click', () => {
  const url = shareLink();
  ui.qrBox.replaceChildren();
  ui.qrBox.insertAdjacentHTML('beforeend', qrSvg(url));
  ui.qrNum.textContent = fmtId(line.faxId);
  ui.qrDlg.showModal();
});
ui.qrShare.addEventListener('click', async () => {
  ui.qrShare.textContent = await copyText(shareLink()) ? 'Copied' : 'Copy failed';
  setTimeout(() => { ui.qrShare.textContent = 'Copy link'; }, 1500);
});

function qrSvg(text) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  return `<svg viewBox="-3 -3 ${n + 6} ${n + 6}" role="img" aria-label="QR code that dials this phone" shape-rendering="crispEdges"><rect x="-3" y="-3" width="${n + 6}" height="${n + 6}" fill="#fff"/><path d="${d}" fill="#1c1b19"/></svg>`;
}

// ---------- incoming calls ----------

const RING_TRUST = {
  verified: ['✓ Same device as your last call with them.', 'ok'],
  new: ['First call from this fax ID.', ''],
  unverified: ['Identity can’t be checked here (this page needs HTTPS).', ''],
  changed: ['Careful: this fax ID is on a different device than last time. Only answer if you expected them.', 'warn'],
};
line.addEventListener('ring', ({ detail }) => {
  ui.ringFrom.textContent = fmtId(detail.from) || 'unknown';
  const [text, cls] = RING_TRUST[detail.trust] || ['', ''];
  ui.ringTrust.textContent = text;
  ui.ringTrust.className = `trust-line ${cls}`;
  if (!ui.ringDlg.open) ui.ringDlg.showModal();
  const ring = () => { sound.ring(); buzz([300, 200, 300]); };
  ring();
  clearInterval(ringTimer);
  ringTimer = setInterval(ring, 3000);
});
function stopRinging() {
  clearInterval(ringTimer);
  if (ui.ringDlg.open) ui.ringDlg.close();
}
ui.acceptBtn.addEventListener('click', () => { sound.unlock(); stopRinging(); line.accept(); });
ui.declineBtn.addEventListener('click', () => { stopRinging(); line.decline(); });
ui.ringDlg.addEventListener('cancel', (e) => { e.preventDefault(); stopRinging(); line.decline(); });

line.addEventListener('state', () => {
  if (line.state !== 'ringing') stopRinging();
  render();
});

line.addEventListener('connected', ({ detail }) => {
  sound.handshake();
  keepAwake(true);
  if (ui.trustDlg.open) ui.trustDlg.close();
  const who = fmtId(detail.remote);
  const loaded = line.outbox.length;
  say(loaded ? `Connected to ${who}. Sending…` : `Connected to ${who}. Feed a PDF or photo into the machine.`, 'ok');
  render();
  runIntake();
});

// The fax ID you called answered from a different device than last time.
line.addEventListener('trust-check', ({ detail }) => {
  ui.trustWho.textContent = fmtId(detail.id);
  ui.trustWho2.textContent = fmtId(detail.id);
  sound.error();
  if (!ui.trustDlg.open) ui.trustDlg.showModal();
  say(`Waiting for you: ${fmtId(detail.id)} is on a different device.`, 'err');
});
ui.trustOk.addEventListener('click', () => { ui.trustDlg.close(); say(`Trusted the new device for ${fmtId(line.remote)}. Waiting for them to answer…`); line.trustRemote(); });
ui.trustHang.addEventListener('click', () => { ui.trustDlg.close(); line.hangup(); });
ui.trustDlg.addEventListener('cancel', (e) => { e.preventDefault(); ui.trustDlg.close(); line.hangup(); });
line.addEventListener('state', () => { if (ui.trustDlg.open && line.state !== 'waiting') ui.trustDlg.close(); });

// ---------- your fax ID ----------

function openIdDialog(first = false) {
  ui.idTitle.textContent = first ? 'Pick your fax ID' : 'Change your fax ID';
  ui.idEyebrow.textContent = first ? 'Welcome to Pocket Fax' : 'Your fax ID';
  ui.idCancel.textContent = first ? 'Keep this one' : 'Cancel';
  ui.idIn.value = line.faxId;
  ui.idErr.textContent = '';
  ui.idSave.disabled = false;
  ui.idCode.hidden = !line.me;
  ui.idCode.textContent = line.me
    ? `This phone's device code is ${deviceCode(line.me.fp)}. Phones you fax remember it, and warn them if anyone else ever uses your fax ID.`
    : '';
  ui.idDlg.showModal();
  ui.idIn.select();
}
ui.renameBtn.addEventListener('click', () => openIdDialog(false));
ui.idCancel.addEventListener('click', () => ui.idDlg.close());
ui.idIn.addEventListener('input', () => {
  tidyInput(ui.idIn);
  ui.idErr.textContent = ui.idIn.value.length >= 3 ? idProblem(ui.idIn.value) : '';
});
ui.idForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = normId(ui.idIn.value);
  const problem = idProblem(id);
  if (problem) { ui.idErr.textContent = problem; return; }
  if (id === line.faxId) { ui.idDlg.close(); return; }
  ui.idSave.disabled = true;
  ui.idErr.textContent = '';
  try {
    await line.rename(id);
    ui.idDlg.close();
    say(`Your fax ID is now ${fmtId(id)}. Share it, or show your QR code.`, 'ok');
  } catch (err) {
    ui.idErr.textContent = err.message;
  } finally {
    ui.idSave.disabled = false;
  }
});

line.addEventListener('hangup', ({ detail }) => {
  keepAwake(false);
  if (detail.message) say(detail.message, detail.error ? 'err' : '');
  if (detail.error) sound.error();
});
line.addEventListener('error', ({ detail }) => { say(detail.message, 'err'); sound.error(); });
line.addEventListener('notice', ({ detail }) => say(detail.message, 'err'));
line.addEventListener('signal', ({ detail }) => {
  say(detail.online ? 'Back online.' : 'Lost the switchboard. Reconnecting…', detail.online ? '' : 'err');
  render();
});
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
    const art = buildPrintout(file, { from: line.faxId }).then(async ({ canvas, pages }) => ({ canvas, pages, blob: await toPng(canvas) }));
    art.catch(() => {});
    line.enqueue(file, art);
  }
  if (line.state !== 'connected') {
    say(`${files.length > 1 ? `${files.length} files` : 'Page'} loaded. Now enter their fax ID and tap Dial.`);
    if (line.state === 'idle') ui.dialIn.focus({ preventScroll: true });
  }
  document.getElementById('intake').scrollIntoView({ behavior: 'smooth', block: 'center' });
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
      if (job.cancelled && !job.done) { // still being cleared away by the line
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      const canvas = art ? copyCanvas(art.canvas) : blankCanvas();
      const size = Math.max(1, job.file.size);
      const feed = machine.feed(canvas, () => (job.done ? 1 : job.cancelled ? -1 : Math.min(0.995, job.acked / size)));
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
  const check = job.verified ? ' · checksum OK' : '';
  say(`Sent ${job.file.name} to ${fmtId(line.remote)}${check}.`, 'ok');
  logRow({ dir: 'tx', name: job.file.name, size: job.file.size, who: line.remote, note: job.verified ? 'OK · VERIFIED' : 'OK' });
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
  const box = document.getElementById('machine').getBoundingClientRect();
  if (box.top < 0 || box.bottom > innerHeight * 0.6) document.getElementById('machine').scrollIntoView({ behavior: 'smooth', block: 'start' });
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
  const job = machine.print(canvas, () => (rx.failed ? -1 : rx.complete ? 1 : Math.min(0.995, rx.got / Math.max(1, rx.size))));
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
  rx.tail = `RX OK ${clock()}${verified ? ' · SHA-256 ✓' : ''}`;
  rx.setTail?.(rx.tail);
  rx.entry = entryFor(file);
  rx.complete = true;
  sound.done();
  buzz([20, 60, 20]);
  say(`Received ${file.name}${verified ? ' · checksum OK' : ''}.`, 'ok');
  logRow({ dir: 'rx', name: file.name, size: file.size, who: rx.from, note: verified ? 'OK · VERIFIED' : 'OK', entry: rx.entry });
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

function logRow({ dir, name, size, who, note, bad = false, entry = null, retry = null }) {
  const li = el('li', bad ? 'bad' : '');
  li.append(
    el('span', 'dir', dir === 'rx' ? 'RX' : 'TX'),
    el('span', 'name', name),
    el('span', 'time', clock()),
    el('span', 'meta', `${fmtSize(size)} · ${dir === 'rx' ? 'from' : 'to'} ${fmtId(who) || '—'} · ${note}`),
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

// ---------- start ----------

// A QR scan opens a fresh tab, but a link tapped while the app is already open only changes the #hash.
addEventListener('hashchange', () => {
  const invite = readHash();
  if (!invite || !line.faxId) return;
  if (line.state !== 'idle') { say('Hang up first, then open the link again.', 'err'); return; }
  if (invite.to === line.faxId) return;
  ui.dialIn.value = invite.to;
  placeCall(invite.to, invite.k);
});

// Links look like  …/#to=aditya&k=<one-time token>
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const to = normId(p.get('to') || '');
  const k = (p.get('k') || '').replace(/[^a-f0-9]/g, '').slice(0, 32);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  return isValidId(to) ? { to, k } : null;
}

async function boot() {
  const invite = readHash();
  render();
  let started = {};
  line.addEventListener('ready', ({ detail }) => { started = detail; render(); }, { once: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await line.start();
      break;
    } catch (err) {
      const why = err?.type === 'browser-incompatible'
        ? 'This browser can’t make direct connections. Try Chrome, Safari or Firefox.'
        : `Can’t reach the switchboard (${err?.message || 'network error'}). Retrying…`;
      say(why, 'err');
      machine.led('err');
      if (err?.type === 'browser-incompatible' || attempt > 20) return;
      await new Promise((r) => setTimeout(r, Math.min(10_000, 2000 * (attempt + 1))));
    }
  }
  ui.dialIn.disabled = false;
  render();
  if (invite && invite.to !== line.faxId) {
    ui.dialIn.value = invite.to;
    say(`Calling ${fmtId(invite.to)} from the link…`);
    placeCall(invite.to, invite.k);
  } else if (started.fresh) {
    say('Pick a fax ID people can remember, then share it.');
    openIdDialog(true);
  } else {
    say(started.note || 'Share your fax ID or QR code, or type theirs and tap Dial.', started.note ? 'err' : '');
  }
}

boot();
