// The switchboard.
//
// It hands out fax numbers, rings phones, tells contacts when each other come online,
// passes WebRTC set-up messages between two phones on a call, and relays the call's
// bytes when the phones can't reach each other directly. Relayed bytes are end-to-end
// encrypted by the phones, so the switchboard only ever forwards ciphertext. It never
// stores files.
//
// The same code runs on Node.js (server/node.js) and in a Cloudflare Durable Object
// (worker/index.js). Each runtime wraps its sockets as a "conn":
//   { send(textOrBytes), close(code, reason), save(), meta, ip }
// `meta` holds everything the hub knows about one phone, and `save()` persists it with
// the socket, so a Durable Object can rebuild its maps after it wakes from hibernation.
//
// Phone → switchboard (JSON text unless noted)
//   hello  {num?, key?, watch?, peer?}   first message: claim your number (or get a new one)
//   watch  {nums}                         numbers in your fax book (presence is mutual)
//   call   {to, k?}                       ring a number; k = QR auto-answer token
//   answer {to} / decline {to, why}       answer or turn down a ring from `to`
//   hangup                                end the call or stop ringing
//   sig    {d}                            set-up data for the other phone on the call
//   wait   {num} / unwait                 tell me when `num` comes online
//   <binary>                              relayed to the other phone on the call
//   "ping"                                → "pong" (keep-alive)
//
// Switchboard → phone
//   welcome {num, key?, renewed, ice, online}
//   ringing {num} | unknown {num} | offline {num} | busy {num}
//   ring {from, k} | cancelled {from} | declined {from, why}
//   paired {with, rejoin} | away {num} | hungup {from}
//   sig {from, d} | presence {num, on} | online {num} | replaced | error {code}

export const NUM_RE = /^[1-9]\d{5}$/;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_TEXT = 64 * 1024;
const MAX_BINARY = 256 * 1024;
const MAX_WATCH = 100;
const DAY = 86_400_000;
const STALE = 400 * DAY;     // a number unused this long can be handed out again
const NEW_PER_HOUR = 30;     // new numbers per IP address per hour (default)
const CALLS_PER_MIN = 15;    // calls per phone per minute (default)
const WHY = new Set(['busy', 'missed', 'declined']);

const enc = new TextEncoder();

