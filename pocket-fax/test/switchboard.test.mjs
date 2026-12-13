// Switchboard protocol test. Starts the Node server on a free port with a throwaway
// numbers file, plays several phones against it over WebSocket, and checks every rule.
//   npm test               (Node 22+, which has a built-in WebSocket client)
//   HUB=ws://host/ws npm test   to test a running switchboard instead (e.g. `wrangler dev`)

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let server = null;
let dir = '';
let URL_ = process.env.HUB;
if (!URL_) {
  dir = mkdtempSync(path.join(tmpdir(), 'pocket-fax-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  server = spawn(process.execPath, ['server/node.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DATA_FILE: path.join(dir, 'numbers.json'), NEW_NUMBERS_PER_HOUR: '1000', HEARTBEAT_MS: '1000' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => { if (String(d).includes('Pocket Fax on')) resolve(); });
    server.on('exit', (code) => reject(new Error(`server exited (${code})`)));
  });
  URL_ = `ws://localhost:${port}/ws`;
}
const done = (code) => {
  server?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
function phone(name, creds = {}, extra = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL_); ws.binaryType = 'arraybuffer';
    const p = { name, ws, inbox: [], bins: [], waiters: [] };
    p.send = (o) => ws.send(typeof o === 'string' ? o : JSON.stringify(o));
    p.next = (t, ms = 3000) => new Promise((res, rej) => {
      const i = p.inbox.findIndex((m) => m.t === t);
      if (i >= 0) return res(p.inbox.splice(i, 1)[0]);
      const w = { t, res }; p.waiters.push(w);
      setTimeout(() => { const j = p.waiters.indexOf(w); if (j >= 0) { p.waiters.splice(j, 1); rej(new Error(`${name}: no ${t}`)); } }, ms);
    });
    p.none = async (t, ms = 400) => { await new Promise((r) => setTimeout(r, ms)); return !p.inbox.some((m) => m.t === t); };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') { p.bins.push(new Uint8Array(e.data)); return; }
      if (e.data === 'pong') { p.pong = true; return; }
      const m = JSON.parse(e.data);
      const w = p.waiters.find((x) => x.t === m.t);
      if (w) { p.waiters.splice(p.waiters.indexOf(w), 1); w.res(m); } else p.inbox.push(m);
    };
    ws.onopen = async () => { p.send({ t: 'hello', ...creds, ...extra }); const w = await p.next('welcome'); p.num = w.num; p.key = w.key || creds.key; p.welcome = w; resolve(p); };
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const close = (p) => new Promise((r) => { p.ws.onclose = r; p.ws.close(); });

const A = await phone('A');
ok(/^[1-9]\d{5}$/.test(A.num) && /^[\w-]{43}$/.test(A.key), `A got number ${A.num} + key`);
ok(Array.isArray(A.welcome.ice) && A.welcome.ice.length > 0, 'welcome carries ICE servers');
A.send('ping'); await sleep(100); ok(A.pong, 'ping → pong');
const B = await phone('B');
ok(B.num !== A.num, `B got a different number ${B.num}`);

// reconnect with the key keeps the number; wrong key gets a new one
await close(A);
const A2 = await phone('A2', { num: A.num, key: A.key });
ok(A2.num === A.num && !A2.welcome.key && !A2.welcome.renewed, 'same key → same number, no new key');
const thief = await phone('thief', { num: A.num, key: 'x'.repeat(43) });
ok(thief.num !== A.num && thief.welcome.renewed, 'wrong key cannot take the number');
ok(await A2.none('replaced'), 'real owner was not kicked');

// calls
B.send({ t: 'call', to: '999999' === A.num ? '999998' : '999999' });
ok((await B.next('unknown')).num, 'unknown number → unknown');
B.send({ t: 'call', to: A.num, k: 'tok' });
const ring = await A2.next('ring');
ok(ring.from === B.num && ring.k === 'tok', 'A rings with caller + token');
await B.next('ringing');
thief.send({ t: 'call', to: A.num });
ok((await thief.next('busy')).num === A.num, 'third caller gets busy while ringing');
A2.send({ t: 'answer', to: B.num });
const pa = await A2.next('paired'); const pb = await B.next('paired');
ok(pa.with === B.num && pb.with === A.num && !pa.rejoin, 'answer pairs both phones');

// sig + binary relay
B.send({ t: 'sig', d: { hello: 1 } });
const sg = await A2.next('sig'); ok(sg.from === B.num && sg.d.hello === 1, 'sig forwarded with authenticated sender');
B.ws.send(new Uint8Array([1, 2, 3, 250])); await sleep(150);
ok(A2.bins.length === 1 && A2.bins[0].join() === '1,2,3,250', 'binary relayed to partner only');
thief.ws.send(new Uint8Array([9])); await sleep(150);
ok(A2.bins.length === 1 && B.bins.length === 0, 'stranger cannot inject bytes');

