// The fax machine on screen: LCD, keypad, LED, paper intake (sending) and paper output (receiving).
// Paper motion is tied to real transfer progress, capped at SPEED px/s so it always looks like printing:
// a fast transfer prints at full speed, a slow one makes the paper creep out as the bytes arrive.

import { sound, KEY_GAP } from './sound.js';

const IDLE = 36;   // blank paper hanging out of the slot when idle (px)
const TAIL = 34;   // blank strip printed after the page (carries the "RX OK" line)
const SPEED = 130; // paper speed, CSS px per second
const WIN_H = 156; // height of the intake window (css: .intake 150px + 6px into the slot)
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const easeOut = (t) => 1 - (1 - t) ** 3;

export class Machine {
  constructor() {
    this.el = document.getElementById('machine');
    this.head = document.getElementById('head');
    this.out = document.getElementById('out');
    this.intake = document.getElementById('intake');
    this.inWin = document.getElementById('inWin');
    this.l1 = document.getElementById('lcd1');
    this.l2 = document.getElementById('lcd2');
    this.keyEls = [...this.el.querySelectorAll('.keys i')];
    this.moving = { rx: false, tx: false };
    this.motorOn = false;
    this.motorOff = 0;
    this.sheet = null;
    this.sheetH = 0;
    this.shown = 0;
    this.printed = false; // a finished or partial print is hanging out of the slot
    this._blankSheet(IDLE);
  }

  lcd(a, b = '') {
    if (this.l1.textContent !== a) this.l1.textContent = a;
    if (this.l2.textContent !== b) this.l2.textContent = b;
  }

  led(mode) { this.el.dataset.led = mode; }

  // Press the machine's keys in time with the DTMF tones.
  dial(digits) {
    sound.dial(digits);
    [...digits].forEach((d, i) => setTimeout(() => {
      const k = this.keyEls[KEYS.indexOf(d)];
      if (!k) return;
      k.classList.add('hit');
      setTimeout(() => k.classList.remove('hit'), 90);
    }, i * KEY_GAP * 1000));
  }

  // Shake, blink and run the motor while either sheet is moving. Small hysteresis
  // stops the motor sound stuttering when paper pauses for a few frames.
  _setMoving(kind, on) {
    this.moving[kind] = on;
    const any = this.moving.rx || this.moving.tx;
    this.el.classList.toggle('run', any && !reduced.matches);
    if (any) {
      clearTimeout(this.motorOff);
      this.motorOff = 0;
      if (!this.motorOn) { this.motorOn = true; sound.motor(true); }
    } else if (this.motorOn && !this.motorOff) {
      this.motorOff = setTimeout(() => {
        this.motorOff = 0;
        if (!this.moving.rx && !this.moving.tx) { this.motorOn = false; sound.motor(false); }
      }, 160);
    }
  }

  // ---------- output tray (receiving) ----------

  _place(shown) {
    this.shown = shown;
    this.sheet.style.transform = `translateY(${shown - this.sheetH}px)`;
    this.out.style.height = `${Math.ceil(shown) + 6}px`;
  }

