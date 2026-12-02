// Crop of Catow — HTTP + WebSocket transport (stage 4).
//
//  - `GET /health` -> 200 "ok" (plain node:http, no express)
//  - WS on any path (Caddy forwards `cropofnow.com/catow/ws` here; the
//    upgrade is accepted unconditionally, so no path-strip is needed)
//
// Protocol (canonical — see STATE.md):
//   client -> {type:'create', seed?, map, mods, host:{name,color}, bots:[...]}
//   client -> {type:'join', code, name}
//   client -> {type:'action', action}
//   server -> {type:'room', code, state, you}
//   server -> {type:'state', state} | {type:'error', error} | {type:'end'}
//
// Rooms live in an in-memory `Map` (v1: a server restart drops open rooms).
// Binds LOOPBACK ONLY (`127.0.0.1:3101`) — Caddy is the sole public entry.

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room, MAX_PLAYERS } from './room.js';

// 8-char codes from an unambiguous alphabet (no 0/O, 1/I/L).
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newCode(len = 8) {
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return out;
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

/** Start the HTTP + WS server (without listening) — returned for tests. */
export function startServer() {
  const rooms = new Map(); // code -> Room

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url.startsWith('/health?'))) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    let binding = null; // { code, playerId }
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || !msg.type) return;

      if (msg.type === 'create') {
        if (binding) return; // one room per socket
        const host = msg.host && typeof msg.host === 'object' ? msg.host : {};
        const bots = Array.isArray(msg.bots) ? msg.bots.slice(0, MAX_PLAYERS - 1) : [];
        const room = new Room({
          code: newCode(),
          seed: Number.isFinite(Number(msg.seed)) ? Number(msg.seed) : 0,
          map: typeof msg.map === 'string' ? msg.map : 'standard',
          mods: msg.mods && typeof msg.mods === 'object' ? msg.mods : undefined,
          hostName: String(host.name || 'Host').slice(0, 18),
          hostColor: typeof host.color === 'string' && host.color ? host.color : undefined,
          bots,
        });
        rooms.set(room.code, room);
        binding = { code: room.code, playerId: 'h1' };
        room.attach(ws, room.humans[0].name);
        send(ws, { type: 'room', code: room.code, state: room.game.state, you: 'h1' });
      } else if (msg.type === 'join') {
        const room = rooms.get(String(msg.code || ''));
        if (!room) return send(ws, { type: 'error', error: 'no-such-room' });
        if (room.game.state.players.length >= MAX_PLAYERS)
          return send(ws, { type: 'error', error: 'room-full' });
        if (room.game.state.winner) return send(ws, { type: 'error', error: 'room-over' });
        const name = String(msg.name || 'Player').trim().slice(0, 18);
        const existing = room.humans.find((h) => h.name === name);
        let playerId;
        if (existing) {
          // Reconnect: re-attach the same seat by name (full state rides the reply).
          playerId = existing.id;
        } else {
          playerId = room.addHuman(name);
          if (!playerId) return send(ws, { type: 'error', error: 'room-full' });
        }
        binding = { code: room.code, playerId };
        room.attach(ws, name);
        send(ws, { type: 'room', code: room.code, state: room.game.state, you: playerId });
        // A late joiner appears in everyone's state — broadcast it.
        room.broadcast({ type: 'state', state: room.game.state });
      } else if (msg.type === 'action') {
        if (!binding) return;
        const room = rooms.get(binding.code);
        if (room) room.handleAction(binding.playerId, msg.action, ws);
      }
    });

    ws.on('close', () => {
      if (binding) {
        const room = rooms.get(binding.code);
        if (room) room.detach(ws, binding.playerId);
      }
    });
  });

  return { server, wss, rooms };
}

// ---- main -----------------------------------------------------------------
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  // Loopback only — Caddy (the sole public entry) proxies /catow/ws here.
  const PORT = Number(process.env.PORT || 3101);
  const HOST = process.env.HOST || '127.0.0.1';
  const { server } = startServer();
  server.listen(PORT, HOST, () => {
    console.log(`[catow-ws] listening on ${HOST}:${PORT} (rooms are in-memory; a restart drops them)`);
  });
}
