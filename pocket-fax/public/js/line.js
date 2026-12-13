// The phone line: calls, who's online, and moving files.
//
// A call has up to two paths ("pipes") between the phones:
//   direct – WebRTC data channel, phone to phone (fastest)            → direct.js
//   relay  – through the switchboard, end-to-end encrypted (always works) → relay.js
// Files always use the best open pipe. If that pipe changes in the middle of a file
// (Wi-Fi → mobile data, the direct link comes up late, the switchboard reconnects…),
// the sender asks the receiver how much it already has and carries on from there.
//
// Transfer messages (JSON text on a pipe; file bytes are binary frames on the same pipe):
//   sender   → {t:'file', seq, h, name, type, size, mod, pages, pv}   (h grows with every resend)
//   receiver → {t:'have', seq, h, at}       continue from byte `at` (of preview + file)
//   sender   → bytes…, then {t:'end', seq, h, sha}
//   receiver → {t:'ack', seq, at} as bytes arrive, then {t:'done', seq, ok, verified, why}
//   sender   → {t:'stop', seq}               sender cancelled
//   receiver → {t:'reject', seq, why}        receiver cancelled or refused

import { Switchboard } from './net.js';
import { Direct } from './direct.js';
import { Sealer, RelayPipe, newKeyPair, canEncrypt } from './relay.js';
import { loadBook, addToBook, removeFromBook } from './book.js';

export const NUM_RE = /^[1-9]\d{5}$/;
export const fmtNum = (n) => (typeof n === 'string' && n.length === 6 ? `${n.slice(0, 3)} ${n.slice(3)}` : n || '');

export const MAX_FILE = 1024 * 1024 * 1024; // received files are held in memory
const MAX_PREVIEW = 2 * 1024 * 1024;
const HASH_MAX = 256 * 1024 * 1024;
const BLOCK = 1024 * 1024;                  // read the file 1 MB at a time
const WINDOW = { direct: 8 * 1024 * 1024, relay: 3 * 1024 * 1024 }; // unconfirmed bytes in flight
const HIGH_WATER = 1024 * 1024;             // local send buffer limit
const SPILL = 8 * 1024 * 1024;              // received chunks are packed into a Blob every 8 MB
const RING_TIMEOUT = 45_000;
const MISSED_AFTER = 50_000;
const REJOIN_WAIT = 60_000;
const DIRECT_TRIES = 4;
let ARRIVAL_GAP = 30_000;                   // "is online" only after being offline this long
try { ARRIVAL_GAP = Number(localStorage.getItem('pf.arrivalGap')) || ARRIVAL_GAP; } catch { /* storage blocked */ }

const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const canHash = () => !!globalThis.crypto?.subtle && globalThis.isSecureContext;

async function sha256(blob) {
  const d = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function cleanName(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 180);
  return s || 'fax';
}
function cleanType(v) {
  const s = String(v ?? '').toLowerCase().slice(0, 100);
  return /^[a-z0-9][\w.+-]*\/[\w.+-]+$/.test(s) ? s : '';
}
const fail = (message, extra = {}) => Object.assign(new Error(message), extra);

// Reads "preview PNG ‖ file" as one byte stream, a block ahead.
class Source {
  constructor(file, preview) {
    this.file = file;
    this.pv = preview;
    this.base = 0;
    this.block = null;
    this.next = null;
  }

  async read(pos, n) {
    const pvLen = this.pv.byteLength;
    if (pos < pvLen) return this.pv.subarray(pos, Math.min(pos + n, pvLen));
    const off = pos - pvLen;
    if (!this.block || off < this.base || off >= this.base + this.block.byteLength) await this._load(off);
    const i = off - this.base;
    return this.block.subarray(i, Math.min(i + n, this.block.byteLength));
  }

  async _load(off) {
    const start = Math.floor(off / BLOCK) * BLOCK;
    const p = this.next && this.next.start === start ? this.next.p : this._fetch(start);
    this.block = await p;
    this.base = start;
    if (!this.block.byteLength) throw fail('Could not read the file.', { hard: true });
    const ns = start + BLOCK;
    this.next = ns < this.file.size ? { start: ns, p: this._fetch(ns) } : null;
  }

  _fetch(start) {
    const p = this.file.slice(start, start + BLOCK).arrayBuffer().then((b) => new Uint8Array(b));
    p.catch(() => {});
    return p;
  }
}

