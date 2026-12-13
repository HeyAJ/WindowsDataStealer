// Where the two phones find each other ("signaling"). Only connection details pass through it;
// files always go directly phone to phone.
//
// null = the free public PeerJS server (0.peerjs.com). Works out of the box for personal use.
// To use your own, run `npm start` in pocket-fax/ (it serves this app and a signaling server
// together and replaces this file automatically), or point this at any PeerServer:
//   export const SIGNAL = { host: 'fax.example.com', port: 443, path: '/peerjs', secure: true };
export const SIGNAL = null;

// STUN/TURN servers for getting through routers. null = PeerJS defaults
// (Google STUN + the public PeerJS TURN relay). Add your own TURN server for strict mobile networks:
//   export const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' },
//     { urls: 'turn:turn.example.com:3478', username: 'user', credential: 'pass' }];
export const ICE_SERVERS = null;
