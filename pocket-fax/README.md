# Pocket Fax

Fax a PDF or photo from one phone to another using a **6-digit fax number**. Open the app and
your number is already there. Type theirs, feed a page into the machine, and watch it print out
on their side, with keypad tones, a modem handshake, a motor buzz and thermal-paper dithering.

The receiver gets the **original file, byte for byte**, checked with SHA-256. The print-out is
only the animation.

## Use it

1. Open the app. Your fax number is on the card (for example `482 913`). It stays yours on
   this phone and browser.
2. Type the other phone's number and tap **Dial**. They tap **Answer**.
   Or show them your **QR code**: scanning it connects straight away, no typing, no answering.
3. Tap the dashed sheet (*Feed me a PDF or a photo*) and pick files. Either phone can send.
4. The other phone prints it. Tap the paper, **Open**, **Save** or **Share**, then **Tear off**.

- **They're not online?** Dial anyway. Pocket Fax waits and calls them the moment they open it.
- **Fax book.** Everyone you've been on a call with gets a one-tap button. A green dot means
  they have Pocket Fax open right now, and you get a pop-up when one of them comes online.
- You can load pages first and dial afterwards, just like a real fax.

## Works on any network

Every call has two paths, and files always use the best one that's open:

| Path | When | Speed |
|---|---|---|
| **Direct** | WebRTC data channel, phone to phone (DTLS-encrypted). Most home, office and many mobile networks. | Fastest |
| **Direct (TURN)** | Same, through a TURN relay, when a network blocks direct links. Optional, see below. | Fast |
| **Encrypted relay** | Through the switchboard's WebSocket. Always works: it's the same connection the app already uses. | Good |

The relay is ready almost instantly after the call connects, so sending starts at once. If the
direct link comes up a moment later, the file **switches to it mid-transfer**. If a network
changes (Wi-Fi → mobile data, a tunnel, a dropped connection), the file switches back and
**resumes from the last byte the other phone confirmed**. Nothing restarts from zero.

Things that keep slow lines quick:

- Up to 8 MB in flight on the direct path (3 MB on the relay), so long-distance links stay full.
- The print-out preview travels as a 1-bit, deflated bitmap, 5–18× smaller than a PNG.
- The LCD shows live speed and time left.

**End-to-end encryption on the relay.** Each call, both phones make a fresh ECDH P-256 key pair,
swap the public halves, and derive two AES-256-GCM keys with HKDF. Every relayed frame is sealed
with a counter as its IV, so nothing repeats and replays are rejected. The switchboard only
forwards ciphertext and stores nothing.

## Deploy

Pocket Fax needs a small always-on **switchboard** (a WebSocket server). It hands out numbers,
rings phones, shares who's online and relays encrypted bytes. That's why it can't run on a
static-only host like Vercel or GitHub Pages.

### Cloudflare Workers (recommended, free plan is enough)

- **Dashboard:** Workers & Pages → Create → **Import a repository** → pick this repo → Deploy.
  `wrangler.jsonc` sets up the static files and the switchboard (one Durable Object).
- **CLI:** `npx wrangler deploy`

The switchboard uses the WebSocket Hibernation API, so an idle line costs nothing.

**Optional TURN** (faster than the relay on strict networks): create a TURN key under
Cloudflare → Realtime → TURN (free tier: 1,000 GB/month), then:

