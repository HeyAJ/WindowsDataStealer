// Which STUN/TURN servers the phones use to find a direct path to each other.
//
// STUN (free, always on) lets most home and office networks connect directly.
// TURN relays the WebRTC traffic when a network blocks direct connections (common on
// mobile data). It's optional: without it, Pocket Fax falls back to its own encrypted
// relay through the switchboard, so files still get through.
//
// Configure TURN with environment variables (or Worker secrets):
//   Cloudflare Realtime TURN:  TURN_KEY_ID + TURN_KEY_API_TOKEN   (free tier: 1,000 GB/month)
//   Any other TURN server:     TURN_URLS (comma-separated) + TURN_USERNAME + TURN_CREDENTIAL

const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const TTL = 86_400;              // seconds a Cloudflare TURN credential stays valid
const REFRESH = 6 * 3_600_000;   // fetch a fresh one after 6 hours
const RETRY = 60_000;            // after a failed fetch, wait a minute before trying again

export function iceProvider(env = {}, fetchImpl = (...a) => fetch(...a)) {
  let cached = null;
  let until = 0;
  let expires = 0;
  let failedAt = 0;

  const staticTurn = () => {
    const urls = String(env.TURN_URLS || '').split(',').map((u) => u.trim()).filter(Boolean);
    if (!urls.length) return [];
    return [{ urls, username: env.TURN_USERNAME || '', credential: env.TURN_CREDENTIAL || '' }];
  };

  return async function ice() {
    if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
      const now = Date.now();
      if (cached && now < until) return cached;
      if (now - failedAt > RETRY) {
        try {
          const res = await fetchImpl(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ ttl: TTL }),
            },
          );
          if (!res.ok) throw new Error(`TURN credentials: HTTP ${res.status}`);
          const body = await res.json();
          if (!Array.isArray(body.iceServers) || !body.iceServers.length) throw new Error('TURN credentials: no iceServers');
          cached = body.iceServers;
          until = now + REFRESH;
          expires = now + TTL * 1000 - 600_000;
          return cached;
        } catch (err) {
          failedAt = now;
          console.error(String(err?.message || err));
        }
      }
      if (cached && now < expires) return cached; // an older credential is still valid for a while
    }
    return [...STUN, ...staticTurn()];
  };
}