  // A fresh blank sheet; `feedTo` px of it are fed out with a short motor burst.
  _blankSheet(feedTo, animate = false) {
    const s = document.createElement('div');
    s.className = 'sheet';
    const lead = document.createElement('div');
    lead.className = 'lead';
    lead.style.height = `${IDLE}px`;
    s.append(lead);
    s.style.height = `${IDLE}px`;
    this.sheetH = IDLE;
    this.out.replaceChildren(s);
    this.out.classList.remove('ready', 'tearing');
    this.sheet = s;
    this.printed = false;
    if (!animate || reduced.matches) { this._place(feedTo); return Promise.resolve(); }
    this._place(0);
    return new Promise((resolve) => {
      let last = performance.now();
      const step = (now) => {
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        const next = Math.min(feedTo, this.shown + SPEED * dt);
        this._place(next);
        this._setMoving('rx', next < feedTo);
        if (next < feedTo) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
  }

  /**
   * Print a page image as it arrives.
   * canvas:   384 device px wide (rendered at 2x → 192 CSS px on paper).
   * progress: () => 0..1 (bytes received), 1 when the file is complete and checked, -1 to abort.
   * Resolves `done` with true when fully printed, false when aborted.
   */
  print(canvas, progress) {
    const docH = Math.max(1, Math.round(canvas.height / 2));
    canvas.style.height = `${docH}px`;
    const tail = document.createElement('div');
    tail.className = 'tail';
    const s = this.sheet;
    s.prepend(tail, canvas);
    const total = IDLE + docH + TAIL;
    s.style.height = `${total}px`;
    this.sheetH = total;
    this.printed = true;
    this._place(this.shown);
    this.out.tabIndex = -1;

    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    let last = performance.now();
    let t = 0;
    let shown = this.shown;
    const step = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      t += dt;
      const p = progress();
      if (p < 0) { this._setMoving('rx', false); resolveDone(false); return; }
      // The blank tail only comes out once every byte is in and verified.
      const target = p >= 1 ? total : IDLE + docH * clamp01(p);
      const prev = shown;
      if (shown < target) shown = Math.min(target, shown + (reduced.matches ? SPEED * 4 : SPEED) * dt);
      this._place(shown);
      const moving = shown > prev + 0.001;
      this._setMoving('rx', moving);
      if (moving && !reduced.matches) {
        // Print head sweeps across the slot (240px slot − 42px head − margins = 182px of travel).
        this.head.style.transform = `translateX(${(0.5 + 0.5 * Math.sin(t * 32)) * 182}px)`;
      }
      if (p >= 1 && shown >= total - 0.001) {
        this._setMoving('rx', false);
        this.out.classList.add('ready');
        this.out.tabIndex = 0;
        resolveDone(true);
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    return { done, setTail: (text) => { tail.textContent = text; } };
  }

  // Tear the printed sheet off at the teeth; it drops away and fresh paper feeds out.
  async tear() {
    if (!this.printed) return;
    const s = this.sheet;
    const h = this.sheetH;
    // Only the part that is outside the machine gets torn off.
    if (this.shown < h - 0.5) s.style.clipPath = `inset(${h - this.shown}px 0 0 0)`;
    this.printed = false;
    this.out.classList.remove('ready');
    this.out.classList.add('tearing');
    this.out.tabIndex = -1;
    sound.rip();
    await new Promise((r) => requestAnimationFrame(r));
    s.style.transformOrigin = '0 0';
    s.classList.add('fall');
    s.style.transform = `translateY(${this.shown - h + 90}px) rotate(7deg)`;
    await new Promise((r) => setTimeout(r, reduced.matches ? 220 : 650));
    await this._blankSheet(IDLE, true);
  }

  // ---------- intake (sending) ----------

  /**
   * Feed a page into the top slot.
   * progress: () => 0..1 (bytes the other phone confirmed), -1 to eject the page.
   * Resolves `done` with true when the page has gone in, false when ejected.
   */
  feed(canvas, progress) {
    const docH = Math.max(1, Math.round(canvas.height / 2));
    canvas.style.height = `${docH}px`;
    const s = document.createElement('div');
    s.className = 'in-sheet';
    s.append(canvas);
    const H = docH + 24;
    s.style.height = `${H}px`;
    this.inWin.replaceChildren(s);
    this.intake.classList.add('loaded');

    const W = WIN_H;
    const rest = W - H; // bottom edge of the page resting in the slot
    let y = -H;
    let phase = 'drop';
    let dropT = 0;
    let last = performance.now();
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    const finish = (ok) => {
      this._setMoving('tx', false);
      this.inWin.replaceChildren();
      this.intake.classList.remove('loaded');
      resolveDone(ok);
    };
    const step = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const p = progress();
      if (p < 0 && phase !== 'eject') phase = 'eject';
      const prev = y;
      if (phase === 'drop') {
        dropT = Math.min(1, dropT + dt / (reduced.matches ? 0.1 : 0.45));
        y = -H + (rest + H) * easeOut(dropT);
        if (dropT >= 1) phase = 'feed';
      } else if (phase === 'feed') {
        const target = rest + H * clamp01(p);
        if (y < target) y = Math.min(target, y + (reduced.matches ? SPEED * 4 : SPEED) * dt);
        this._setMoving('tx', y > prev + 0.001);
        if (p >= 1 && y >= W - 0.001) { s.style.transform = `translateY(${W}px)`; finish(true); return; }
      } else {
        y -= 520 * dt; // pulled back out of the slot
        if (y <= -H) { finish(false); return; }
      }
      s.style.transform = `translateY(${y}px)`;
      requestAnimationFrame(step);
    };
    s.style.transform = `translateY(${y}px)`;
    requestAnimationFrame(step);
    return { done };
  }
}