export class Line extends EventTarget {
  constructor() {
    super();
    this.net = new Switchboard();
    this.net.rejoinWith = () => (this.state === 'connected' ? this.remote : '');
    this.num = this.net.num;     // last known number, shown while connecting
    this.state = 'connecting';   // connecting | idle | calling | waiting | ringing | connected | replaced
    this.remote = '';
    this.ringing = false;        // the switchboard confirmed their phone is ringing
    this.isCaller = false;
    this.answered = false;
    this.token = hex(8);         // in the QR code: whoever scans it is answered automatically
    this.callId = 0;
    this.book = loadBook();
    this.net.watch = this.book.map((e) => e.n);
    this.presence = new Map();   // num → true when online
    this.offSince = new Map();   // num → when it went offline (0 = before we arrived)
    this.direct = null;
    this.directPath = '';
    this.relay = null;
    this.sealer = null;
    this.keys = null;
    this.theirKey = '';
    this._early = [];            // relay frames that arrived before our keys were ready
    this.attempt = 0;
    this.directTries = 0;
    this.rx = null;
    this.tx = null;
    this.outbox = [];
    this.seq = 0;
    this.rxDone = new Map();
    this.rxRefused = new Set();
    this.rxMaxSeq = -1;
    this._timers = {};
    this._wakers = [];
    try { this.noDirect = localStorage.getItem('pf.nodirect') === '1'; } catch { this.noDirect = false; }

    const net = this.net;
    net.addEventListener('ready', (e) => this._onReady(e.detail));
    net.addEventListener('down', () => this._onDown());
    net.addEventListener('replaced', () => this._onReplaced());
    net.addEventListener('msg', (e) => this._onMsg(e.detail));
    net.addEventListener('bytes', (e) => this._onRelayBytes(e.detail.data));
    addEventListener('pagehide', () => { if (this.state === 'connected' || this.state === 'calling') this.net.send({ t: 'hangup' }); });
    addEventListener('online', () => { if (this.state === 'connected' && !this.direct) this._tryDirect(true); });
  }

  start() { this.net.start(); }

  /** After "open in another tab": take the number back to this tab. */
  takeOver() {
    if (this.state !== 'replaced') return;
    this._set('connecting');
    this.net.start();
  }

  get online() { return this.net.ready; }

  // ---------- events ----------

  _emit(type, detail = {}) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  _set(state) {
    this.state = state;
    this._emit('state', { state });
  }

  _notice(text, kind = '') { this._emit('notice', { text, kind }); }

  _timer(name, ms, fn) {
    clearTimeout(this._timers[name]);
    this._timers[name] = ms == null ? 0 : setTimeout(() => { this._timers[name] = 0; fn(); }, ms);
  }

  // ---------- switchboard ----------

  _onReady(m) {
    this.num = m.num;
    const online = new Set(Array.isArray(m.online) ? m.online : []);
    const now = Date.now();
    for (const { n } of this.book) {
      if (online.has(n)) this.presence.set(n, true);
      else {
        if (this.presence.get(n) || !this.offSince.has(n)) this.offSince.set(n, this.presence.get(n) ? now : 0);
        this.presence.delete(n);
      }
    }
    if (this.state === 'connecting' || this.state === 'replaced') this._set('idle');
    else if (this.state === 'waiting') this.net.send({ t: 'wait', num: this.remote });
    else if (this.state === 'connected' && this.isCaller && !this.direct?.open) this._tryDirect(true);
    this._emit('ready', { num: m.num, renewed: !!m.renewed });
    this._emit('presence', {});
    this._emit('state', { state: this.state });
  }

  _onDown() {
    this._emit('presence', {});
    if (this.state === 'calling') this._end('Lost the connection while calling. Try again.', true);
    else if (this.state === 'ringing') { this._set('idle'); this._emit('ring-stop', {}); this._notice('Missed a call: the connection dropped.', 'err'); }
    else if (this.state === 'connected') { this._relayDown(); this._checkLine(); }
    this._emit('state', { state: this.state });
  }

  _onReplaced() {
    if (this.state === 'connected' || this.state === 'calling') this._end('', false);
    this._set('replaced');
    this._emit('replaced', {});
  }

