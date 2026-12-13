// The phone's line to the switchboard: one WebSocket that keeps itself connected.
//
// The switchboard gives this phone a fax number plus a secret key on first contact. Both are
// kept in localStorage, so the number stays the same across visits and nobody else can claim it.

const CREDS = 'pf.line';
const PING_EVERY = 20_000;
const PONG_WAIT = 10_000;    // a ping with no reply for this long = the connection silently died
const BACKOFF = [250, 1000, 2000, 4000, 8000, 12000];

function loadCreds() {
  try {
    const v = JSON.parse(localStorage.getItem(CREDS) || '{}');
    return { num: typeof v.num === 'string' ? v.num : '', key: typeof v.key === 'string' ? v.key : '' };
  } catch { return { num: '', key: '' }; }
}
function saveCreds(num, key) {
  try { localStorage.setItem(CREDS, JSON.stringify({ num, key })); } catch { /* private mode */ }
}

export class Switchboard extends EventTarget {
  constructor(url = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`) {
    super();
    this.url = url;
    this.ws = null;
    this.ready = false;      // connected and welcomed
    this.num = loadCreds().num;
    this.ice = [{ urls: 'stun:stun.cloudflare.com:3478' }];
    this.watch = [];
    this.rejoinWith = () => ''; // set by the line: the number we're on a call with
    this.stopped = false;    // another tab took over this number
    this.tries = 0;
    this.lastHeard = 0;
    this._retry = 0;
    this._beat = 0;
    addEventListener('online', () => this.kick());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.kick(); });
  }

  start() {
    this.stopped = false;
    this._open();
  }

  // Reconnect now if the line is down, or check it if it may have died while the phone slept.
  kick() {
    if (this.stopped) return;
    if (!this.ws) { this.tries = 0; this._open(); return; }
    if (this.ready) this._ping();
  }

  get buffered() { return this.ws ? this.ws.bufferedAmount : 0; }

  send(obj) {
    if (!this.ready) return false;
    try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  sendBytes(bytes) {
    if (!this.ready) return false;
    try { this.ws.send(bytes); return true; } catch { return false; }
  }

  setWatch(nums) {
    this.watch = nums.slice(0, 100);
    this.send({ t: 'watch', nums: this.watch });
  }

  // ---------- internals ----------

  _emit(type, detail = {}) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  _open() {
    clearTimeout(this._retry);
    if (this.ws || this.stopped) return;
    let ws;
    try { ws = new WebSocket(this.url); } catch { this._later(); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      const { num, key } = loadCreds();
      const peer = this.rejoinWith();
      ws.send(JSON.stringify({ t: 'hello', num: num || undefined, key: key || undefined, watch: this.watch, peer: peer || undefined }));
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastHeard = Date.now();
      if (typeof e.data !== 'string') { this._emit('bytes', { data: e.data }); return; }
      if (e.data === 'pong') return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (!m || typeof m.t !== 'string') return;
      if (m.t === 'welcome') {
        const { key } = loadCreds();
        this.num = m.num;
        saveCreds(m.num, m.key || key);
        if (Array.isArray(m.ice) && m.ice.length) this.ice = m.ice;
        this.ready = true;
        this.tries = 0;
        clearInterval(this._beat);
        this._beat = setInterval(() => this._ping(), PING_EVERY);
        this._emit('ready', m);
        return;
      }
      if (m.t === 'replaced') { this.stopped = true; return; } // the close (code 4001) follows
      this._emit('msg', m);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      if (e.code === 4001) this.stopped = true;
      this._down();
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  // Background tabs only get timers about once a minute, so silence alone proves nothing:
  // the line counts as dead only when a ping goes unanswered.
  _ping() {
    if (!this.ready) return;
    const sent = Date.now();
    try { this.ws.send('ping'); } catch { this._drop(); return; }
    clearTimeout(this._pong);
    const ws = this.ws;
    this._pong = setTimeout(() => { if (this.ws === ws && this.ready && this.lastHeard < sent) this._drop(); }, PONG_WAIT);
  }

  // Abandon a connection that stopped answering, without waiting for its close handshake.
  _drop() {
    const ws = this.ws;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(); } catch { /* fine */ }
    this._down();
  }

  _down() {
    const was = this.ready;
    this.ws = null;
    this.ready = false;
    clearInterval(this._beat);
    clearTimeout(this._pong);
    this._emit('down', { was, stopped: this.stopped });
    if (this.stopped) this._emit('replaced');
    else this._later();
  }

  _later() {
    clearTimeout(this._retry);
    const base = BACKOFF[Math.min(this.tries, BACKOFF.length - 1)];
    this.tries++;
    this._retry = setTimeout(() => this._open(), base + Math.random() * base * 0.3);
  }

  /** Test hook: cut the line as if the network dropped. */
  cut() { this._drop(); }
}
