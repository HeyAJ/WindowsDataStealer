// Fax IDs and device identity.
//
// A fax ID is a username like "aditya" or "ravi_k". The switchboard hands it out first-come,
// first-served among phones that are online, so on its own it proves nothing.
//
// Proof comes from a device key: each phone makes an ECDSA P-256 key pair once and keeps the
// private half locked in IndexedDB (non-extractable, it never leaves the phone). On every call
// both phones sign a challenge that also covers the encryption fingerprints of this exact
// connection, so the proof can't be replayed or relayed by a man in the middle.
// The first time you talk to a fax ID, your phone remembers its key ("trust on first use",
// like Signal or SSH). If a different device ever answers as that fax ID, you're warned.

export const ID_MIN = 3;
export const ID_MAX = 24;
const ID_RE = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

// Light clean-up while typing: lower-case, no "@", spaces become "-", only a–z 0–9 - _.
export function normId(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/^\s*@/, '')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/([_-])[_-]+/g, '$1')
    .slice(0, ID_MAX);
}

export const isValidId = (id) => typeof id === 'string' && id.length >= ID_MIN && id.length <= ID_MAX && ID_RE.test(id);

export function idProblem(id) {
  if (!id) return 'Type a fax ID.';
  if (id.length < ID_MIN) return `At least ${ID_MIN} characters.`;
  if (/^[_-]|[_-]$/.test(id)) return 'Start and end with a letter or number.';
  if (!ID_RE.test(id)) return 'Letters, numbers, and single - or _ between them.';
  return '';
}

export const fmtId = (id) => (id ? `@${id}` : '');

const ADJ = ['sunny', 'quiet', 'brave', 'lucky', 'mellow', 'swift', 'cosmic', 'velvet', 'amber', 'misty', 'jolly', 'rusty', 'paper', 'silver', 'happy', 'crisp', 'gentle', 'bold', 'tiny', 'wild'];
const NOUN = ['otter', 'falcon', 'maple', 'comet', 'tiger', 'lark', 'pixel', 'river', 'koala', 'cactus', 'panda', 'robin', 'mango', 'orbit', 'fox', 'heron', 'cedar', 'lemur', 'wave', 'moth'];
const pick = (a) => a[crypto.getRandomValues(new Uint32Array(1))[0] % a.length];
export const suggestId = () => `${pick(ADJ)}-${pick(NOUN)}-${10 + (crypto.getRandomValues(new Uint32Array(1))[0] % 90)}`;

// ---------- bytes helpers ----------

const enc = (s) => new TextEncoder().encode(s);
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const canCrypto = () => !!(window.isSecureContext && window.crypto && crypto.subtle);

// Short human-readable device code, e.g. "7F3K-92QX", from a key fingerprint.
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function deviceCode(fpHex) {
  if (!fpHex) return '';
  let bits = '';
  for (let i = 0; i < 10; i += 2) bits += parseInt(fpHex.slice(i, i + 2), 16).toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length && out.length < 8; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}`;
}

// ---------- the device key ----------

function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('pocketfax', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbDo(mode, fn) {
  const db = await idb();
  try {
    return await new Promise((resolve, reject) => {
      const req = fn(db.transaction('kv', mode).objectStore('kv'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIG = { name: 'ECDSA', hash: 'SHA-256' };

/** Returns { priv, spki (base64), fp (hex SHA-256 of the public key) } or null without HTTPS. */
export async function loadIdentity() {
  if (!canCrypto()) return null;
  try {
    let pair = await idbDo('readonly', (s) => s.get('device')).catch(() => null);
    if (!pair?.privateKey || !pair?.publicKey) {
      pair = await crypto.subtle.generateKey(ALG, false, ['sign', 'verify']);
      await idbDo('readwrite', (s) => s.put({ privateKey: pair.privateKey, publicKey: pair.publicKey }, 'device')).catch(() => {});
    }
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
    return { priv: pair.privateKey, spki: b64(spki), fp: hex(await crypto.subtle.digest('SHA-256', spki)) };
  } catch {
    return null;
  }
}

// What gets signed: who signs, for whom, the verifier's fresh challenge, and the DTLS
// certificate fingerprints of both ends of this connection (channel binding).
const transcript = (signer, verifier, nonce, signerDtls, verifierDtls) => enc(`pocketfax-id-v1|${signer}|${verifier}|${nonce}|${signerDtls}|${verifierDtls}`);

export async function signProof(me, { signer, verifier, nonce, signerDtls, verifierDtls }) {
  const sig = await crypto.subtle.sign(SIG, me.priv, transcript(signer, verifier, nonce, signerDtls, verifierDtls));
  return b64(new Uint8Array(sig));
}

/** Returns the signer's key fingerprint (hex) if the proof is valid, otherwise null. */
export async function checkProof(spkiB64, sigB64, { signer, verifier, nonce, signerDtls, verifierDtls }) {
  try {
    const spki = unb64(spkiB64);
    const key = await crypto.subtle.importKey('spki', spki, ALG, false, ['verify']);
    const ok = await crypto.subtle.verify(SIG, key, unb64(sigB64), transcript(signer, verifier, nonce, signerDtls, verifierDtls));
    return ok ? hex(await crypto.subtle.digest('SHA-256', spki)) : null;
  } catch {
    return null;
  }
}

// DTLS certificate fingerprint from an SDP blob ("sha-256 AB:CD:…").
export function dtlsFingerprint(sdp) {
  const m = /a=fingerprint:(\S+) (\S+)/i.exec(sdp || '');
  return m ? `${m[1].toLowerCase()} ${m[2].toUpperCase()}` : '';
}

// ---------- remembered contacts ----------
// { [faxId]: { fp: hex|null, seen: ms } }  fp is the pinned device key, null if never verified.

function readContacts() {
  try { return JSON.parse(localStorage.getItem('pf.contacts') || '{}') || {}; } catch { return {}; }
}
function writeContacts(c) {
  try { localStorage.setItem('pf.contacts', JSON.stringify(c)); } catch {}
}
export function pinnedKey(id) {
  return readContacts()[id]?.fp || null;
}
export function rememberContact(id, fp) {
  if (!isValidId(id)) return;
  const c = readContacts();
  c[id] = { fp: fp || c[id]?.fp || null, seen: Date.now() };
  const ids = Object.keys(c).sort((a, b) => c[b].seen - c[a].seen);
  for (const old of ids.slice(50)) delete c[old]; // keep the 50 most recent
  writeContacts(c);
}
export function replaceKey(id, fp) {
  const c = readContacts();
  c[id] = { fp: fp || null, seen: Date.now() };
  writeContacts(c);
}
export function recentContacts(n = 6) {
  const c = readContacts();
  return Object.keys(c).filter(isValidId).sort((a, b) => c[b].seen - c[a].seen).slice(0, n).map((id) => ({ id, verified: !!c[id].fp }));
}
