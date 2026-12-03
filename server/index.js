// Crop of Catow — HTTP + WebSocket transport (stage 4).
//
//  - `GET /health` -> 200 "ok" (plain node:http, no express)
//  - WS on any path (Caddy forwards `cropofnow.com/catow/ws` here; the
//    upgrade is accepted unconditionally, so no path-strip is needed)
//
// Protocol (canonical — see STATE.md):
//   client -> {type:'create', seed?, map, mods, host:{name,color}, bots:[...],
//              turnLimit?, placementLimit?}   (seconds, 0 = off, max 600;
//              clamped server-side — a bad value falls back to the default)
//   client -> {type:'join', code, name}
//   client -> {type:'action', action}
//   client -> {type:'pause'} | {type:'resume'}   (host; freezes timers + bots)
//   client -> {type:'abandon'}                    (HOST only -> not-host else)
//   client -> {type:'chat', text}                 (trim, max 200 chars; over
//              that -> bad-message to the sender, nothing broadcast; only a
//              seated player of a live room can chat)
//   server -> {type:'room', code, state, you}
//   server -> {type:'state', state} | {type:'error', error} | {type:'end'}
//   server -> {type:'timer', until, kind}         (until = epoch ms, null =
//              no active countdown; kind = 'turn' | 'placement')
//   server -> {type:'pause'} | {type:'resume'} | {type:'abandon'}
//              (abandon: the room is over for everyone — clients go to the
//              lobby; the game's `state.paused` flag covers re-joiners)
//   server -> {type:'chat', from, text, ts}       (ts = epoch ms; EPHEMERAL —
//              not stored in the state, so a re-joiner gets no chat history)
//   `state.log` (the engine's per-roll log, capped at 100 by the engine)
//   rides every full-state broadcast; the server trims its own copy to 100
//   (Room.stateSnapshot) before broadcasting as defense-in-depth.
//   `error` is one of: no-such-room | room-full | room-over | not-host
//   (protocol) or bad-message (malformed JSON / payload) | unknown-message
//   (unknown type) or an engine message (illegal action, e.g. building
//   before moving the robber on a 7). Malformed input never crashes: each
//   bad message gets a {type:'error'} and the socket lives on.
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

