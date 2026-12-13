// Optional self-hosted mode: serves the app AND its own signaling server on one port,
// so you don't depend on the public PeerJS server.
//   npm install && npm start        → http://localhost:8080
// Phones need HTTPS for some features (checksums, screen wake lock), so put this
// behind an HTTPS proxy or a tunnel when testing on real devices.

const path = require('path');
const express = require('express');
const { ExpressPeerServer } = require('peer');

const PORT = Number(process.env.PORT) || 8080;
const app = express();
const server = app.listen(PORT, () => console.log(`Pocket Fax on http://localhost:${PORT}`));

// The browser gets a config that points at this same server.
app.get('/js/config.js', (_req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-store').send(
    `export const SIGNAL = { host: location.hostname, port: Number(location.port) || (location.protocol === 'https:' ? 443 : 80), path: '/peerjs', secure: location.protocol === 'https:' };\n` +
    'export const ICE_SERVERS = null;\n',
  );
});

app.use('/peerjs', ExpressPeerServer(server, { path: '/', allow_discovery: false, proxied: true }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, file) {
    if (file.endsWith('.mjs')) res.type('application/javascript');
  },
}));