  _onMsg(m) {
    const fmt = fmtNum;
    switch (m.t) {
      case 'ringing':
        if (this.state === 'calling' && m.num === this.remote) { this.ringing = true; this._emit('state', { state: this.state }); }
        break;
      case 'unknown':
        if (this.state === 'calling' && m.num === this.remote) this._end(`No fax machine has the number ${fmt(m.num)}. Check it and try again.`, true);
        break;
      case 'offline':
        if (this.state === 'calling' && m.num === this.remote) {
          this._timer('ring', null);
          this._set('waiting');
          this.net.send({ t: 'wait', num: m.num });
          this._notice(`${fmt(m.num)} isn’t open right now. Keep this page open: it calls them the moment they come online.`);
        }
        break;
      case 'online':
        if (this.state === 'waiting' && m.num === this.remote) {
          this._emit('came-online', { num: m.num });
          this._set('idle');
          this.dial(m.num);
        }
        break;
      case 'busy':
        if (this.state === 'calling' && m.num === this.remote) this._end(`${fmt(m.num)} is on another call. Try again in a moment.`, true);
        break;
      case 'declined':
        if (this.state === 'calling' && m.from === this.remote) {
          const why = { busy: `${fmt(m.from)} is busy.`, missed: `${fmt(m.from)} didn’t answer.`, gone: `${fmt(m.from)} closed Pocket Fax.` }[m.why];
          this._end(why || `${fmt(m.from)} declined the call.`, true);
        }
        break;
      case 'ring': this._onRing(m); break;
      case 'cancelled':
        if (this.state === 'ringing' && m.from === this.remote) {
          this._timer('missed', null);
          this._set('idle');
          this._emit('ring-stop', {});
          this._notice(`Missed call from ${fmt(m.from)}.`);
        }
        break;
      case 'paired':
        if (m.with !== this.remote) break;
        if (this.state === 'calling' || (this.state === 'ringing' && this.answered)) this._connected();
        else if (this.state === 'connected') { // the switchboard link is back
          if (!this.sealer && this.keys) this.net.send({ t: 'sig', d: { key: this.keys.pub } });
          this._relayUp();
        }
        break;
      case 'away':
        if (this.state === 'connected' && m.num === this.remote) {
          this._relayDown();
          this._checkLine();
        }
        break;
      case 'hungup':
        if ((this.state === 'connected' || this.state === 'calling') && m.from === this.remote) this._end(`${fmt(m.from)} hung up.`, false);
        break;
      case 'sig':
        if (this.state === 'connected' && m.from === this.remote && m.d && typeof m.d === 'object') this._onSig(m.d);
        break;
      case 'presence': this._onPresence(m); break;
      case 'error':
        if (m.code === 'slow-down') this._notice('Too many tries in a row. Wait a minute, then try again.', 'err');
        if (this.state === 'calling') this._end('', false);
        break;
      default: break;
    }
  }

  _onPresence(m) {
    if (!NUM_RE.test(m.num)) return;
    const now = Date.now();
    if (m.on) {
      const was = this.presence.get(m.num);
      this.presence.set(m.num, true);
      const since = this.offSince.get(m.num);
      if (!was && since !== undefined && now - since >= ARRIVAL_GAP) this._emit('arrived', { num: m.num });
    } else {
      if (this.presence.get(m.num)) this.offSince.set(m.num, now);
      this.presence.delete(m.num);
    }
    this._emit('presence', {});
  }

  // ---------- fax book ----------

  isOnline(num) { return this.net.ready && this.presence.get(num) === true; }

  forget(num) {
    this.book = removeFromBook(num);
    this.presence.delete(num);
    this.net.setWatch(this.book.map((e) => e.n));
    this._emit('presence', {});
  }

  // ---------- calling ----------

  dial(raw, token = '') {
    const num = String(raw ?? '').replace(/\D/g, '');
    if (!NUM_RE.test(num)) { this._notice('A fax number has 6 digits.', 'err'); return false; }
    if (num === this.num) { this._notice('That’s this phone’s own number. Enter the other phone’s.', 'err'); return false; }
    if (this.state === 'waiting') { this.net.send({ t: 'unwait' }); this._set('idle'); }
    if (this.state !== 'idle') { this._notice('Hang up first.', 'err'); return false; }
    if (!this.net.ready) { this._notice('Still connecting to the switchboard…', 'err'); return false; }
    this.remote = num;
    this.ringing = false;
    this.isCaller = true;
    this._set('calling');
    this.net.send({ t: 'call', to: num, k: token || undefined });
    this._timer('ring', RING_TIMEOUT, () => {
      if (this.state !== 'calling') return;
      this.net.send({ t: 'hangup' });
      this._end(`${fmtNum(num)} didn’t answer.`, true);
    });
    return true;
  }