async function sha256hex(text) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newKey() {
  let s = '';
  for (const b of crypto.getRandomValues(new Uint8Array(32))) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomNum() {
  return String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
}

export class Hub {
  /**
   * store: { get(num) → Promise<record|null>, put(num, record) → Promise }
   *        record = { h: sha256(key), c: created, s: last seen }
   * ice:   () → Promise<RTCIceServer[]>
   */
  constructor({ store, ice, now = () => Date.now(), newPerHour = NEW_PER_HOUR, callsPerMin = CALLS_PER_MIN }) {
    this.store = store;
    this.ice = ice;
    this.now = now;
    this.newPerHour = newPerHour;
    this.callsPerMin = callsPerMin;
    this.live = new Map();   // num → conn
    this.rings = new Map();  // callee num → caller num
    this.pairs = new Map();  // num → the other num on its call (both directions)
    this.waits = new Map();  // num → Set of nums waiting for it to come online
    this.newByIp = new Map();
  }

  // ---------- runtime hooks ----------

  open(conn) {
    conn.meta = conn.meta || {};
    conn.q = Promise.resolve();
  }

  /** Rebuild the maps for a socket that survived hibernation. */
  restore(conn) {
    this.open(conn);
    const m = conn.meta;
    if (!m.num) return;
    this.live.set(m.num, conn);
    if (m.calling) this.rings.set(m.calling, m.num);
    if (m.peer) { this.pairs.set(m.num, m.peer); this.pairs.set(m.peer, m.num); }
    if (m.wait) this._addWait(m.wait, m.num);
  }

  /** Messages from one socket are handled strictly in order. */
  message(conn, data) {
    conn.q = (conn.q || Promise.resolve()).then(() => this._handle(conn, data)).catch((err) => {
      console.error('hub: message failed', err);
    });
    return conn.q;
  }

  close(conn) {
    conn.q = (conn.q || Promise.resolve()).then(() => this._gone(conn)).catch((err) => {
      console.error('hub: close failed', err);
    });
    return conn.q;
  }

  // ---------- dispatch ----------

  async _handle(conn, data) {
    const me = conn.meta.num;
    if (typeof data !== 'string') { // relayed bytes for the other phone on the call
      if (!me || data.byteLength > MAX_BINARY) return;
      this._partner(conn)?.send(data);
      return;
    }
    if (data === 'ping') { conn.send('pong'); return; }
    if (data.length > MAX_TEXT) return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (!me) {
      if (msg.t === 'hello') await this._hello(conn, msg);
      return;
    }
    switch (msg.t) {
      case 'watch': this._watch(conn, msg.nums); break;
      case 'call': await this._call(conn, msg); break;
      case 'answer': this._answer(conn, msg); break;
      case 'decline': this._decline(conn, msg); break;
      case 'hangup': this._hangup(conn); break;
      case 'sig': this._sig(conn, msg); break;
      case 'wait': this._wait(conn, msg.num); break;
      case 'unwait': this._unwait(conn); break;
      default: break;
    }
  }

  // ---------- numbers ----------

  async _hello(conn, msg) {
    const now = this.now();
    const asked = NUM_RE.test(msg.num) ? msg.num : '';
    const key = typeof msg.key === 'string' && KEY_RE.test(msg.key) ? msg.key : '';
    let num = '';
    let fresh = '';

    if (asked && key) {
      const h = await sha256hex(key);
      const rec = await this.store.get(asked);
      if (rec && rec.h === h) {
        num = asked;
        if (now - (rec.s || 0) > DAY) await this.store.put(asked, { ...rec, s: now });
      } else if (!rec && this._allowNew(conn.ip, now)) {
        num = asked; // the switchboard's records were reset (e.g. a fresh disk): keep your number
        await this.store.put(asked, { h, c: now, s: now });
      }
    }
    if (!num) {
      if (!this._allowNew(conn.ip, now)) {
        this._tell(conn, { t: 'error', code: 'slow-down' });
        conn.close(4029, 'slow down');
        return;
      }
      for (let i = 0; i < 40 && !num; i++) {
        const n = randomNum();
        if (this.live.has(n)) continue;
        const rec = await this.store.get(n);
        if (!rec || now - (rec.s || 0) > STALE) num = n;
      }
      if (!num) {
        this._tell(conn, { t: 'error', code: 'full' });
        conn.close(4030, 'no free numbers');
        return;
      }
      fresh = newKey();
      await this.store.put(num, { h: await sha256hex(fresh), c: now, s: now });
    }

    let ice = [];
    try { ice = (await this.ice?.()) || []; } catch { ice = []; }

    // Everything below is synchronous, so no other message can see a half-joined phone.
    const old = this.live.get(num);
    if (old && old !== conn) { // the same phone opened Pocket Fax in another tab, or reloaded
      this._gone(old);
      this._tell(old, { t: 'replaced' });
      old.meta = {};
      old.close(4001, 'replaced');
    }
    conn.meta = { num, watch: this._cleanWatch(msg.watch, num), calling: null, peer: null, want: null, wait: null };
    this.live.set(num, conn);

    const online = conn.meta.watch.filter((n) => this._mutual(num, n));
    this._tell(conn, { t: 'welcome', num, key: fresh || undefined, renewed: !!asked && asked !== num, ice, online });
    for (const n of online) this._tell(this.live.get(n), { t: 'presence', num, on: true });

    // Phones that asked to be told when this one came online.
    const waiting = this.waits.get(num);
    if (waiting) {
      this.waits.delete(num);
      for (const w of waiting) {
        const wc = this.live.get(w);
        if (wc && wc.meta.wait === num) {
          wc.meta.wait = null;
          wc.save();
          this._tell(wc, { t: 'online', num });
        }
      }
    }

    // A call that was up when this phone lost its connection.
    const want = NUM_RE.test(msg.peer) && msg.peer !== num ? msg.peer : '';
    const partner = this.pairs.get(num);
    if (partner && partner !== want) this._unpair(num, partner, true);
    if (want) this._rejoin(conn, want);
    conn.save();
  }

  _allowNew(ip, now) {
    if (this.newByIp.size > 20_000) this.newByIp.clear();
    const k = ip || '?';
    const e = this.newByIp.get(k);
    if (!e || now - e.t > 3_600_000) { this.newByIp.set(k, { t: now, n: 1 }); return true; }
    if (e.n >= this.newPerHour) return false;
    e.n++;
    return true;
  }

  // ---------- presence ----------

  _cleanWatch(list, me) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const n of list) {
      if (typeof n === 'string' && NUM_RE.test(n) && n !== me && !out.includes(n)) out.push(n);
      if (out.length >= MAX_WATCH) break;
    }
    return out;
  }

  // Presence is only shared between two phones that both have each other in their fax book.
  _mutual(a, b) {
    const ca = this.live.get(a);
    const cb = this.live.get(b);
    return !!(ca && cb && ca.meta.watch.includes(b) && cb.meta.watch.includes(a));
  }

  _watch(conn, nums) {
    const me = conn.meta.num;
    const before = new Set(conn.meta.watch.filter((n) => this._mutual(me, n)));
    conn.meta.watch = this._cleanWatch(nums, me);
    conn.save();
    const after = new Set(conn.meta.watch.filter((n) => this._mutual(me, n)));
    for (const n of after) {
      if (before.has(n)) continue;
      this._tell(conn, { t: 'presence', num: n, on: true });
      this._tell(this.live.get(n), { t: 'presence', num: me, on: true });
    }
    for (const n of before) if (!after.has(n)) this._tell(this.live.get(n), { t: 'presence', num: me, on: false });
  }

  _addWait(num, who) {
    let set = this.waits.get(num);
    if (!set) this.waits.set(num, (set = new Set()));
    set.add(who);
  }

  _delWait(num, who) {
    const set = this.waits.get(num);
    if (!set) return;
    set.delete(who);
    if (!set.size) this.waits.delete(num);
  }

  _wait(conn, num) {
    const me = conn.meta.num;
    if (typeof num !== 'string' || !NUM_RE.test(num) || num === me) return;
    if (conn.meta.wait) this._delWait(conn.meta.wait, me);
    if (this.live.has(num)) {
      conn.meta.wait = null;
      this._tell(conn, { t: 'online', num });
    } else {
      conn.meta.wait = num;
      this._addWait(num, me);
    }
    conn.save();
  }

  _unwait(conn) {
    if (!conn.meta.wait) return;
    this._delWait(conn.meta.wait, conn.meta.num);
    conn.meta.wait = null;
    conn.save();
  }

  // ---------- calls ----------

  _busy(num) {
    const c = this.live.get(num);
    return !!(c && (c.meta.calling || c.meta.peer || c.meta.want)) || this.rings.has(num) || this.pairs.has(num);
  }

  async _call(conn, msg) {
    const me = conn.meta.num;
    const to = msg.to;
    if (typeof to !== 'string' || !NUM_RE.test(to) || to === me) { this._tell(conn, { t: 'error', code: 'bad-number' }); return; }
    if (conn.meta.calling || conn.meta.peer || conn.meta.want || this.pairs.has(me) || this.rings.has(me)) {
      this._tell(conn, { t: 'error', code: 'in-call' });
      return;
    }
    const now = this.now();
    conn.calls = (conn.calls || []).filter((t) => now - t < 60_000);
    if (conn.calls.length >= this.callsPerMin) { this._tell(conn, { t: 'error', code: 'slow-down' }); return; }
    conn.calls.push(now);

    if (!this.live.has(to) && !(await this.store.get(to))) { this._tell(conn, { t: 'unknown', num: to }); return; }
    if (this.live.get(me) !== conn) return; // replaced while we looked it up
    const callee = this.live.get(to);
    if (!callee) { this._tell(conn, { t: 'offline', num: to }); return; }
    if (this._busy(to)) { this._tell(conn, { t: 'busy', num: to }); return; }

    if (conn.meta.wait === to) { this._delWait(to, me); conn.meta.wait = null; }
    conn.meta.calling = to;
    conn.save();
    this.rings.set(to, me);
    this._tell(callee, { t: 'ring', from: me, k: typeof msg.k === 'string' ? msg.k.slice(0, 64) : '' });
    this._tell(conn, { t: 'ringing', num: to });
  }

  _answer(conn, msg) {
    const me = conn.meta.num;
    const from = msg.to;
    const caller = typeof from === 'string' ? this.live.get(from) : null;
    if (conn.meta.peer || this.pairs.has(me)) return;
    if (this.rings.get(me) !== from || !caller || caller.meta.calling !== me) {
      this._tell(conn, { t: 'cancelled', from: typeof from === 'string' ? from.slice(0, 6) : '' });
      return;
    }
    this.rings.delete(me);
    caller.meta.calling = null;
    this._pair(caller, conn, false);
  }

  _decline(conn, msg) {
    const me = conn.meta.num;
    const from = msg.to;
    if (typeof from !== 'string' || this.rings.get(me) !== from) return;
    this.rings.delete(me);
    const caller = this.live.get(from);
    if (caller && caller.meta.calling === me) {
      caller.meta.calling = null;
      caller.save();
      this._tell(caller, { t: 'declined', from: me, why: WHY.has(msg.why) ? msg.why : 'declined' });
    }
  }

  _pair(a, b, rejoin) {
    a.meta.peer = b.meta.num;
    b.meta.peer = a.meta.num;
    a.meta.want = null;
    b.meta.want = null;
    this.pairs.set(a.meta.num, b.meta.num);
    this.pairs.set(b.meta.num, a.meta.num);
    a.save();
    b.save();
    this._tell(a, { t: 'paired', with: b.meta.num, rejoin });
    this._tell(b, { t: 'paired', with: a.meta.num, rejoin });
  }

  // `conn` was on a call with `want` before its connection dropped.
  _rejoin(conn, want) {
    const me = conn.meta.num;
    const other = this.live.get(want);
    if (this.pairs.get(me) === want && this.pairs.get(want) === me) {
      conn.meta.peer = want; // the other phone kept the line open
      this._tell(conn, { t: 'paired', with: want, rejoin: true });
      if (other && other.meta.peer === me) this._tell(other, { t: 'paired', with: me, rejoin: true });
    } else if (other) {
      if (other.meta.want === me && !other.meta.peer) this._pair(other, conn, true); // both lost the switchboard
      else this._tell(conn, { t: 'hungup', from: want }); // they hung up meanwhile
    } else {
      conn.meta.want = want; // wait for them to come back too (e.g. the switchboard restarted)
    }
  }

  _unpair(a, b, notify) {
    this.pairs.delete(a);
    this.pairs.delete(b);
    const ca = this.live.get(a);
    if (ca && ca.meta.peer === b) { ca.meta.peer = null; ca.save(); }
    const cb = this.live.get(b);
    if (cb && cb.meta.peer === a) {
      cb.meta.peer = null;
      cb.save();
      if (notify) this._tell(cb, { t: 'hungup', from: a });
    }
    if (cb && cb.meta.want === a) {
      cb.meta.want = null;
      cb.save();
      if (notify) this._tell(cb, { t: 'hungup', from: a });
    }
  }

  _hangup(conn) {
    const me = conn.meta.num;
    if (conn.meta.calling) {
      const to = conn.meta.calling;
      conn.meta.calling = null;
      if (this.rings.get(to) === me) this.rings.delete(to);
      this._tell(this.live.get(to), { t: 'cancelled', from: me });
    }
    const p = this.pairs.get(me);
    if (p) this._unpair(me, p, true);
    if (conn.meta.want) {
      const w = this.live.get(conn.meta.want);
      if (w && w.meta.want === me) { w.meta.want = null; w.save(); this._tell(w, { t: 'hungup', from: me }); }
    }
    conn.meta.peer = null;
    conn.meta.want = null;
    conn.save();
  }

  _partner(conn) {
    const p = conn.meta.peer;
    const c = p ? this.live.get(p) : null;
    return c && c.meta.peer === conn.meta.num ? c : null;
  }

  _sig(conn, msg) {
    const p = this._partner(conn);
    if (p && msg.d && typeof msg.d === 'object') this._tell(p, { t: 'sig', from: conn.meta.num, d: msg.d });
  }

  // ---------- a socket went away ----------

  _gone(conn) {
    const m = conn.meta || {};
    const num = m.num;
    if (!num || this.live.get(num) !== conn) return;
    this.live.delete(num);

    if (m.calling) { // we were ringing someone
      if (this.rings.get(m.calling) === num) this.rings.delete(m.calling);
      this._tell(this.live.get(m.calling), { t: 'cancelled', from: num });
    }
    const caller = this.rings.get(num); // someone was ringing us
    if (caller) {
      this.rings.delete(num);
      const cc = this.live.get(caller);
      if (cc && cc.meta.calling === num) {
        cc.meta.calling = null;
        cc.save();
        this._tell(cc, { t: 'declined', from: num, why: 'gone' });
      }
    }
    const p = this.pairs.get(num);
    if (p) { // keep the call for a while: the phone may come straight back
      const pc = this.live.get(p);
      if (pc && pc.meta.peer === num) this._tell(pc, { t: 'away', num });
      else { this.pairs.delete(num); this.pairs.delete(p); }
    }
    if (m.wait) this._delWait(m.wait, num);
    for (const n of m.watch || []) {
      const other = this.live.get(n);
      if (other && other.meta.watch.includes(num)) this._tell(other, { t: 'presence', num, on: false });
    }
  }

  _tell(conn, obj) {
    if (conn) conn.send(JSON.stringify(obj));
  }
}
