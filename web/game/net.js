// Crop of Catow — networked session (stage 4).
//
// A `netSession(config)` is a drop-in for `localSession` (session.js): the
// same `you` / `botIds` / `send(action)` / `on(cb)` / `destroy()` interface,
// and the same `{type:'state' | 'end' | 'error'}` messages, so `ui.js` treats
// them identically. The difference: the server (server/index.js) owns the
// Game + bots; this client just sends its own actions and renders the
// authoritative state it receives.
//
// Wire: `ws(s)://<host>/catow/ws` — same-origin (Caddy proxies the path),
// so no CORS. With `config.code` it sends `{type:'join', code, name}`;
// without it, `{type:'create', ...}` (host). On `{type:'room'}` it sets
// `you`/`code`/`botIds` and emits the initial state.
//
// Reconnect: on close it re-joins by name a few times with backoff — the
// server's room reply carries the full state, so no message log is needed.
// Chat history is EPHEMERAL: server `{type:'chat'}` messages are emitted
// (both to `on(cb)` subscribers as `{type:'chat', from, text, ts}` and to
// `on('chat', cb)` overload subscribers) but NOT replayed on reconnect.
//
// Chat: `session.send({type:'chat', text})` forwards `{type:'chat', text}`
// to the server (which trims, enforces the 200-char cap, and requires a
// seated player of a live room) — chat is not a game action, so it is sent
// regardless of whose turn it is.

