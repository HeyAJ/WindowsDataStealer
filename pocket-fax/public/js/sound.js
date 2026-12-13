// Every sound is synthesised live with the Web Audio API: no audio files.
// Fax-flavoured details: real DTMF keypad tones, the 1100 Hz "CNG" calling beep,
// the 2100 Hz answer tone, and a burst of FSK warble for the modem handshake.

let ctx = null;
let muted = false;
try { muted = localStorage.getItem('pf.muted') === '1'; } catch { /* storage blocked */ }

function audio() {
  if (muted) return null;
  try {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  } catch {
    return null;
  }
}

// A short tone made of one or more sine waves, with soft edges so it doesn't click.
function tone(freqs, start, dur, gain = 0.045, type = 'sine') {
  const c = audio();
  if (!c) return;
  const t0 = c.currentTime + start;
  const g = c.createGain();
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(gain, t0 + 0.01);
  g.gain.setValueAtTime(gain, t0 + Math.max(0.011, dur - 0.015));
  g.gain.linearRampToValueAtTime(0, t0 + dur);
  g.connect(c.destination);
  for (const f of freqs) {
    const o = c.createOscillator();
    o.type = type;
    o.frequency.value = f;
    o.connect(g);
    o.start(t0);
    o.stop(t0 + dur + 0.02);
    o.onended = () => { try { o.disconnect(); } catch {} };
  }
  setTimeout(() => { try { g.disconnect(); } catch {} }, (start + dur + 0.2) * 1000);
}

// A burst of filtered noise: paper ticks, tearing.
function noise(start, dur, gain, freq = 2600, q = 1.2, type = 'bandpass') {
  const c = audio();
  if (!c) return;
  const len = Math.max(1, Math.floor(dur * c.sampleRate));
  const buf = c.createBuffer(1, len, c.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = c.createBufferSource();
  src.buffer = buf;
  const f = c.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  const g = c.createGain();
  g.gain.value = gain;
  src.connect(f).connect(g).connect(c.destination);
  src.onended = () => { try { src.disconnect(); f.disconnect(); g.disconnect(); } catch {} };
  src.start(c.currentTime + start);
}

// Telephone keypad: each key is two sine waves played together (row + column).
const DTMF = {
  1: [697, 1209], 2: [697, 1336], 3: [697, 1477],
  4: [770, 1209], 5: [770, 1336], 6: [770, 1477],
  7: [852, 1209], 8: [852, 1336], 9: [852, 1477],
  '*': [941, 1209], 0: [941, 1336], '#': [941, 1477],
};
export const KEY_GAP = 0.12; // seconds between dialled digits

let motor = null;
let tickTimer = 0;

export const sound = {
  get muted() { return muted; },
  set muted(v) {
    muted = !!v;
    try { localStorage.setItem('pf.muted', muted ? '1' : '0'); } catch {}
    if (muted) this.motor(false);
  },

  // Browsers only allow audio after a tap; call this from any tap handler.
  unlock() { audio(); },

  dial(digits) {
    let t = 0;
    for (const d of digits) {
      if (DTMF[d]) tone(DTMF[d], t, 0.075, 0.04);
      t += KEY_GAP;
    }
    tone([1100], t + 0.15, 0.4, 0.035); // CNG: "a fax machine is calling"
  },

  ring() {
    tone([440, 480], 0, 0.45, 0.045);
    tone([440, 480], 0.6, 0.45, 0.045);
  },

  handshake() {
    tone([2100], 0, 0.5, 0.03); // CED answer tone
    for (let i = 0; i < 16; i++) tone([Math.random() < 0.5 ? 1650 : 1850], 0.56 + i * 0.032, 0.034, 0.022);
  },

  rip() {
    for (let i = 0; i < 7; i++) noise(i * 0.028, 0.03, 0.35, 1600 + i * 260, 0.8);
  },

  done() {
    tone([1318], 0, 0.09, 0.035);
    tone([1760], 0.11, 0.14, 0.035);
  },

  error() { tone([330], 0, 0.18, 0.04, 'triangle'); tone([262], 0.2, 0.26, 0.04, 'triangle'); },

  // A contact just came online: a soft rising three-note chime.
  online() {
    tone([1047], 0, 0.12, 0.03);
    tone([1319], 0.12, 0.12, 0.03);
    tone([1568], 0.24, 0.22, 0.03);
  },

  // Paper-feed motor: a low wobbling buzz plus stepper-motor ticks.
  motor(on) {
    if (on && !motor) {
      const c = audio();
      if (!c) return;
      const o = c.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 92;
      const lfo = c.createOscillator();
      lfo.frequency.value = 17;
      const depth = c.createGain();
      depth.gain.value = 6;
      lfo.connect(depth).connect(o.frequency);
      const lp = c.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 560;
      const g = c.createGain();
      g.gain.setValueAtTime(0, c.currentTime);
      g.gain.linearRampToValueAtTime(0.03, c.currentTime + 0.06);
      o.connect(lp).connect(g).connect(c.destination);
      o.start();
      lfo.start();
      motor = { c, nodes: [o, lfo, depth, lp, g], o, lfo, g };
      tickTimer = setInterval(() => noise(0, 0.028, 0.09), 95);
    } else if (!on && motor) {
      const { c, nodes, o, lfo, g } = motor;
      motor = null;
      clearInterval(tickTimer);
      const t = c.currentTime;
      g.gain.cancelScheduledValues(t);
      g.gain.setValueAtTime(g.gain.value, t);
      g.gain.linearRampToValueAtTime(0, t + 0.08);
      setTimeout(() => {
        try { o.stop(); lfo.stop(); } catch {}
        for (const n of nodes) { try { n.disconnect(); } catch {} }
      }, 150);
    }
  },
};

export function buzz(pattern) {
  if (muted || !navigator.vibrate) return;
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return; // browsers refuse before a first tap
  try { navigator.vibrate(pattern); } catch { /* not allowed */ }
}
