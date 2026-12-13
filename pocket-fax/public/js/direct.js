// The direct path: a WebRTC data channel straight between the two phones (DTLS-encrypted).
// It is the fastest path. When the networks won't allow it, the call keeps working over the
// switchboard relay (relay.js), and switches here mid-file as soon as this opens.

const CONNECT_TIMEOUT = 15_000;
const DISCONNECT_GRACE = 5_000;
export const LOW_WATER = 256 * 1024;

export class Direct extends EventTarget {
  /**
   * ice:       RTCIceServer[] from the switchboard
   * attempt:   number shared by both phones, so set-up messages of an old attempt are ignored
   * initiator: the caller makes the offer
   * signal:    (data) => void, sends set-up data to the other phone via the switchboard
   */
  constructor({ ice, attempt, initiator, signal }) {
    super();
    this.kind = 'direct';
    this.attempt = attempt;
    this.signal = signal;
    this.open = false;
    this.closed = false;
    this.everOpen = false;
    this.chunk = 16 * 1024;
    this.onData = null;
    this._pending = [];   // their ICE candidates that arrived before their description
    this._outbox = [];    // our candidates, held until our description has been sent
    this._sentSdp = false;

    const pc = new RTCPeerConnection({ iceServers: ice });
    this.pc = pc;
    const dc = pc.createDataChannel('fax', { negotiated: true, id: 0, ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    this.dc = dc;

    dc.onopen = () => {
      if (this.closed) return;
      clearTimeout(this._timer);
      const max = pc.sctp?.maxMessageSize;
      this.chunk = Number.isFinite(max) && max >= 65536 ? 65536 : 16 * 1024;
      this.open = true;
      this.everOpen = true;
      this.dispatchEvent(new Event('open'));
    };
    dc.onclose = () => this.close('channel closed');
    dc.onmessage = (e) => this.onData?.(e.data, this);
    dc.onbufferedamountlow = () => this.dispatchEvent(new Event('drain'));

    pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      const cand = e.candidate.toJSON();
      if (this._sentSdp) this.signal({ a: attempt, cand });
      else this._outbox.push(cand);
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'failed' || s === 'closed') this.close(s);
      else if (s === 'disconnected') {
        clearTimeout(this._grace);
        this._grace = setTimeout(() => { if (pc.connectionState === 'disconnected') this.close('disconnected'); }, DISCONNECT_GRACE);
      } else clearTimeout(this._grace);
    };
    this._timer = setTimeout(() => { if (!this.open) this.close('timeout'); }, CONNECT_TIMEOUT);
    if (initiator) this._offer();
  }

  get buffered() { return this.open ? this.dc.bufferedAmount : Infinity; }

  path() {
    // Was it truly direct, or through a TURN relay? Shown as a small badge.
    return this.pc.getStats().then((stats) => {
      let pair = null;
      stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId); });
      if (!pair) stats.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
      const local = pair && stats.get(pair.localCandidateId);
      return local?.candidateType === 'relay' ? 'turn' : 'p2p';
    }).catch(() => 'p2p');
  }

  send(data) {
    if (!this.open) return false;
    try { this.dc.send(data); return true; } catch { this.close('send failed'); return false; }
  }

  async _offer() {
    try {
      await this.pc.setLocalDescription(await this.pc.createOffer());
      this._sendSdp();
    } catch { this.close('offer failed'); }
  }

  _sendSdp() {
    if (this.closed) return;
    this.signal({ a: this.attempt, sdp: this.pc.localDescription.toJSON() });
    this._sentSdp = true;
    for (const cand of this._outbox.splice(0)) this.signal({ a: this.attempt, cand });
  }

  /** Set-up data from the other phone (already matched to this attempt). */
  async handle(d) {
    if (this.closed) return;
    try {
      if (d.sdp && typeof d.sdp.sdp === 'string' && (d.sdp.type === 'offer' || d.sdp.type === 'answer')) {
        await this.pc.setRemoteDescription({ type: d.sdp.type, sdp: d.sdp.sdp });
        for (const c of this._pending.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
        if (d.sdp.type === 'offer') {
          await this.pc.setLocalDescription(await this.pc.createAnswer());
          this._sendSdp();
        }
      } else if (d.cand && typeof d.cand === 'object') {
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(d.cand).catch(() => {});
        else this._pending.push(d.cand);
      }
    } catch {
      this.close('set-up failed');
    }
  }

  close(why = 'closed') {
    if (this.closed) return;
    this.closed = true;
    const wasOpen = this.open;
    this.open = false;
    clearTimeout(this._timer);
    clearTimeout(this._grace);
    this.dc.onopen = this.dc.onclose = this.dc.onmessage = this.dc.onbufferedamountlow = null;
    this.pc.onicecandidate = this.pc.onconnectionstatechange = null;
    try { this.dc.close(); } catch { /* fine */ }
    try { this.pc.close(); } catch { /* fine */ }
    this.dispatchEvent(new CustomEvent('close', { detail: { why, wasOpen } }));
  }
}