// The always-on "default" room: anyone can join it by this fixed code. The
// first person to open it hosts a fresh standard game vs these bots; later
// joins of the same code find it already running and join it.
const DEFAULT_ROOM_CODE = 'PEANUTS';
const DEFAULT_ROOM_BOTS = [
  { name: 'Barnaby', personality: 'balanced', level: 'easy' },
  { name: 'Pepper', personality: 'aggressive', level: 'easy' },
  { name: 'Waldo', personality: 'cautious', level: 'medium' },
];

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
    try {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } catch (e) {
      console.error('[catow-ws] upgrade failed', e);
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    let binding = null; // { code, playerId }
    // A socket 'error' (broken pipe, TLS hiccup) must never crash the
    // process: an unhandled 'error' event on the socket would throw.
    ws.on('error', () => {});
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send(ws, { type: 'error', error: 'bad-message' });
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string')
        return send(ws, { type: 'error', error: 'bad-message' });

      try {
        if (msg.type === 'create') {
          if (binding) return; // one room per socket
          const host =
            msg.host && typeof msg.host === 'object' && !Array.isArray(msg.host) ? msg.host : {};
          // Tolerate garbage: non-object bot entries are dropped (the Room
          // would treat them as defaults anyway). Unknown `map`/`mods` are
          // clamped, never a throw — maps.js falls back to the standard port
          // profile and mods.js's getMods() merges onto the defaults.
          const bots = (Array.isArray(msg.bots) ? msg.bots : [])
            .slice(0, MAX_PLAYERS - 1)
            .filter((b) => b && typeof b === 'object' && !Array.isArray(b));
          const room = new Room({
            code: newCode(),
            // Fresh random board when the client sends no usable seed —
            // "never the same map, unless fate makes it so".
            seed: Number.isFinite(Number(msg.seed))
              ? Number(msg.seed)
              : 1 + Math.floor(Math.random() * 999999),
            map: typeof msg.map === 'string' ? msg.map : 'standard',
            mods:
              msg.mods && typeof msg.mods === 'object' && !Array.isArray(msg.mods)
                ? msg.mods
                : undefined,
            hostName: String(host.name || 'Host').slice(0, 18),
            hostColor: typeof host.color === 'string' && host.color ? host.color : undefined,
            bots,
            // Turn / placement timers (seconds, 0 = off). Room clamps them via
            // clampTimers(), so a garbage value can't break the room.
            turnLimit: Number.isFinite(Number(msg.turnLimit)) ? Number(msg.turnLimit) : undefined,
            placementLimit: Number.isFinite(Number(msg.placementLimit))
              ? Number(msg.placementLimit)
              : undefined,
          });
          rooms.set(room.code, room);
          binding = { code: room.code, playerId: 'h1' };
          room.attach(ws, room.humans[0].name);
          send(ws, { type: 'room', code: room.code, state: room.stateSnapshot(), you: 'h1' });
        } else if (msg.type === 'join') {
          const codeStr = String(msg.code || '');
          let room = rooms.get(codeStr);
          // Always-on default room: the first joiner hosts it (a fresh standard
          // game vs the default bots under the fixed code). The joiner takes
          // the host seat (h1) — mirror the create path's binding — then the
          // bots play on. A later join of the same code finds it running and
          // falls through to a normal late-join below.
          if (!room && codeStr.toUpperCase() === DEFAULT_ROOM_CODE) {
            const hostName = String(msg.name || 'Peanuts').trim().slice(0, 18) || 'Peanuts';
            room = new Room({
              code: DEFAULT_ROOM_CODE,
              // The default room is re-hosted every time it empties — give
              // each incarnation a fresh board, like the create path.
              seed: 1 + Math.floor(Math.random() * 999999),
              map: 'standard',
              hostName,
              bots: DEFAULT_ROOM_BOTS,
            });
            rooms.set(DEFAULT_ROOM_CODE, room);
            binding = { code: room.code, playerId: 'h1' };
            room.attach(ws, hostName);
            send(ws, { type: 'room', code: room.code, state: room.stateSnapshot(), you: 'h1' });
            return;
          }
          if (!room) return send(ws, { type: 'error', error: 'no-such-room' });
          const name = String(msg.name || 'Player').trim().slice(0, 18);
          const existing = room.humans.find((h) => h.name === name);
          let playerId;
          if (existing) {
            // Reconnect: re-attach the same seat by name (full state rides the
            // reply). A reconnect adds NO player, so it is allowed even when the
            // room is full (or finished) — only a brand-new seat is gated below.
            playerId = existing.id;
          } else {
            if (room.game.state.players.length >= MAX_PLAYERS)
              return send(ws, { type: 'error', error: 'room-full' });
            if (room.game.state.winner) return send(ws, { type: 'error', error: 'room-over' });
            playerId = room.addHuman(name);
            if (!playerId) return send(ws, { type: 'error', error: 'room-full' });
          }
          binding = { code: room.code, playerId };
          room.attach(ws, name);
          send(ws, { type: 'room', code: room.code, state: room.stateSnapshot(), you: playerId });
          // A late joiner appears in everyone's state — broadcast it.
          room.broadcast({ type: 'state', state: room.stateSnapshot() });
        } else if (msg.type === 'action') {
          if (!binding) return send(ws, { type: 'error', error: 'bad-message' });
          if (!msg.action || typeof msg.action !== 'object' || Array.isArray(msg.action))
            return send(ws, { type: 'error', error: 'bad-message' });
          const room = rooms.get(binding.code);
          if (!room) return send(ws, { type: 'error', error: 'no-such-room' });
          // Engine validation errors (not your turn, move-the-robber-before-
          // building on a 7, illegal build, ...) come back as {type:'error'}.
          room.handleAction(binding.playerId, msg.action, ws);
        } else if (msg.type === 'pause' || msg.type === 'resume') {
          if (!binding) return send(ws, { type: 'error', error: 'bad-message' });
          const room = rooms.get(binding.code);
          if (!room) return send(ws, { type: 'error', error: 'no-such-room' });
          // Only the host controls pause/resume (anyone can be told to pause
          // via a broadcast, but only h1 can trigger it).
          if (binding.playerId !== 'h1')
            return send(ws, { type: 'error', error: 'not-host' });
          if (msg.type === 'pause') room.pause();
          else room.resume();
        } else if (msg.type === 'abandon') {
          if (!binding) return send(ws, { type: 'error', error: 'bad-message' });
          const room = rooms.get(binding.code);
          if (!room) return send(ws, { type: 'error', error: 'no-such-room' });
          // room.abandon() enforces host-only (sends `not-host` to the
          // sender) and broadcasts {type:'abandon'} to everyone.
          room.abandon(binding.playerId);
        } else if (msg.type === 'chat') {
          // Ephemeral room chat (not stored in state — a re-joiner gets no
          // history). room.handleChat trims + enforces the 200-char cap
          // (oversized -> bad-message to the sender, nothing broadcast) and
          // requires a seated player of a live room.
          if (!binding) return send(ws, { type: 'error', error: 'bad-message' });
          const room = rooms.get(binding.code);
          if (!room) return send(ws, { type: 'error', error: 'no-such-room' });
          room.handleChat(binding.playerId, msg.text, ws);
        } else {
          send(ws, { type: 'error', error: 'unknown-message' });
        }
      } catch (e) {
        // A client message must never crash the process: log + degrade to a
        // protocol error and keep the socket (or drop it if it's dead).
        console.error('[catow-ws] message handler error', e);
        send(ws, { type: 'error', error: 'bad-message' });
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