export function netSession(config = {}) {
  const name = String(config.name || 'Player').trim().slice(0, 18);
  const isSecure = typeof location !== 'undefined' && location.protocol === 'https:';
  const host = typeof location !== 'undefined' && location.host ? location.host : '127.0.0.1:3101';
  const wsUrl = (isSecure ? 'wss://' : 'ws://') + host + '/catow/ws';

  const listeners = new Set();
  const emit = (msg) => {
    for (const cb of [...listeners]) {
      try {
        cb(msg);
      } catch (e) {
        console.error('[catow] listener error', e);
      }
    }
  };

  let ws = null;
  let destroyed = false;
  let reconnectTimer = null;
  let reconnectsLeft = 5;
  let you = null;
  let code = config.code || null;
  let lastState = null;
  let over = false;
  const botIds = new Set();

  function openSocket() {
    if (destroyed) return;
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      if (destroyed) return;
      // A join (code present) or a create (host). The host supplies
      // bots/map/mods/seed/timers; a friend supplies code + name only.
      // (Timers only matter for the host — the room's clock is fixed at
      // create; the server clamps both values.)
      const msg = code
        ? { type: 'join', code, name }
        : {
            type: 'create',
            seed: config.seed,
            map: config.map || 'standard',
            mods: config.mods,
            host: { name, color: config.color || '#e0392b' },
            bots: (config.bots || []).map((b) => ({
              name: b.name || 'Bot',
              personality: b.personality || 'balanced',
              level: b.level || 'medium',
            })),
            turnLimit:
              config.timers && Number.isFinite(Number(config.timers.turn))
                ? Number(config.timers.turn)
                : undefined,
            placementLimit:
              config.timers && Number.isFinite(Number(config.timers.placement))
                ? Number(config.timers.placement)
                : undefined,
          };
      ws.send(JSON.stringify(msg));
    };
    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(typeof e.data === 'string' ? e.data : '');
      } catch {
        return;
      }
      handle(msg);
    };
    ws.onclose = () => {
      ws = null;
      if (destroyed) return;
      // Reconnect: a code means a room exists on the server — re-join by
      // name a few times with backoff (1s, 2s, 4s, 8s, 8s).
      if (!code || reconnectsLeft-- <= 0) return;
      const delay = Math.min(8000, 1000 * Math.pow(2, 5 - reconnectsLeft));
      reconnectTimer = setTimeout(openSocket, delay);
    };
    ws.onerror = () => {}; // onclose follows; nothing to add
  }

  function handle(msg) {
    if (msg.type === 'room') {
      code = msg.code || code;
      you = msg.you || null;
      over = false;
      reconnectsLeft = 5;
      botIds.clear();
      const s = msg.state || {};
      for (const p of s.players || []) if (p.id.startsWith('b')) botIds.add(p.id);
      lastState = s;
      emit({ type: 'state', state: s });
      if (s.winner) emit({ type: 'end' });
    } else if (msg.type === 'state') {
      lastState = msg.state;
      emit({ type: 'state', state: msg.state });
      if (msg.state && msg.state.winner) over = true;
    } else if (msg.type === 'end') {
      over = true;
      emit({ type: 'end' });
    } else if (msg.type === 'timer') {
      // Countdown for the active HUMAN step (until = epoch ms, null = clear;
      // kind = 'turn' | 'placement'). Pass through for the UI clock.
      emit({ type: 'timer', until: msg.until ?? null, kind: msg.kind || null });
    } else if (msg.type === 'pause' || msg.type === 'resume') {
      emit({ type: msg.type });
    } else if (msg.type === 'abandon') {
      over = true;
      emit({ type: 'abandon' });
    } else if (msg.type === 'chat') {
      // Ephemeral room chat from the server: {type:'chat', from, text, ts}.
      // Not stored / not replayed — a reconnect gets no chat history.
      emit({ type: 'chat', from: msg.from, text: msg.text, ts: msg.ts ?? null });
    } else if (msg.type === 'error') {
      emit({ type: 'error', error: msg.error });
    }
  }

  function send(payload) {
    if (destroyed) return;
    // Chat is not a game action: forward it as {type:'chat', text} (the
    // server trims, enforces the 200-char cap, and requires a seated player
    // of a live room) — regardless of whose turn it is, and even after the
    // game has ended (the server decides; a finished room is not live).
    if (payload && payload.type === 'chat') {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'chat', text: payload.text }));
      return;
    }
    if (over) return;
    // Same contract as localSession: only your own actions. (The server
    // re-validates; this keeps the UI quiet when it's not your turn.)
    try {
      if (lastState && lastState.players && lastState.players[lastState.turn]) {
        if (lastState.players[lastState.turn].id !== you) return;
      }
    } catch {
      /* state shape surprise — let the server decide */
    }
    if (!ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: 'action', action: payload }));
  }

  function on(sub, cb) {
    if (typeof sub === 'function') {
      // Existing contract: on(cb) — subscribe to ALL messages.
      listeners.add(sub);
      // A late subscriber gets the current state immediately (same as a WS
      // reconnect: the room reply / last broadcast carries the full state).
      // Chat is ephemeral — no catch-up, only state (+end on a winner).
      if (lastState) {
        emit({ type: 'state', state: lastState });
        if (lastState.winner) emit({ type: 'end' });
      }
      return () => listeners.delete(sub);
    }
    // Event-name overload: on('chat', ({from, text, ts}) => ...) — `cb`
    // receives the matching message (chat: {type:'chat', from, text, ts}).
    const fn = (m) => {
      if (m && m.type === sub) cb(m);
    };
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function destroy() {
    destroyed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (ws) {
      try {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        ws.close();
      } catch {
        /* already closed */
      }
      ws = null;
    }
    listeners.clear();
  }

  const session = {
    get you() {
      return you;
    },
    get code() {
      return code;
    },
    get destroyed() {
      return destroyed;
    },
    // Can this client control the room (pause / end)? The SERVER decides: it is
    // the client seated in the host seat (`h1`). `you` is null until the room
    // reply, so this starts false and flips true when the reply says `h1`.
    // Deriving it from `you` (not from "did we send a create") is what makes the
    // default room work — its FIRST joiner is seated as `h1` by the server even
    // though the client arrived with a code, so they must still get the controls.
    get host() {
      return you === 'h1';
    },
    botIds,
    send,
    on,
    destroy,
    // Pause / resume / abandon: forwarded to the server, which enforces the
    // host-only rule for pause+abandon and broadcasts the outcome to everyone.
    pause() {
      if (destroyed || !ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({ type: 'pause' }));
    },
    resume() {
      if (destroyed || !ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({ type: 'resume' }));
    },
    abandon() {
      if (destroyed || !ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({ type: 'abandon' }));
    },
  };

  openSocket();
  return session;
}
