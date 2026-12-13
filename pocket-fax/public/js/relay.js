// The relay path: bytes go through the switchboard when the phones can't connect directly.
// Everything on it is end-to-end encrypted, so the switchboard only forwards ciphertext:
//
//   1. Each phone makes a one-off ECDH P-256 key pair per call and sends the public half
//      to the other phone (through the switchboard, which already vouches for both numbers).
//   2. Both derive the same shared secret, then two AES-256-GCM keys with HKDF-SHA-256:
//      one per direction.
//   3. Each frame = 8-byte counter ‖ AES-GCM(kind byte ‖ payload). The counter is the IV,
//      so it never repeats under a key, and the receiver rejects anything replayed or reordered.

const enc = new TextEncoder();
const dec = new TextDecoder();
export const RELAY_CHUNK = 64 * 1024;

export const canEncrypt = () => !!(globalThis.isSecureContext && globalThis.crypto?.subtle);

const b64 = (bytes) => {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function iv(n) {
  const v = new Uint8Array(12);
  const d = new DataView(v.buffer);
  d.setUint32(4, Math.floor(n / 2 ** 32));
  d.setUint32(8, n >>> 0);
  return v;
}

export async function newKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { kp, pub: b64(await crypto.subtle.exportKey('raw', kp.publicKey)) };
}

/** Per-call encryption state, shared by every relay pipe of that call. */
export class Sealer {
  static async create({ kp, pub }, theirPub, me, them) {
    if (typeof theirPub !== 'string' || theirPub.length > 200) throw new Error('bad key');
    const their = await crypto.subtle.importKey('raw', unb64(theirPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: their }, kp.privateKey, 256);
    const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    const [lo, hi] = me < them ? [pub, theirPub] : [theirPub, pub];
    const salt = enc.encode(`pocket-fax relay v1|${lo}|${hi}`);
    const key = (info, use) => crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) },
      base, { name: 'AES-GCM', length: 256 }, false, [use],
    );
    return new Sealer(await key(`${me}>${them}`, 'encrypt'), await key(`${them}>${me}`, 'decrypt'));
  }

  constructor(txKey, rxKey) {
    this.txKey = txKey;
    this.rxKey = rxKey;
    this.sent = 0;       // frames sealed so far (the next counter)
    this.last = -1;      // highest counter opened
    this.pending = 0;    // bytes waiting to be encrypted
    this.outQ = Promise.resolve();
    this.inQ = Promise.resolve();
  }

  /** Encrypt in order; `out(frame)` is called for each frame, in the order seal() was called. */
  seal(kind, body, out, done) {
    const n = this.sent++;
    const size = body.byteLength;
    this.pending += size;
    this.outQ = this.outQ.then(async () => {
      const plain = new Uint8Array(1 + size);
      plain[0] = kind;
      plain.set(body, 1);
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv(n) }, this.txKey, plain);
      const frame = new Uint8Array(8 + ct.byteLength);
      const d = new DataView(frame.buffer);
      d.setUint32(0, Math.floor(n / 2 ** 32));
      d.setUint32(4, n >>> 0);
      frame.set(new Uint8Array(ct), 8);
      out(frame);
    }).catch(() => { /* dropped frame: the transfer resumes from the last acknowledged byte */ })
      .finally(() => { this.pending -= size; done?.(); });
  }

  /** Decrypt in arrival order; `deliver(kind, body)` gets each good frame. Bad frames are dropped. */
  open(buf, deliver) {
    this.inQ = this.inQ.then(async () => {
      if (!(buf instanceof ArrayBuffer) || buf.byteLength < 8 + 16 + 1) return;
      const d = new DataView(buf);
      const n = d.getUint32(0) * 2 ** 32 + d.getUint32(4);
      if (n <= this.last) return;
      let plain;
      try {
        plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv(n) }, this.rxKey, new Uint8Array(buf, 8)));
      } catch { return; }
      this.last = n;
      deliver(plain[0], plain.subarray(1));
    }).catch(() => {});
  }
}

/**
 * One relay "pipe" = the relay during one unbroken switchboard connection. When either phone
 * reconnects, the call gets a new RelayPipe, and a transfer in progress resumes on it from the
 * last byte the receiver confirmed.
 */
export class RelayPipe {
  constructor(net, sealer, onDrain) {
    this.kind = 'relay';
    this.net = net;
    this.sealer = sealer;
    this.onDrain = onDrain;
    this.open = true;
    this.chunk = RELAY_CHUNK;
    this.onData = null;
  }

  get buffered() { return this.open ? this.sealer.pending + this.net.buffered : Infinity; }

  send(data) {
    if (!this.open || !this.net.ready) return false;
    const kind = typeof data === 'string' ? 0 : 1;
    const body = kind === 0 ? enc.encode(data)
      : data instanceof ArrayBuffer ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.sealer.seal(kind, body, (frame) => { if (this.open) this.net.sendBytes(frame); }, this.onDrain);
    return true;
  }

  deliver(kind, body) {
    if (!this.open) return;
    this.onData?.(kind === 0 ? dec.decode(body) : body, this);
  }

  close() { this.open = false; }
}