  /** Stop calling, stop waiting, or hang up. */
  hangup() {
    if (this.state === 'waiting') {
      this.net.send({ t: 'unwait' });
      this._set('idle');
      this._notice('Stopped waiting.');
    } else if (this.state === 'calling') {
      this.net.send({ t: 'hangup' });
      this._end('Call cancelled.', false);
    } else if (this.state === 'connected') {
      this.net.send({ t: 'hangup' });
      this._end('Hung up.', false);
    }
  }

  _onRing(m) {
    if (!NUM_RE.test(m.from)) return;
    if (this.state === 'waiting') { this.net.send({ t: 'unwait' }); this._set('idle'); }
    if (this.state !== 'idle') { this.net.send({ t: 'decline', to: m.from, why: 'busy' }); return; }
    this.remote = m.from;
    this.isCaller = false;
    this.answered = false;
    this._set('ringing');
    if (m.k && m.k === this.token) { // they scanned this phone's QR code
      this.token = hex(8);
      this._emit('token', {});
      this.answer();
      return;
    }
    this._emit('ring', { from: m.from });
    this._timer('missed', MISSED_AFTER, () => { if (this.state === 'ringing' && !this.answered) this.decline('missed'); });
  }

  answer() {
    if (this.state !== 'ringing' || this.answered) return;
    this.answered = true;
    this._timer('missed', null);
    this._emit('ring-stop', {});
    this.net.send({ t: 'answer', to: this.remote });
  }

  decline(why = 'declined') {
    if (this.state !== 'ringing') return;
    this.net.send({ t: 'decline', to: this.remote, why });
    this._timer('missed', null);
    const who = this.remote;
    this._set('idle');
    this._emit('ring-stop', {});
    if (why === 'missed') this._notice(`Missed call from ${fmtNum(who)}.`);
  }

  _connected() {
    this.callId++;
    this._timer('ring', null);
    this._timer('missed', null);
    this.answered = false;
    this.rxDone.clear();
    this.rxRefused.clear();
    this.rxMaxSeq = -1;
    this.attempt = 0;
    this.directTries = 0;
    this.directPath = '';
    this.book = addToBook(this.remote);
    this.presence.set(this.remote, true);
    this.net.setWatch(this.book.map((e) => e.n));
    this._set('connected');
    this._emit('connected', { remote: this.remote });
    this._checkLine();
    this._startRelay();
    if (this.isCaller) this._tryDirect();
    this._pump();
  }

  _end(message, isError) {
    const was = this.state;
    this.callId++;
    for (const name of ['ring', 'missed', 'rejoin', 'direct']) this._timer(name, null);
    this.direct?.close('hangup');
    this.direct = null;
    this.directPath = '';
    this._relayDown();
    this.sealer = null;
    this.keys = null;
    this.theirKey = '';
    this._early = [];
    if (this.tx && !this.tx.abort) this.tx.abort = fail(message || 'The line dropped.', { hard: true });
    if (this.rx) {
      const rx = this.rx;
      this.rx = null;
      rx.failed = true;
      this._emit('rx-fail', { rx, message: 'The line dropped mid-fax.' });
    }
    this.isCaller = false;
    this.answered = false;
    this.ringing = false;
    if (this.state !== 'replaced') this._set('idle');
    this._emit('ended', { message, error: !!isError, was });
    this._wake();
  }

  // ---------- pipes ----------

  best() {
    if (this.direct?.open) return this.direct;
    if (this.relay?.open && this.net.ready) return this.relay;
    return null;
  }

  /** What the line is using right now: 'direct' | 'turn' | 'relay' | ''. */
  get path() { return this._label(this.best()); }

  _label(pipe) {
    if (!pipe) return '';
    if (pipe.kind === 'relay') return 'relay';
    return this.directPath === 'turn' ? 'turn' : 'direct';
  }

  _pipesChanged() {
    this._checkLine();
    this._emit('path', {});
    this._wake();
  }

