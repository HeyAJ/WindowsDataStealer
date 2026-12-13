# Pocket Fax

Fax a PDF or photo from one phone to another. Each phone gets a 6-digit fax number. You dial
the other phone, feed a page into the machine, and it gets pulled into your slot and prints out
of theirs, with keypad tones, a modem handshake, a motor buzz and thermal-paper dithering.

The receiver gets the **original file, byte for byte**, checked with SHA-256. The print-out is
only the animation.

## Use it

1. Open the app on both phones.
2. On phone A, tap **QR code** and scan it with phone B's camera. That dials and connects with
   no typing. (Or type A's number into B and tap **Dial**, then A taps **Answer**.)
3. Tap the dashed sheet above the machine (*Feed me a PDF or a photo*) and pick files.
4. The other phone prints it. Tap the paper, **Open**, **Save** or **Share**, then **Tear off**.

You can also load a page first and dial afterwards, just like a real fax. Either phone can send
once the call is up.

## Deploy (static, no build step)

The `public/` folder is the whole app. Host it on any static host with HTTPS:

- **Vercel**: import the repo and set *Root Directory* to `pocket-fax/public`. Framework preset: *Other*.
- **Netlify**: drag the `pocket-fax/public` folder onto app.netlify.com/drop.
- **GitHub Pages**: publish the contents of `pocket-fax/public`.

HTTPS matters on phones: without it, browsers turn off the checksum (Web Crypto) and screen wake lock.

By default, the phones meet through the free public PeerJS server (`0.peerjs.com`).

## Self-host the switchboard (optional)

```bash
cd pocket-fax
npm install
npm start            # http://localhost:8080 (app + its own signaling server)
```

`server.js` serves the app and a PeerServer on the same port, and hands the browser a
`config.js` that points at itself. To use an existing PeerServer or your own TURN relay instead,
edit `public/js/config.js`.

## How it works

| Piece | What it does |
|---|---|
| `js/link.js` | The phone line. PeerJS registers `pocketfax-v1-<number>` on the switchboard. Dialling opens a WebRTC data channel **directly between the phones** (DTLS-encrypted). Files go in 16 KB chunks with back-pressure (pause above 1 MB queued, resume at 256 KB). The receiver acks progress, and a SHA-256 is checked at the end. |
| `js/printout.js` | Renders page 1–2 of a PDF (pdf.js) or the photo at **384 dots wide**, the dot count of a real 58 mm thermal head. Applies Floyd–Steinberg dithering and adds a fax header (`DATE TIME · FROM 123 456`) and footer. Other file types get a cover sheet. |
| `js/machine.js` | The CSS fax machine. Paper position follows **real transfer progress**, capped at 130 px/s: a fast transfer prints at full speed, a slow one makes the paper creep out as bytes arrive. |
| `js/sound.js` | All audio is synthesised: DTMF keypad tones, the 1100 Hz CNG fax beep, the 2100 Hz answer tone with an FSK warble, the motor and stepper ticks, and paper tearing. |
| `server.js` | Optional: static hosting plus your own signaling server. |

Protocol on the data channel: JSON text frames for control
(`accept`, `decline`, `file`, `end`, `ack`, `done`, `cancel`, `bye`). Binary frames carry the
preview PNG and then the file bytes.

## Safety

- Only someone who knows your number can call, and you must tap **Answer**. The QR link carries a
  one-time token that auto-answers only for whoever scanned it, and it changes on every reload.
- One call at a time: anyone else who dials gets a busy signal.
- Received HTML, SVG and other active formats are never opened inline, only downloaded, so a
  sender can't run a web page inside the app.
- Files are held in memory (1 GB max) and are gone when you close the tab.

## Limits

- Both phones need the page open. It's a live call, not a mailbox.
- Some mobile carriers block direct connections. The PeerJS public TURN relay usually gets
  through; for reliability, add your own TURN server in `config.js` or use the same Wi-Fi.

## Credits

Look and feel inspired by [Stranger Printer](https://stranger-printer.vercel.app/). All code,
the machine design and the sounds here were written from scratch. Libraries: PeerJS (MIT),
pdf.js (Apache-2.0) and qrcode-generator (MIT), vendored in `public/vendor/`.