// B drops and comes back: line kept, re-paired
await close(B);
ok((await A2.next('away')).num === B.num, 'A told B is away');
const B2 = await phone('B2', { num: B.num, key: B.key }, { peer: A.num });
const rb = await B2.next('paired'); const ra = await A2.next('paired');
ok(rb.with === A.num && rb.rejoin && ra.rejoin, 'B rejoins the same call');
B2.ws.send(new Uint8Array([7])); await sleep(150);
ok(A2.bins.length === 2 && A2.bins[1][0] === 7, 'relay works after rejoin');

// hang up
A2.send({ t: 'hangup' });
ok((await B2.next('hungup')).from === A.num, 'hangup reaches the other phone');
B2.ws.send(new Uint8Array([8])); await sleep(150);
ok(A2.bins.length === 2, 'no relay after hangup');

// presence is mutual only
A2.send({ t: 'watch', nums: [B.num] }); await sleep(100);
ok(await B2.none('presence', 100), 'one-sided watch reveals nothing');
B2.send({ t: 'watch', nums: [A.num] });
ok((await B2.next('presence')).num === A.num, 'mutual watch → B sees A online');
ok((await A2.next('presence')).num === B.num, 'mutual watch → A sees B online');
await close(B2);
const off = await A2.next('presence'); ok(off.num === B.num && off.on === false, 'A told B went offline');

// camp-on: wait for B, then B comes online
A2.send({ t: 'call', to: B.num });
ok((await A2.next('offline')).num === B.num, 'calling offline B → offline');
A2.send({ t: 'wait', num: B.num });
const B3 = await phone('B3', { num: B.num, key: B.key }, { watch: [A.num] });
ok((await A2.next('online')).num === B.num, 'A told B came online (camp-on)');
ok(B3.welcome.online.includes(A.num), 'B welcome lists A online (mutual)');
ok((await A2.next('presence')).on === true, 'presence on for A too');

// decline + caller cancel
A2.send({ t: 'call', to: B.num }); await B3.next('ring');
B3.send({ t: 'decline', to: A.num, why: 'busy' });
const dc = await A2.next('declined'); ok(dc.from === B.num && dc.why === 'busy', 'decline reaches caller with reason');
A2.send({ t: 'call', to: B.num }); await B3.next('ring');
A2.send({ t: 'hangup' });
ok((await B3.next('cancelled')).from === A.num, 'caller hanging up cancels the ring');

// second tab takes over the number
const B4 = await phone('B4', { num: B.num, key: B.key });
ok(B4.num === B.num, 'second tab keeps the number');
await B3.next('replaced'); ok(true, 'first tab told it was replaced');

// both drop during a call (switchboard restart case): want/want pairing
A2.send({ t: 'call', to: B.num }); await B4.next('ring'); B4.send({ t: 'answer', to: A.num });
await A2.next('paired'); await B4.next('paired');
await close(A2); await B4.next('away'); await close(B4);
const A5 = await phone('A5', { num: A.num, key: A.key }, { peer: B.num });
const B5 = await phone('B5', { num: B.num, key: B.key }, { peer: A.num });
const x = await A5.next('paired'); const y = await B5.next('paired');
ok(x.with === B.num && y.with === A.num, 'both phones rejoin after both dropped');
A5.send({ t: 'hangup' }); await B5.next('hungup');

// rejoin after the other hung up → hungup straight away
B5.send({ t: 'call', to: A.num }); await A5.next('ring'); A5.send({ t: 'answer', to: B.num }); await A5.next('paired'); await B5.next('paired');
await close(B5); await A5.next('away'); A5.send({ t: 'hangup' }); await sleep(100);
const B6 = await phone('B6', { num: B.num, key: B.key }, { peer: A.num });
ok((await B6.next('hungup')).from === A.num, 'rejoining a call that ended → hungup');

// a phone that vanishes without closing its socket is dropped, and its partner is told
if (server) {
  const { default: WS } = await import('ws');
  const ghost = await new Promise((resolve) => {
    const ws = new WS(URL_, { autoPong: false }); // never answers the switchboard's pings
    const g = { ws, inbox: [] };
    ws.on('message', (d) => { const m = JSON.parse(String(d)); g.inbox.push(m); if (m.t === 'welcome') { g.num = m.num; resolve(g); } });
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello' })));
  });
  A5.send({ t: 'call', to: ghost.num });
  await sleep(200);
  ghost.ws.send(JSON.stringify({ t: 'answer', to: A.num }));
  await A5.next('paired');
  ok((await A5.next('away', 5000)).num === ghost.num, 'vanished phone is dropped and its partner told');
  ghost.ws.terminate();
}

for (const p of [A5, B6, thief]) p.ws.close();
console.log(fails ? `${fails} FAILURE(S)` : 'ALL PASSED');
done(fails ? 1 : 0);
