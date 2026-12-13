# Pocket Fax

Fax a PDF or photo from one phone to another using just a **fax ID**: a username like
`@aditya`. You type the other person's fax ID, feed a page into the machine, and it gets pulled
into your slot and prints out of theirs, with keypad tones, a modem handshake, a motor buzz and
thermal-paper dithering.

The receiver gets the **original file, byte for byte**, checked with SHA-256. The print-out is
only the animation.

## Use it

1. Open the app on both phones. The first time, it asks you to **pick your fax ID**
   (3–24 characters: `a-z`, `0-9`, and `-` or `_` between them). Tap **Change** to pick another later.
2. On phone B, type A's fax ID (for example `aditya`) and tap **Dial**. Phone A rings and taps
   **Answer**. Or scan A's **QR code** with B's camera: that dials and connects with no typing.
3. Tap the dashed sheet above the machine (*Feed me a PDF or a photo*) and pick files.
4. The other phone prints it. Tap the paper, **Open**, **Save** or **Share**, then **Tear off**.

You can also load a page first and dial afterwards, just like a real fax. Either phone can send
once the call is up. Fax IDs you've called show up as one-tap chips under the dial box.

## Fax IDs and identity

A fax ID is first come, first served **among phones that are online right now**. There are no
accounts and no database. The switchboard only knows which IDs are connected at this moment.
If your phone is offline, someone else could take your ID while you're away. So each phone also
proves *which device* it is:

- On first launch the phone makes an ECDSA P-256 key pair. The private key is created
  **non-extractable** and kept in IndexedDB: JavaScript can sign with it, but can't read it
  out. Its fingerprint is shown as a device code like `VXQK-ZBRF`.
- On every call, both phones send their public key and a random challenge, and sign the other
  phone's challenge together with **the DTLS fingerprints of this exact connection**. So a
  signature can't be replayed or relayed onto a different connection.
- The first time you talk to a fax ID, its key is remembered (trust on first use, like SSH).
  After that, each call shows one of:

| Result | Meaning |
|---|---|
| **✓ verified** | Same device as last time. |
| **new contact** | First call with this fax ID. Its key is remembered now. |
| **different device** | The ID is on a device you haven't seen it on. The caller gets a warning and must choose **It's them, continue** or **Hang up**. The person being called sees a warning on the ring screen. No files flow until you decide. |
| *(rejected)* | The signature is forged. The call is dropped automatically. |

Clearing the browser's site data makes a new device key, so friends will see *different device*
once. Identity checks need HTTPS (Web Crypto). On plain HTTP the app still works, just without them.

## Deploy (static, no build step)

The `public/` folder is the whole app. Host it on any static host with HTTPS:

- **Vercel**: import the repo and set *Root Directory* to `pocket-fax/public`. Framework preset: *Other*.
- **Netlify**: drag the `pocket-fax/public` folder onto app.netlify.com/drop.
- **GitHub Pages**: publish the contents of `pocket-fax/public`.

HTTPS matters on phones: without it, browsers turn off Web Crypto (identity checks and the
checksum) and the screen wake lock.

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
| `js/identity.js` | Fax ID rules, the device key (IndexedDB), signing and checking call proofs, and the remembered contacts (`localStorage`). |
| `js/link.js` | The phone line. PeerJS registers `pocketfax-id-<faxid>` on the switchboard, which refuses an ID that's already connected. Dialling opens a WebRTC data channel **directly between the phones** (DTLS-encrypted). Files go in 16 KB chunks with back-pressure (pause above 1 MB queued, resume at 256 KB). The receiver acks progress, and a SHA-256 is checked at the end. |
| `js/printout.js` | Renders page 1–2 of a PDF (pdf.js) or the photo at **384 dots wide**, the dot count of a real 58 mm thermal head. Applies Floyd–Steinberg dithering and adds a fax header (`DATE TIME · FROM @ADITYA`) and footer. Other file types get a cover sheet. |
| `js/machine.js` | The CSS fax machine. Paper position follows **real transfer progress**, capped at 130 px/s: a fast transfer prints at full speed, a slow one makes the paper creep out as bytes arrive. |
| `js/sound.js` | All audio is synthesised: DTMF keypad tones, the 1100 Hz CNG fax beep, the 2100 Hz answer tone with an FSK warble, the motor and stepper ticks, and paper tearing. |
| `server.js` | Optional: static hosting plus your own signaling server. |

Protocol on the data channel: JSON text frames for control
(`hello`, `proof`, `accept`, `decline`, `file`, `end`, `ack`, `done`, `cancel`, `bye`). Binary frames carry the
preview PNG and then the file bytes.

## Safety

- Anyone who knows your fax ID can ring you, but you must tap **Answer**. The QR link carries a
  token that auto-answers only for whoever scanned it, and it changes on every reload.
- Fax IDs are checked against the device key you remembered (see above), so someone who grabs
  your ID while you're offline gets flagged as a different device.
- One call at a time: anyone else who dials gets a busy signal.
- Received HTML, SVG and other active formats are never opened inline, only downloaded, so a
  sender can't run a web page inside the app.
- Files are held in memory (1 GB max) and are gone when you close the tab.

## Limits

- Both phones need the page open. It's a live call, not a mailbox. Your fax ID is only reserved
  while the app is open.
- Some mobile carriers block direct connections. The PeerJS public TURN relay usually gets
  through; for reliability, add your own TURN server in `config.js` or use the same Wi-Fi.

## Credits

Look and feel inspired by [Stranger Printer](https://stranger-printer.vercel.app/). All code,
the machine design and the sounds here were written from scratch. Libraries: PeerJS (MIT),
pdf.js (Apache-2.0) and qrcode-generator (MIT), vendored in `public/vendor/`.
