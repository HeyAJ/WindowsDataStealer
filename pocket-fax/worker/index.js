// Pocket Fax on Cloudflare Workers.
// Static files come from ./public (Workers static assets). The switchboard is one Durable
// Object that holds every phone's WebSocket. It uses the WebSocket Hibernation API, so an
// idle switchboard costs nothing and keep-alive pings are answered without waking it.

import { DurableObject } from 'cloudflare:workers';
import { Hub } from '../server/hub.js';
import { iceProvider } from '../server/ice.js';

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      const id = env.SWITCHBOARD.idFromName('main');
      return env.SWITCHBOARD.get(id).fetch(request);
    }
    if (pathname === '/healthz') return new Response('ok');
    return env.ASSETS.fetch(request);
  },
};

// Phones ping every 20 s (answered by the runtime without waking the object). A socket that
// has been silent much longer than that belongs to a phone that vanished: close it, so the
// other phone on its call learns straight away.
const SWEEP = 60_000;
const SILENT = 75_000;

export class Switchboard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sweep = Number(env.SWEEP_MS) || SWEEP;
    this.silent = Number(env.SILENT_MS) || SILENT;
    this.conns = new Map();
    this.hub = new Hub({
      store: {
        get: async (num) => (await ctx.storage.get(`n:${num}`)) ?? null,
        put: (num, rec) => ctx.storage.put(`n:${num}`, rec),
      },
      ice: iceProvider(env),
      newPerHour: Number(env.NEW_NUMBERS_PER_HOUR) || undefined,
      callsPerMin: Number(env.CALLS_PER_MINUTE) || undefined,
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // Woken from hibernation: rebuild the switchboard from the sockets that are still open.
    for (const ws of ctx.getWebSockets()) this.hub.restore(this._conn(ws));
  }

  _conn(ws) {
    let conn = this.conns.get(ws);
    if (conn) return conn;
    const saved = ws.deserializeAttachment() || {};
    conn = {
      ip: saved.ip || '',
      at: saved.at || Date.now(),
      seen: 0,
      meta: saved.meta || {},
      send(data) { try { ws.send(data); } catch { /* closed */ } },
      close(code, reason) { try { ws.close(code, reason); } catch { /* closed */ } },
      save() { try { ws.serializeAttachment({ ip: conn.ip, at: conn.at, meta: conn.meta }); } catch (err) { console.error('attachment', err); } },
    };
    this.hub.open(conn);
    this.conns.set(ws, conn);
    return conn;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const conn = this._conn(server);
    conn.ip = request.headers.get('CF-Connecting-IP') || '';
    conn.at = Date.now();
    conn.save();
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + this.sweep);
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() {
    const now = Date.now();
    let open = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const conn = this._conn(ws);
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() || 0;
      if (now - Math.max(pinged, conn.at, conn.seen) > this.silent) {
        try { ws.close(4008, 'silent'); } catch { /* already closed */ }
        await this._closed(ws);
      } else open++;
    }
    if (open) await this.ctx.storage.setAlarm(now + this.sweep);
  }

  async webSocketMessage(ws, message) {
    const conn = this._conn(ws);
    conn.seen = Date.now();
    await this.hub.message(conn, message);
  }

  async webSocketClose(ws, code, reason) {
    await this._closed(ws);
    // Finish the closing handshake (echo the code when it is one we may send).
    const ok = code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code);
    try { if (ok) ws.close(code, reason); else ws.close(); } catch { /* already closed */ }
  }

  async webSocketError(ws) {
    await this._closed(ws);
  }

  async _closed(ws) {
    const conn = this._conn(ws);
    this.conns.delete(ws);
    await this.hub.close(conn);
  }
}