  // With no open pipe for too long, the call is over.
  _checkLine() {
    if (this.state !== 'connected') return;
    if (this.best()) { this._timer('rejoin', null); return; }
    if (this._timers.rejoin) return;
    this._timer('rejoin', REJOIN_WAIT, () => {
      if (this.state === 'connected' && !this.best()) this._end('The line dropped and didn’t come back.', true);
    });
  }

  async _startRelay() {
    if (!canEncrypt()) return; // needs HTTPS; the direct path still works
    const callId = this.callId;
    const keys = await newKeyPair().catch(() => null);
    if (!keys || callId !== this.callId) return;
    this.keys = keys;
    this.net.send({ t: 'sig', d: { key: keys.pub } });
    if (this.theirKey) this._makeSealer();
  }

  async _makeSealer() {
    if (this.sealer || !this.keys || !this.theirKey) return;
    const callId = this.callId;
    const sealer = await Sealer.create(this.keys, this.theirKey, this.num, this.remote).catch(() => null);
    if (!sealer || callId !== this.callId || this.sealer) return;
    this.sealer = sealer;
    const early = this._early.splice(0);
    for (const buf of early) this._onRelayBytes(buf);
    this._relayUp();
  }

  _relayUp() {
    if (this.state !== 'connected' || !this.sealer || !this.net.ready) return;
    this.relay?.close();
    const pipe = new RelayPipe(this.net, this.sealer, () => this._wake());
    pipe.onData = (data, p) => this._onPipe(data, p);
    this.relay = pipe;
    this._pipesChanged();
  }

  _relayDown() {
    if (!this.relay) return;
    this.relay.close();
    this.relay = null;
    this._pipesChanged();
  }

  _onRelayBytes(buf) {
    if (this.state !== 'connected') return;
    if (!this.sealer) { if (this._early.length < 64) this._early.push(buf); return; }
    this.sealer.open(buf, (kind, body) => this.relay?.deliver(kind, body));
  }

  _tryDirect(again = false) {
    if (this.noDirect || !this.isCaller || this.state !== 'connected' || !this.net.ready) return;
    if (this.direct && !this.direct.closed) return;
    if (again) this.directTries = Math.min(this.directTries, DIRECT_TRIES - 1);
    if (this.directTries >= DIRECT_TRIES) return;
    this.directTries++;
    this._newDirect(++this.attempt, true);
  }

  _newDirect(attempt, initiator) {
    this.direct?.close('replaced');
    const callId = this.callId;
    const d = new Direct({
      ice: this.net.ice,
      attempt,
      initiator,
      signal: (data) => this.net.send({ t: 'sig', d: data }),
    });
    d.onData = (data, p) => this._onPipe(data, p);
    d.addEventListener('open', () => {
      if (this.direct !== d) return;
      this._pipesChanged();
      d.path().then((p) => { if (this.direct === d) { this.directPath = p; this._emit('path', {}); } });
    });
    d.addEventListener('drain', () => this._wake());
    d.addEventListener('close', (e) => {
      if (this.direct !== d) return;
      this.direct = null;
      this.directPath = '';
      this._pipesChanged();
      if (callId === this.callId && this.state === 'connected' && this.isCaller) {
        // It worked and broke (network change): retry soon. It never opened: retry slowly.
        this._timer('direct', e.detail.wasOpen ? 1000 : 8000, () => this._tryDirect());
      }
    });
    this.direct = d;
  }

  _onSig(d) {
    if (typeof d.key === 'string') {
      if (!this.theirKey) { this.theirKey = d.key; this._makeSealer(); }
      return;
    }
    const a = Number(d.a);
    if (!Number.isSafeInteger(a) || a < 1) return;
    if (!this.isCaller && d.sdp?.type === 'offer' && (!this.direct || this.direct.attempt !== a)) {
      if (this.noDirect || (this.direct && a < this.direct.attempt)) return;
      this._newDirect(a, false);
    }
    if (this.direct && this.direct.attempt === a) this.direct.handle(d);
  }

  /** Test hook: break the direct link as if the network changed. */
  breakDirect() { this.direct?.close('test'); }

  // ---------- waiting helpers ----------

  _wake() {
    const w = this._wakers;
    this._wakers = [];
    for (const f of w) f();
  }

