// The phone line.
//
// 1. Each phone claims its fax ID (a username like "aditya") on a signaling server (PeerJS).
//    The server only introduces the two phones; it never sees the files.
// 2. Calling a fax ID opens a WebRTC data channel straight between the phones (DTLS-encrypted).
// 3. Both phones prove who they are with their device keys (see identity.js) before anything is sent.
// 4. Files go down the channel in 16 KB chunks with back-pressure, then get a SHA-256 check.
//
// Wire protocol on the channel: JSON text frames for control, binary frames for bytes.
//   both sides first → {t:'hello', id, pub, nonce}, then {t:'proof', sig}
//   {t:'accept'} | {t:'decline', why} | {t:'bye'}
//   {t:'file', id, name, type, size, modified, pages, previewSize}  then previewSize bytes of PNG,
//   then size bytes of file, then {t:'end', id, sha}
//   receiver → {t:'ack', id, got} every few percent, {t:'done', id, ok, verified}
//   either side → {t:'cancel', id, why}

import { SIGNAL, ICE_SERVERS } from './config.js';
import {
  normId, isValidId, idProblem, fmtId, suggestId, loadIdentity, signProof, checkProof,
  dtlsFingerprint, pinnedKey, rememberContact, replaceKey,
} from './identity.js';

export { fmtId };