```bash
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

Any other TURN server works too: set `TURN_URLS` (comma-separated), `TURN_USERNAME` and
`TURN_CREDENTIAL`.

### Node.js (any host with WebSockets: a VPS, Render, Railway, Fly…)

```bash
npm install
npm start            # http://localhost:8080
```

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Port to listen on. |
| `DATA_FILE` | `data/numbers.json` | Where numbers are kept. Put it on a persistent disk. |
| `TRUST_PROXY=1` | off | Read the client IP from `X-Forwarded-For` (behind a proxy). |
| `NEW_NUMBERS_PER_HOUR` | `30` | New numbers per IP per hour. |
| `CALLS_PER_MINUTE` | `15` | Calls per phone per minute. |

TURN variables are the same as for Cloudflare above.

HTTPS is required in production. Browsers only allow the encryption, checksum and wake lock
on secure pages. `localhost` counts as secure for testing.

## How numbers work

The first time a phone connects, the switchboard picks a free 6-digit number and a random
256-bit key. The phone keeps both in `localStorage`. The switchboard keeps only a SHA-256 of
the key. On every reconnect the phone proves the number is its own, so **nobody can take your
number**, even while you're offline.

Every call and message is stamped by the switchboard with the sender's proven number, so
caller ID can't be faked. Clearing the browser's site data gives that phone a new number.
Numbers unused for about 13 months can be handed out again.

Opening Pocket Fax in a second tab moves your number there. The first tab offers
**Use it here** to take it back.

## Layout

| File | What it does |
|---|---|
| `server/hub.js` | The switchboard, runtime-independent: numbers, calls, presence, call-back-when-online, relay forwarding, rate limits. |
| `server/node.js` | Node runtime: static files plus WebSocket (`ws`). |
| `worker/index.js` | Cloudflare runtime: Worker plus a Durable Object with hibernating WebSockets. |
| `server/ice.js` | STUN/TURN servers for the direct path. |
| `public/js/net.js` | The phone's connection to the switchboard: reconnects, keep-alive, number + key. |
| `public/js/line.js` | Calls and transfers: picks the best path, resumes mid-file, verifies SHA-256. |
| `public/js/direct.js` | WebRTC data channel. |
| `public/js/relay.js` | End-to-end encryption for relayed bytes. |
| `public/js/book.js` | Fax book (`localStorage`). |
| `public/js/printout.js` | 384-dot thermal print-out (pdf.js render + Floyd–Steinberg dithering) and the compact preview format. |
| `public/js/machine.js` | The CSS fax machine. Paper follows real transfer progress. |
| `public/js/sound.js` | All sounds synthesised with Web Audio: DTMF, CNG/CED fax tones, motor, tear, online chime. |

<details>
<summary>Transfer protocol (on whichever path is best)</summary>

```
sender   → {t:'file', seq, h, name, type, size, mod, pages, pv}   h grows on every resend
receiver → {t:'have', seq, h, at}                                 carry on from byte `at`
sender   → binary frames (preview ‖ file), then {t:'end', seq, h, sha}
receiver → {t:'ack', seq, at} while bytes arrive, then {t:'done', seq, ok, verified}
cancel   → {t:'stop', seq} from the sender, {t:'reject', seq, why} from the receiver
```

Data is accepted only on the path where the latest `file` header arrived, so bytes still in
flight on an old path can never be mixed in.
</details>

## Safety

- Anyone with your number can ring you, but nothing prints until you tap **Answer**.
  - The QR code carries a one-time token that auto-answers, and it changes after each use.
  - **Share** sends a plain link that rings normally.
- "Who's online" is only shared between two phones that both have each other in their fax book.
  - One exception: someone who dials you while you're offline finds out when you come back,
    because their call then rings you.
- Received HTML, SVG and other active formats are never opened inline, only downloaded.
- A strict Content-Security-Policy is applied, and fonts and scripts are self-hosted (no third-party requests).
- Files are held in memory (1 GB max) and are gone when you close the tab.

## Limits

- Both phones need the page open: it's a live call, not a mailbox.
  - "Calls them the moment they come online" works while your page stays open.
  - Phones pause background tabs, so it fires when you return to the app.
- One switchboard instance serves everyone, which is plenty for personal and team use.

## Testing

```bash
npm test                         # switchboard protocol test (starts its own server)
HUB=ws://127.0.0.1:8787/ws npm test   # the same test against `npx wrangler dev`
```

## Credits

Look and feel inspired by [Stranger Printer](https://stranger-printer.vercel.app/). All code,
the machine design and the sounds were written from scratch.

Third-party parts, vendored in `public/`:

- pdf.js (Apache-2.0)
- qrcode-generator by Kazuhiko Arase (MIT)
- Caveat and VT323 fonts (SIL OFL 1.1), Latin subsets