  _nap(ms) {
    return new Promise((resolve) => {
      const f = () => { clearTimeout(t); resolve(); };
      const t = setTimeout(() => {
        const i = this._wakers.indexOf(f);
        if (i >= 0) this._wakers.splice(i, 1);
        resolve();
      }, ms);
      this._wakers.push(f);
    });
  }

  _ctl(obj, prefer = null) {
    const pipe = prefer?.open ? prefer : this.best();
    return !!pipe && pipe.send(JSON.stringify(obj));
  }

  _onPipe(data, pipe) {
    if (this.state !== 'connected') return;
    if (typeof data !== 'string') { this._rxBytes(data, pipe); return; }
    if (data.length > 16_384) return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'file': this._rxFile(m, pipe); break;
      case 'end': this._rxEnd(m, pipe); break;
      case 'stop': this._rxStop(m); break;
      case 'have': if (this.tx && m.seq === this.tx.seq && m.h === this.tx.gen) { this.tx.reply = m; this._wake(); } break;
      case 'ack':
        if (this.tx && m.seq === this.tx.seq && Number.isFinite(m.at)) {
          this.tx.acked = Math.max(this.tx.acked, Math.min(this.tx.total, m.at));
          this._wake();
        }
        break;
      case 'done':
        if (this.tx && m.seq === this.tx.seq) {
          this.tx.doneMsg = { ok: m.ok === true, verified: typeof m.verified === 'boolean' ? m.verified : null, why: String(m.why || '') };
          this._wake();
        }
        break;
      case 'reject': this._txReject(m); break;
      default: break;
    }
  }

  // ---------- sending ----------

  /** Put a file in the tray. preview: Promise<{blob, pages}|null> */
  enqueue(file, preview) {
    const job = { file, preview, acked: 0, total: Math.max(1, file.size), status: 'queued', gen: 0 };
    this.outbox.push(job);
    this._emit('queue', {});
    this._pump();
    return job;
  }

  /** Stop the fax being sent, or take a waiting page out of the tray. */
  cancelTx(job = this.tx) {
    if (!job) return;
    if (job === this.tx) {
      if (!job.abort) job.abort = fail('Cancelled.', { cancelled: true });
      this._ctl({ t: 'stop', seq: job.seq });
      this._wake();
    } else {
      const i = this.outbox.indexOf(job);
      if (i >= 0) this.outbox.splice(i, 1);
      job.status = 'failed';
      this._emit('queue', {});
    }
  }

  async _pump() {
    if (this.tx || this.state !== 'connected' || !this.outbox.length) return;
    const job = this.outbox.shift();
    job.seq = ++this.seq;
    job.callId = this.callId;
    job.status = 'sending';
    this.tx = job;
    try {
      await this._transmit(job);
      job.status = 'done';
      this._emit('tx-done', { job });
    } catch (err) {
      job.status = 'failed';
      this._emit('tx-fail', { job, message: err?.message || 'Sending failed.', cancelled: !!err?.cancelled });
    } finally {
      this.tx = null;
      this._emit('queue', {});
      setTimeout(() => this._pump(), 0);
    }
  }

  _check(job) {
    if (job.abort) throw job.abort;
    if (job.callId !== this.callId || this.state !== 'connected') throw fail('The line dropped.', { hard: true });
  }

  async _pipeFor(job) {
    for (;;) {
      this._check(job);
      const p = this.best();
      if (p) return p;
      await this._nap(500);
    }
  }

  // Wait until there's room to send more on this pipe. False = the best pipe changed.
  async _room(job, pipe, pos) {
    for (;;) {
      this._check(job);
      if (this.best() !== pipe) return false;
      if (pos - job.acked < WINDOW[pipe.kind] && pipe.buffered < HIGH_WATER) return true;
      await this._nap(pipe.kind === 'relay' ? 25 : 100);
    }
  }

  async _transmit(job) {
    const { file } = job;
    const pv = await Promise.resolve(job.preview).catch(() => null);
    this._check(job);
    const preview = pv?.blob && pv.blob.size <= MAX_PREVIEW ? new Uint8Array(await pv.blob.arrayBuffer()) : new Uint8Array(0);
    job.total = preview.byteLength + file.size;
    job.pages = pv?.pages || 0;
    const hash = canHash() && file.size <= HASH_MAX ? sha256(file).catch(() => null) : Promise.resolve(null);
    const src = new Source(file, preview);
    const head = {
      t: 'file', seq: job.seq, name: file.name, type: file.type, size: file.size,
      mod: file.lastModified, pages: job.pages, pv: preview.byteLength,
    };
    job.started = performance.now();
    this._emit('tx-start', { job });

    for (;;) {
      const pipe = await this._pipeFor(job);
      const h = ++job.gen;
      job.reply = null;
      pipe.send(JSON.stringify({ ...head, h }));
      while (!job.reply && !job.doneMsg) { // receiver says where to carry on from
        this._check(job);
        if (this.best() !== pipe) break;
        await this._nap(1000);
      }
      if (job.doneMsg) return this._finish(job, pipe);
      if (!job.reply) continue;

      let pos = Math.min(Math.max(0, Number(job.reply.at) || 0), job.total);
      job.acked = Math.max(job.acked, pos);
      let moved = false;
      while (pos < job.total) {
        if (!(await this._room(job, pipe, pos))) { moved = true; break; }
        const bytes = await src.read(pos, Math.min(pipe.chunk, job.total - pos));
        this._check(job);
        if (this.best() !== pipe || !pipe.send(bytes)) { moved = true; break; }
        pos += bytes.byteLength;
      }
      if (moved) continue;
      const sha = await hash;
      this._check(job);
      if (this.best() !== pipe) continue;
      pipe.send(JSON.stringify({ t: 'end', seq: job.seq, h, sha }));
      while (!job.doneMsg) {
        this._check(job);
        if (this.best() !== pipe) break;
        await this._nap(1000);
      }
      if (job.doneMsg) return this._finish(job, pipe);
    }
  }

  _finish(job, pipe) {
    const m = job.doneMsg;
    if (!m.ok) {
      throw fail(m.why === 'hash' ? 'It arrived damaged (checksum mismatch). Send it again.' : 'The other phone couldn’t save it.', { hard: true });
    }
    job.acked = job.total;
    job.verified = m.verified;
    job.via = this._label(pipe);
    job.seconds = (performance.now() - job.started) / 1000;
  }

  _txReject(m) {
    const job = this.tx;
    if (!job || m.seq !== job.seq || job.abort) return;
    const why = {
      'too-big': 'It’s too big for the other phone (1 GB max).',
      bad: 'The other phone rejected it as garbled.',
      cancel: `${fmtNum(this.remote)} cancelled it.`,
    }[m.why] || 'The other phone refused it.';
    job.abort = fail(why, { cancelled: m.why === 'cancel', hard: m.why !== 'cancel' });
    this._wake();
  }

  // ---------- receiving ----------

  _rxFile(m, pipe) {
    const seq = Number(m.seq);
    const h = Number(m.h);
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(h)) return;
    if (this.rxDone.has(seq)) {
      const r = this.rxDone.get(seq);
      if (r) this._ctl({ t: 'done', seq, ...r }, pipe);
      return;
    }
    if (this.rxRefused.has(seq)) { this._ctl({ t: 'reject', seq, why: 'cancel' }, pipe); return; }
    const cur = this.rx;
    if (cur && cur.seq === seq) { // the sender moved to another pipe: tell it where to carry on
      if (h <= cur.h) return;
      cur.h = h;
      cur.pipe = pipe;
      this._ctl({ t: 'have', seq, h, at: cur.got }, pipe);
      return;
    }
    if (seq <= this.rxMaxSeq) return;
    this.rxMaxSeq = seq;
    const size = Number(m.size);
    const pv = Number(m.pv) || 0;
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(pv) || pv < 0 || pv > MAX_PREVIEW) {
      this.rxRefused.add(seq);
      this._ctl({ t: 'reject', seq, why: 'bad' }, pipe);
      return;
    }
    if (size > MAX_FILE) {
      this.rxRefused.add(seq);
      this._ctl({ t: 'reject', seq, why: 'too-big' }, pipe);
      this._notice(`${fmtNum(this.remote)} tried to send a file over 1 GB. That’s too big for a phone fax.`, 'err');
      return;
    }
    if (cur) { // the sender gave up on the previous one
      this.rx = null;
      cur.failed = true;
      this._emit('rx-fail', { rx: cur, message: 'Interrupted.' });
    }
    const total = pv + size;
    const rx = {
      seq, h, pipe, size, pv, total,
      name: cleanName(m.name),
      type: cleanType(m.type),
      mod: Number(m.mod) || Date.now(),
      pages: Math.max(0, Number(m.pages) || 0),
      got: 0,
      pvParts: [],
      parts: [],
      chunks: [],
      chunkBytes: 0,
      lastAck: 0,
      ackEvery: Math.min(256 * 1024, Math.max(32 * 1024, Math.floor(total / 40))),
      from: this.remote,
      started: performance.now(),
      complete: false,
      failed: false,
      finishing: false,
    };
    this.rx = rx;
    this._emit('rx-start', { rx });
    if (!pv) this._emit('rx-preview', { rx, blob: null });
    this._ctl({ t: 'have', seq, h, at: 0 }, pipe);
  }

  _rxBytes(data, pipe) {
    const rx = this.rx;
    if (!rx || rx.pipe !== pipe || rx.finishing) return;
    let u = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    if (rx.got + u.byteLength > rx.total) { this._rxFail(rx, 'The fax came through garbled.', 'bad'); return; }
    if (rx.got < rx.pv) {
      const take = Math.min(rx.pv - rx.got, u.byteLength);
      rx.pvParts.push(u.slice(0, take));
      rx.got += take;
      u = u.subarray(take);
      if (rx.got === rx.pv) {
        const blob = new Blob(rx.pvParts);
        rx.pvParts = [];
        this._emit('rx-preview', { rx, blob });
      }
    }
    if (u.byteLength) {
      rx.chunks.push(u);
      rx.chunkBytes += u.byteLength;
      rx.got += u.byteLength;
      if (rx.chunkBytes >= SPILL) { // let the browser keep big files out of the JS heap
        rx.parts.push(new Blob(rx.chunks));
        rx.chunks = [];
        rx.chunkBytes = 0;
      }
    }
    if (rx.got - rx.lastAck >= rx.ackEvery || rx.got === rx.total) {
      rx.lastAck = rx.got;
      this._ctl({ t: 'ack', seq: rx.seq, at: rx.got }, pipe);
    }
  }

  async _rxEnd(m, pipe) {
    const rx = this.rx;
    if (!rx || m.seq !== rx.seq || m.h !== rx.h || rx.pipe !== pipe || rx.finishing) return;
    if (rx.got !== rx.total) { this._rxFail(rx, 'Part of the fax went missing on the way.', 'bad'); return; }
    rx.finishing = true;
    this.rxDone.set(rx.seq, null); // checking…
    const file = new File([...rx.parts, ...rx.chunks], rx.name, { type: rx.type, lastModified: rx.mod });
    rx.parts = null;
    rx.chunks = null;
    let verified = null;
    if (typeof m.sha === 'string' && canHash() && file.size <= HASH_MAX) {
      try { verified = (await sha256(file)) === m.sha; } catch { verified = null; }
    }
    if (this.rx !== rx) return; // cancelled or hung up while checking
    this.rx = null;
    const result = verified === false ? { ok: false, why: 'hash' } : { ok: true, verified };
    this.rxDone.set(rx.seq, result);
    this._ctl({ t: 'done', seq: rx.seq, ...result });
    if (!result.ok) {
      rx.failed = true;
      this._emit('rx-fail', { rx, message: 'It arrived damaged (checksum mismatch). Ask them to send it again.' });
      return;
    }
    rx.complete = true;
    rx.via = this._label(pipe);
    rx.seconds = (performance.now() - rx.started) / 1000;
    this._emit('rx-done', { rx, file, verified });
  }

  _rxFail(rx, message, why, cancelled = false) {
    if (this.rx === rx) this.rx = null;
    rx.failed = true;
    this.rxRefused.add(rx.seq);
    this.rxDone.delete(rx.seq);
    if (why) this._ctl({ t: 'reject', seq: rx.seq, why });
    this._emit('rx-fail', { rx, message, cancelled });
  }

  _rxStop(m) {
    const rx = this.rx;
    if (!rx || m.seq !== rx.seq) return;
    this.rx = null;
    rx.failed = true;
    this._emit('rx-fail', { rx, message: `${fmtNum(this.remote)} cancelled the fax.`, cancelled: true });
  }

  cancelRx() {
    if (this.rx) this._rxFail(this.rx, 'You cancelled the fax.', 'cancel', true);
  }
}