const PREFIX = 'pocketfax-id-';
const CHUNK = 16 * 1024;          // safe message size on every browser
const READ_BLOCK = 1024 * 1024;   // read the file 1 MB at a time
const HIGH_WATER = 1024 * 1024;   // pause when this much is queued in the channel…
const LOW_WATER = 256 * 1024;     // …and resume once it drains to this
const HASH_MAX = 256 * 1024 * 1024;
const MAX_PREVIEW = 2 * 1024 * 1024;
const DIAL_TIMEOUT = 40_000;
const ANSWER_TIMEOUT = 60_000;
const PROOF_TIMEOUT = 10_000;
export const MAX_FILE = 1024 * 1024 * 1024; // 1 GB: received files are held in memory
const TRUST_OK = new Set(['verified', 'new', 'unverified']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newToken = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
const newId = newToken;

function saveId(id) { try { localStorage.setItem('pf.faxid', id); } catch {} }
function savedId() { try { return localStorage.getItem('pf.faxid') || ''; } catch { return ''; } }

function cleanName(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 180);
  return s || 'fax';
}
function cleanType(v) {
  const s = String(v ?? '').toLowerCase().slice(0, 100);
  return /^[a-z0-9][\w.+-]*\/[\w.+-]+$/.test(s) ? s : '';
}
async function sha256(blob) {
  const buf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const canHash = () => !!(window.crypto && crypto.subtle);
const cancelled = (msg = 'Cancelled.') => Object.assign(new Error(msg), { cancelled: true });

export class Line extends EventTarget {
  constructor() {
    super();
    this.peer = null;
    this.faxId = '';
    this.me = null;          // this phone's device key; null without HTTPS
    this.token = newToken(); // goes in the QR link: whoever scans it is answered automatically
    this.conn = null;
    this.remote = '';
    this.hs = null;          // identity handshake of the current call
    this.trust = '';         // verified | new | unverified | approved
    this.state = 'starting'; // starting | idle | dialing | waiting | answering | ringing | connected
    this.online = false;     // connected to the signaling server
    this.rx = null;          // file coming in
    this.tx = null;          // file going out
    this.outbox = [];
    this._timer = 0;
    this._retry = 0;
    addEventListener('pagehide', () => this.hangup(true));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this._reconnect(true); });
  }

  _emit(type, detail = {}) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  _set(state, remote = this.remote) {
    this.state = state;
    this.remote = remote;
    this._emit('state', { state, remote });
  }

  // ---------- switchboard ----------

  /** Claim this phone's fax ID: the saved one, or a random suggestion on first visit. */
  async start() {
    if (!window.Peer) throw new Error('The connection library did not load. Check your internet and reload.');
    if (!this.me) this.me = await loadIdentity();
    const saved = isValidId(savedId()) ? savedId() : '';
    let id = saved || suggestId();
    let note = '';
    for (let attempt = 0; ; attempt++) {
      try {
        await this._register(id);
        break;
      } catch (err) {
        if (err?.type !== 'unavailable-id' || attempt >= 6) throw err;
        if (id === saved && attempt < 2) { await sleep(1500); continue; } // our own ID, still held by a reload a moment ago
        if (id === saved) note = `${fmtId(saved)} is open on another tab or phone right now, so this tab got a temporary fax ID.`;
        id = suggestId();
      }
    }
    if (!saved) saveId(id);
    this.online = true;
    this._set('idle', '');
    this._emit('ready', { id: this.faxId, fresh: !saved, note });
  }

  /** Switch to a new fax ID. Throws an Error with a friendly message if it can't. */
  async rename(raw) {
    const id = normId(raw);
    const problem = idProblem(id);
    if (problem) throw new Error(problem);
    if (id === this.faxId) return;
    if (this.conn) throw new Error('Hang up first, then change your fax ID.');
    const old = this.peer;
    try {
      await this._register(id);
    } catch (err) {
      throw new Error(err?.type === 'unavailable-id' ? `${fmtId(id)} is taken right now. Try another.` : 'Couldn’t reach the switchboard. Try again.');
    }
    try { old?.destroy(); } catch {}
    saveId(id);
    this.online = true;
    this._set('idle', '');
    this._emit('ready', { id, renamed: true });
  }

  _register(id) {
    return new Promise((resolve, reject) => {
      const opts = { debug: 1, ...(SIGNAL || {}) };
      if (ICE_SERVERS) opts.config = { iceServers: ICE_SERVERS };
      const peer = new window.Peer(PREFIX + id, opts);
      const timer = setTimeout(() => fail(new Error('The switchboard did not answer.')), 20_000);
      const ok = () => {
        clearTimeout(timer);
        peer.off('error', fail);
        this.peer = peer;
        this.faxId = id;
        this._wire(peer);
        resolve();
      };
      const fail = (err) => {
        clearTimeout(timer);
        peer.off('open', ok);
        peer.off('error', fail);
        peer.destroy();
        reject(err);
      };
      peer.once('open', ok);
      peer.once('error', fail);
    });
  }

  // Every handler checks it still belongs to the current peer: after a rename the old one is destroyed.
  _wire(peer) {
    peer.on('connection', (conn) => { if (this.peer === peer) this._incoming(conn); else conn.close(); });
    peer.on('error', (err) => { if (this.peer === peer) this._peerError(err); });
    peer.on('disconnected', () => {
      if (this.peer !== peer || peer.destroyed) return;
      this.online = false;
      this._emit('signal', { online: false });
      this._reconnect();
    });
    peer.on('open', () => { // fires again after a successful reconnect
      if (this.peer !== peer) return;
      this.online = true;
      this._retry = 0;
      this._emit('signal', { online: true });
    });
  }

  _reconnect(now = false) {
    clearTimeout(this._rt);
    const peer = this.peer;
    if (!peer || peer.destroyed || !peer.disconnected) return;
    const wait = now ? 0 : Math.min(15_000, 1000 * 2 ** this._retry++);
    this._rt = setTimeout(() => {
      if (this.peer === peer && peer.disconnected && !peer.destroyed) {
        try { peer.reconnect(); } catch { this._reconnect(); }
      }
    }, wait);
  }

  _peerError(err) {
    const type = err?.type;
    if (type === 'peer-unavailable') {
      if (this.state === 'dialing') this._end(`Nobody is on ${fmtId(this.remote)} right now. Check the fax ID, and keep Pocket Fax open on the other phone.`, true);
      return;
    }
    if (['network', 'server-error', 'socket-error', 'socket-closed', 'disconnected'].includes(type)) {
      this.online = false;
      this._emit('signal', { online: false });
      this._reconnect();
      return;
    }
    if (type === 'unavailable-id') {
      this._emit('error', { message: `Someone took ${fmtId(this.faxId)} while you were offline. Reload, or pick another fax ID.` });
      return;
    }
    if (type === 'browser-incompatible') {
      this._emit('error', { message: 'This browser can’t make direct connections. Try Chrome, Safari or Firefox.' });
      return;
    }
    if (type === 'webrtc') {
      if (this.conn) this._end('The direct connection failed. Try putting both phones on the same Wi-Fi.', true);
      return;
    }
    this._emit('error', { message: err?.message || String(err) });
  }

  // ---------- calls ----------

  dial(raw, token = '') {
    const id = normId(raw);
    const problem = idProblem(id);
    if (problem) return this._emit('error', { message: problem });
    if (id === this.faxId) return this._emit('error', { message: 'That’s this phone’s own fax ID. Enter the other phone’s.' });
    if (this.conn) return this._emit('error', { message: 'Hang up first.' });
    if (!this.peer || this.peer.disconnected) return this._emit('error', { message: 'No dial tone yet: still reaching the switchboard.' });
    const conn = this.peer.connect(PREFIX + id, {
      reliable: true,
      serialization: 'raw',
      metadata: { v: 2, from: this.faxId, k: String(token).slice(0, 32) },
    });
    if (!conn) return this._emit('error', { message: 'Could not place the call. Try again.' });
    this._adopt(conn, id);
    this._set('dialing', id);
    conn.on('open', () => {
      if (this.conn !== conn || this.state !== 'dialing') return;
      this._set('waiting', id);
      clearTimeout(this._timer);
      this._timer = setTimeout(() => {
        if (this.conn === conn && this.state === 'waiting') this._end(`${fmtId(id)} didn’t answer.`, true);
      }, ANSWER_TIMEOUT);
      const hs = this._handshake(conn);
      hs.trust.then((result) => {
        if (this.hs !== hs) return;
        if (result === 'invalid') { this._end(`${fmtId(id)} failed the identity check. Hung up to keep your files safe.`, true); return; }
        if (result === 'changed') { this._emit('trust-check', { id }); return; } // wait for the user's decision
        this._maybeConnect();
      });
    });
    this._timer = setTimeout(() => {
      if (this.conn === conn && this.state === 'dialing') {
        this._end(`Couldn’t reach ${fmtId(id)}. Some mobile networks block direct connections: try both phones on the same Wi-Fi.`, true);
      }
    }, DIAL_TIMEOUT);
  }

  _incoming(conn) {
    const meta = conn.metadata || {};
    const from = normId(meta.from);
    if (conn.serialization !== 'raw' || meta.v !== 2 || !isValidId(from)) { conn.close(); return; }
    if (this.conn) { // line busy
      conn.on('open', () => {
        try { conn.send(JSON.stringify({ t: 'decline', why: 'busy' })); } catch {}
        setTimeout(() => conn.close(), 400);
      });
      return;
    }
    const auto = typeof meta.k === 'string' && meta.k.length > 0 && meta.k === this.token;
    this._adopt(conn, from);
    this._set('answering', from);
    conn.on('open', () => {
      if (this.conn !== conn) return;
      const hs = this._handshake(conn);
      hs.trust.then((result) => {
        if (this.conn !== conn || this.hs !== hs) return;
        if (result === 'invalid') {
          this.decline('unverified');
          this._emit('error', { message: `A call claiming to be ${fmtId(from)} failed the identity check and was rejected.` });
          return;
        }
        if (auto) { this.accept(); return; } // they scanned this phone's QR code just now
        this._set('ringing', from);
        this._emit('ring', { from, trust: result });
        clearTimeout(this._timer);
        this._timer = setTimeout(() => {
          if (this.conn === conn && this.state === 'ringing') this.decline('missed');
        }, ANSWER_TIMEOUT);
      });
    });
    this._timer = setTimeout(() => { // the direct connection never came up
      if (this.conn === conn && !conn.open) this._end('', false);
    }, DIAL_TIMEOUT);
  }

  _adopt(conn, remote) {
    this.conn = conn;
    this.remote = remote;
    conn.on('data', (d) => { if (this.conn === conn) this._data(d); });
    conn.on('close', () => { if (this.conn === conn) this._end(this.state === 'connected' ? 'The line went dead.' : '', this.state === 'connected'); });
    conn.on('error', (e) => {
      if (this.conn !== conn) return;
      const type = e?.type;
      if (type === 'not-open-yet' || type === 'message-too-big') return;
      this._end(type === 'negotiation-failed'
        ? 'The direct connection failed. Some networks block it: try both phones on the same Wi-Fi.'
        : 'The line went dead.', true);
    });
  }

  // ---------- who's on the other end ----------
  // Both phones send hello (fax ID, public key, fresh challenge), then sign the other's challenge
  // together with the DTLS fingerprints of this very connection. Result:
  //   verified   – same device as last time        new        – first call with this fax ID
  //   unverified – no HTTPS on one side, can't tell  changed    – a DIFFERENT device than last time
  //   invalid    – the proof is forged: hang up

  _handshake(conn) {
    const hs = { conn, nonce: newToken() + newToken(), remotePub: null, fp: null, result: '', approved: false, accepted: false };
    hs.trust = new Promise((r) => { hs.settle = (v) => { if (!hs.result) { hs.result = v; r(v); } }; });
    hs.proofSent = new Promise((r) => { hs.sentProof = r; });
    this.hs = hs;
    this._send({ t: 'hello', id: this.faxId, pub: this.me?.spki || null, nonce: hs.nonce });
    hs.timer = setTimeout(() => {
      hs.sentProof();
      hs.settle(pinnedKey(this.remote) ? 'changed' : 'unverified');
    }, PROOF_TIMEOUT);
    hs.trust.then(() => clearTimeout(hs.timer));
    return hs;
  }

  _dtls(conn) {
    const pc = conn.peerConnection;
    return { local: dtlsFingerprint(pc?.localDescription?.sdp), remote: dtlsFingerprint(pc?.remoteDescription?.sdp) };
  }

  async _onHello(m) {
    const hs = this.hs;
    if (!hs || hs.gotHello) return;
    hs.gotHello = true;
    if (normId(m.id) !== this.remote) {
      this._end(`The other phone didn’t identify as ${fmtId(this.remote)}. Hung up to be safe.`, true);
      return;
    }
    hs.remotePub = typeof m.pub === 'string' && m.pub.length < 400 ? m.pub : null;
    const d = this._dtls(hs.conn);
    let sig = null;
    if (this.me && typeof m.nonce === 'string' && d.local && d.remote) {
      try {
        sig = await signProof(this.me, { signer: this.faxId, verifier: this.remote, nonce: m.nonce.slice(0, 64), signerDtls: d.local, verifierDtls: d.remote });
      } catch { sig = null; }
    }
    if (this.hs !== hs) return;
    this._send({ t: 'proof', sig });
    hs.sentProof();
  }

  async _onProof(m) {
    const hs = this.hs;
    if (!hs || !hs.gotHello || hs.gotProof) return;
    hs.gotProof = true;
    const pinned = pinnedKey(this.remote);
    const d = this._dtls(hs.conn);
    let result;
    if (!this.me) {
      result = 'unverified'; // this phone can't check without HTTPS
    } else if (typeof m.sig !== 'string' || !hs.remotePub || !d.local || !d.remote) {
      result = pinned ? 'changed' : 'unverified';
    } else {
      const fp = await checkProof(hs.remotePub, m.sig, { signer: this.remote, verifier: this.faxId, nonce: hs.nonce, signerDtls: d.remote, verifierDtls: d.local });
      if (!fp) result = 'invalid';
      else {
        hs.fp = fp;
        result = !pinned ? 'new' : pinned === fp ? 'verified' : 'changed';
      }
    }
    if (this.hs === hs) hs.settle(result);
  }

  _maybeConnect() {
    const hs = this.hs;
    if (!hs || this.state !== 'waiting' || !hs.accepted || !hs.result) return;
    if (!TRUST_OK.has(hs.result) && !hs.approved) return;
    this._connected();
  }

  /** After the "different device" warning, the caller chose to trust the new device. */
  trustRemote() {
    const hs = this.hs;
    if (!hs || hs.result !== 'changed') return;
    hs.approved = true;
    replaceKey(this.remote, hs.fp);
    this._maybeConnect();
  }

  async accept() {
    const hs = this.hs;
    if (!this.conn || !hs || (this.state !== 'ringing' && this.state !== 'answering')) return;
    if (hs.result === 'changed' && !hs.approved) { // answering a warned call means trusting the new device
      hs.approved = true;
      replaceKey(this.remote, hs.fp);
    }
    await hs.proofSent;
    if (this.hs !== hs || !this.conn) return;
    this._send({ t: 'accept' });
    this._connected();
  }

  decline(why = 'declined') {
    if (!this.conn) return;
    this._send({ t: 'decline', why });
    const c = this.conn;
    this._reset();
    this._emit('hangup', { message: why === 'missed' ? 'Missed call.' : '' });
    setTimeout(() => { try { c.close(); } catch {} }, 400);
  }

  hangup(fast = false) {
    if (!this.conn) return;
    this._send({ t: 'bye' });
    const c = this.conn;
    this._reset();
    if (fast) { try { c.close(); } catch {} return; }
    this._emit('hangup', { message: 'Hung up.' });
    setTimeout(() => { try { c.close(); } catch {} }, 250);
  }

  _connected() {
    clearTimeout(this._timer);
    const hs = this.hs;
    this.trust = hs?.approved ? 'approved' : hs?.result || 'unverified';
    rememberContact(this.remote, hs?.fp);
    this._set('connected', this.remote);
    this._emit('connected', { remote: this.remote, trust: this.trust });
    this._pump();
  }

  _reset() {
    clearTimeout(this._timer);
    const { tx, rx } = this;
    if (this.hs) clearTimeout(this.hs.timer);
    this.hs = null;
    this.trust = '';
    this.conn = null;
    this.rx = null;
    if (tx) { tx.reason = 'The line dropped.'; tx.hard = true; tx.cancelled = true; tx.fail?.(new Error(tx.reason)); }
    if (rx) { rx.failed = true; this._emit('rx-fail', { rx, message: 'The line dropped mid-fax.' }); }
    this._set('idle', '');
  }

  _end(message, isError) {
    const c = this.conn;
    this._reset();
    try { c?.close(); } catch {}
    this._emit('hangup', { message, error: !!isError });
  }

  _send(obj) {
    const c = this.conn;
    if (!c || !c.open) return false;
    try { c.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  // ---------- incoming bytes ----------

  _data(d) {
    if (typeof d === 'string') {
      let m;
      try { m = JSON.parse(d); } catch { return; }
      if (m && typeof m === 'object') this._msg(m);
    } else if (d instanceof ArrayBuffer) {
      this._chunk(d);
    } else if (ArrayBuffer.isView(d)) {
      this._chunk(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
    }
  }

  _msg(m) {
    switch (m.t) {
      case 'hello': this._onHello(m); break;
      case 'proof': this._onProof(m); break;
      case 'accept':
        if (this.state === 'waiting' && this.hs) { this.hs.accepted = true; this._maybeConnect(); }
        break;
      case 'decline': {
        const who = fmtId(this.remote);
        const why = {
          busy: `${who} is busy on another call.`,
          missed: `${who} didn’t answer.`,
          unverified: `${who} couldn’t verify this phone and rejected the call.`,
        }[m.why] || `${who} declined the call.`;
        this._end(why, true);
        break;
      }
      case 'bye':
        this._end(`${fmtId(this.remote)} hung up.`, false);
        break;
      case 'file': this._rxStart(m); break;
      case 'end': this._rxEnd(m); break;
      case 'ack':
        if (this.tx && m.id === this.tx.id) this.tx.acked = Math.max(this.tx.acked, Math.min(this.tx.file.size, Number(m.got) || 0));
        break;
      case 'done':
        if (this.tx && m.id === this.tx.id) this.tx.finish?.(m);
        break;
      case 'cancel': this._remoteCancel(m); break;
      default: break;
    }
  }

  _rxStart(m) {
    if (this.state !== 'connected') { this._send({ t: 'cancel', id: String(m.id || '').slice(0, 40), why: 'not-ready' }); return; }
    if (this.rx) { const old = this.rx; this.rx = null; old.failed = true; this._emit('rx-fail', { rx: old, message: 'Interrupted.' }); }
    const id = String(m.id || '').slice(0, 40);
    const size = Number(m.size);
    const previewSize = Number(m.previewSize) || 0;
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(previewSize) || previewSize < 0 || previewSize > MAX_PREVIEW) {
      this._send({ t: 'cancel', id, why: 'bad' });
      return;
    }
    if (size > MAX_FILE) {
      this._send({ t: 'cancel', id, why: 'too-big' });
      this._emit('notice', { message: `${fmtId(this.remote)} tried to send a file over 1 GB. That’s too big for a phone fax.` });
      return;
    }
    const rx = {
      id,
      name: cleanName(m.name),
      type: cleanType(m.type),
      size,
      modified: Number(m.modified) || Date.now(),
      pages: Math.max(0, Number(m.pages) || 0),
      previewSize,
      previewGot: 0,
      previewParts: [],
      parts: [],
      got: 0,
      lastAck: 0,
      ackEvery: Math.min(1024 * 1024, Math.max(64 * 1024, Math.floor(size / 24))),
      from: this.remote,
      complete: false,
      failed: false,
    };
    this.rx = rx;
    this._emit('rx-start', { rx });
    if (!previewSize) this._emit('rx-preview', { rx, blob: null });
  }

  _chunk(buf) {
    const rx = this.rx;
    if (!rx) return; // leftovers of a cancelled fax
    if (rx.previewGot < rx.previewSize) {
      rx.previewParts.push(buf);
      rx.previewGot += buf.byteLength;
      if (rx.previewGot > rx.previewSize) { this._rxFail(rx, 'The fax came through garbled.'); return; }
      if (rx.previewGot === rx.previewSize) {
        const blob = new Blob(rx.previewParts, { type: 'image/png' });
        rx.previewParts = [];
        this._emit('rx-preview', { rx, blob });
      }
      return;
    }
    rx.parts.push(buf);
    rx.got += buf.byteLength;
    if (rx.got > rx.size) { this._rxFail(rx, 'The fax came through garbled.'); return; }
    if (rx.got - rx.lastAck >= rx.ackEvery) {
      rx.lastAck = rx.got;
      this._send({ t: 'ack', id: rx.id, got: rx.got });
    }
  }

  _rxFail(rx, message) {
    if (this.rx === rx) this.rx = null;
    rx.failed = true;
    this._send({ t: 'cancel', id: rx.id, why: 'bad' });
    this._emit('rx-fail', { rx, message });
  }

  async _rxEnd(m) {
    const rx = this.rx;
    if (!rx || m.id !== rx.id) return;
    this.rx = null;
    if (rx.got !== rx.size || rx.previewGot !== rx.previewSize) {
      rx.failed = true;
      this._send({ t: 'done', id: rx.id, ok: false });
      this._emit('rx-fail', { rx, message: 'Part of the fax went missing on the way.' });
      return;
    }
    const file = new File(rx.parts, rx.name, { type: rx.type, lastModified: rx.modified });
    rx.parts = null;
    let verified = null;
    if (typeof m.sha === 'string' && canHash() && file.size <= HASH_MAX) {
      try { verified = (await sha256(file)) === m.sha; } catch { verified = null; }
    }
    if (verified === false) {
      rx.failed = true;
      this._send({ t: 'done', id: rx.id, ok: false });
      this._emit('rx-fail', { rx, message: 'The file arrived damaged (checksum mismatch). Ask them to send it again.' });
      return;
    }
    this._send({ t: 'done', id: rx.id, ok: true, verified });
    this._emit('rx-done', { rx, file, verified });
  }

  cancelRx() {
    const rx = this.rx;
    if (!rx) return;
    this.rx = null;
    rx.failed = true;
    this._send({ t: 'cancel', id: rx.id });
    this._emit('rx-fail', { rx, message: 'You cancelled the fax.', cancelled: true });
  }

  _remoteCancel(m) {
    if (this.rx && m.id === this.rx.id) {
      const rx = this.rx;
      this.rx = null;
      rx.failed = true;
      this._emit('rx-fail', { rx, message: `${fmtId(this.remote)} cancelled the fax.`, cancelled: true });
    }
    if (this.tx && m.id === this.tx.id) {
      const why = {
        'too-big': 'It’s too big for the other phone (1 GB max).',
        bad: 'The other phone rejected it as garbled.',
        'not-ready': 'The other phone wasn’t ready yet. Send it again.',
      }[m.why] || 'The other phone cancelled it.';
      this.tx.reason = why;
      this.tx.hard = m.why in { 'too-big': 1, bad: 1, 'not-ready': 1 }; // a failure, not a choice
      this.tx.cancelled = true;
      this.tx.fail?.(Object.assign(new Error(why), { cancelled: !this.tx.hard }));
    }
  }

  // ---------- outgoing bytes ----------

  /** job: { id, file, preview: Promise<{blob, pages}|null> } */
  enqueue(file, preview) {
    const job = { id: newId(), file, preview, acked: 0, cancelled: false, done: false };
    this.outbox.push(job);
    this._emit('queue', {});
    this._pump();
    return job;
  }

  // Cancel the fax being sent, or remove a waiting one from the tray.
  cancelTx(job = this.tx) {
    if (!job) return;
    if (job === this.tx) {
      job.cancelled = true;
      this._send({ t: 'cancel', id: job.id });
      job.fail?.(cancelled());
    } else {
      const i = this.outbox.indexOf(job);
      if (i >= 0) this.outbox.splice(i, 1);
      job.cancelled = true;
      this._emit('queue', {});
    }
  }

  async _pump() {
    if (this.tx || this.state !== 'connected' || !this.outbox.length) return;
    const job = this.outbox.shift();
    const conn = this.conn;
    this.tx = job;
    try {
      await this._transmit(job, conn);
      job.done = true;
      this._emit('tx-done', { job });
    } catch (err) {
      job.cancelled = true;
      this._emit('tx-fail', { job, message: err?.message || 'Sending failed.', cancelled: !!err?.cancelled });
    } finally {
      this.tx = null;
      this._emit('queue', {});
      setTimeout(() => this._pump(), 0);
    }
  }

  _check(conn, job) {
    if (job.cancelled) throw Object.assign(new Error(job.reason || 'Cancelled.'), { cancelled: !job.hard });
    if (this.conn !== conn || !conn.open) throw new Error('The line dropped.');
  }

  async _room(dc, conn, job) {
    this._check(conn, job);
    if (dc.bufferedAmount <= HIGH_WATER) return;
    await new Promise((resolve) => {
      const go = () => {
        clearInterval(poll);
        dc.removeEventListener('bufferedamountlow', go);
        resolve();
      };
      dc.addEventListener('bufferedamountlow', go);
      const poll = setInterval(() => {
        if (dc.readyState !== 'open' || dc.bufferedAmount <= LOW_WATER || job.cancelled || this.conn !== conn) go();
      }, 100);
    });
    this._check(conn, job);
  }

  async _transmit(job, conn) {
    const { file } = job;
    const answer = new Promise((resolve, reject) => {
      job.finish = (m) => (m.ok ? resolve(m) : reject(new Error('The other phone couldn’t save it.')));
      job.fail = reject;
    });
    answer.catch(() => {}); // handled below; avoids an "unhandled rejection" if we bail out early

    const pv = await Promise.resolve(job.preview).catch(() => null);
    const previewBytes = pv?.blob && pv.blob.size <= MAX_PREVIEW ? new Uint8Array(await pv.blob.arrayBuffer()) : null;
    this._check(conn, job);

    const dc = conn.dataChannel;
    dc.bufferedAmountLowThreshold = LOW_WATER;
    const hash = canHash() && file.size <= HASH_MAX ? sha256(file).catch(() => null) : Promise.resolve(null);

    this._send({
      t: 'file',
      id: job.id,
      name: file.name,
      type: file.type,
      size: file.size,
      modified: file.lastModified,
      pages: pv?.pages || 0,
      previewSize: previewBytes ? previewBytes.byteLength : 0,
    });
    this._emit('tx-start', { job });

    if (previewBytes) {
      for (let i = 0; i < previewBytes.byteLength; i += CHUNK) {
        await this._room(dc, conn, job);
        conn.send(previewBytes.slice(i, i + CHUNK).buffer);
      }
    }
    for (let off = 0; off < file.size;) {
      const block = await file.slice(off, off + READ_BLOCK).arrayBuffer();
      if (!block.byteLength) throw new Error('Could not read the file.');
      for (let i = 0; i < block.byteLength; i += CHUNK) {
        await this._room(dc, conn, job);
        conn.send(block.slice(i, i + CHUNK));
      }
      off += block.byteLength;
    }
    const sha = await hash;
    this._check(conn, job);
    this._send({ t: 'end', id: job.id, sha });
    const res = await answer;
    job.acked = file.size;
    job.verified = res.verified;
  }
}
