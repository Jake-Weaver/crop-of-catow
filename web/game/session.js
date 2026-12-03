// Crop of Catow — game-driver ("session") abstraction (stage 3).
//
// The UI (ui.js) never talks to the `Game` directly — it talks to a *session*.
// Stage 3 ships `localSession` (drives a Game in the browser, plays bots on a
// timer). Stage 4 ships a `netSession` (WebSocket client; the server drives
// the Game + bots) that implements the SAME interface — a drop-in swap:
//
//   const session = localSession(config)          // stage 3
//   // const session = netSession(config)         // stage 4
//
// ---- Session interface (both implementations MUST provide this) ------------
//   session.you            string            the local player's id
//   session.botIds         Set<string>       ids of bot-controlled players
//   session.send(action)   void              one engine action for YOUR turn
//                                           ({type:'roll'} | {type:'moveRobber',hex} |
//                                            {type:'build',kind,cell} | {type:'buy',offer,demand}
//                                            | {type:'trade',with,offer,demand} | {type:'pass'}
//                                            | {type:'placeSettlement',cell}
//                                            | {type:'placeRoad',cell});
//                                            ignored if it's not your turn
//   session.send({type:'chat', text})  void  room chat: trimmed, max 200
//                                            chars (longer -> {type:'error',
//                                            error:'bad-message'}). localSession
//                                            echoes it back with from = your
//                                            name; netSession forwards it to
//                                            the server (which broadcasts
//                                            {type:'chat'} to the room). Not a
//                                            game action — sent regardless of
//                                            whose turn it is.
//   session.on(cb)         () -> unsub       subscribe to messages. `cb(msg)`
//                                           receives exactly the shapes the WS
//                                           protocol sends:
//                                           { type:'state', state }  full engine state
//                                           { type:'end' }          winner set
//                                           { type:'timer', until, kind }  countdown for the
//                                            active human step (until = epoch ms,
//                                            null = no active timer; kind =
//                                            'turn' | 'placement')
//                                           { type:'pause' } | { type:'resume' } |
//                                           { type:'abandon' }
//                                           { type:'chat', from, text, ts }  room
//                                            chat (ts = epoch ms). EPHEMERAL —
//                                            not stored anywhere; a re-joiner
//                                            / late subscriber gets no history.
//   session.on('chat', cb) () -> unsub       overload: `cb(msg)` fires only
//                                           for {type:'chat'} messages
//                                           (msg = {type, from, text, ts}).
//                                           Same for any other message type
//                                           (on('state', cb), ...).
//   session.pause()        void              freeze timers + bot turns (host)
//   session.resume()       void              unfreeze (host)
//   session.abandon()      void              end for everyone; the UI then
//                                           destroys the session / re-locks the gate
//   session.destroy()      void              stop timers / sockets
//
// `config` (both implementations):
//   { players: [{id,name,color}...], bots: [bot spec...], map, mods, seed,
//     timers: {turn, placement} }            (seconds, 0 = off, max 600; the
//     engine clamps — a bad value can't break the game)
//
// Bot specs are the plain objects from `newBot()` in bots.js:
//   { name, personality, level }
// A localSession invents player ids for bots ('b1', 'b2', ...) and plays them
// with chooseBotAction; a netSession sends them to the server instead.

import { Game, BUILD_COSTS } from './engine.js';
import { newBot, chooseBotAction, choosePlacement } from './bots.js';

// Bot pacing: a beat before a bot's first move, quicker moves after.
const BOT_FIRST_DELAY = 1200;
const BOT_STEP_DELAY = 450;
const BOT_CAP = 40;

export function localSession(config) {
  const game = new Game({
    seed: config.seed ?? 0,
    archetype: config.map || 'standard',
    mods: config.mods, // the engine merges/clamps via getMods (safe on bad values)
    timers: config.timers, // {turn, placement} seconds; the engine clamps them
    rng: undefined, // derived from seed inside the engine
    players: [
      ...(config.players || []).map((p, i) => ({
        id: p.id != null ? p.id : 'h' + (i + 1),
        name: p.name || 'Player ' + (i + 1),
        color: p.color || '#e0392b',
      })),
      ...(config.bots || []).map((b, i) => {
        const bot = newBot(b.name || 'Bot ' + (i + 1), b.personality, b.level);
        return {
          id: 'b' + (i + 1),
          name: bot.name,
          color: b.color || null, // color fallback picked below
        };
      }),
    ],
  });
  // Give bots the next unused player color so the board stays color-coded.
  // (Bots are the player defs appended after the humans, ids b1..bN.)
  const palette = ['#e0392b', '#2b6ce0', '#3aa03a', '#e0b42b', '#8e44ad', '#e67e22', '#16a085'];
  const nHumans = (config.players || []).length;
  const nBots = (config.bots || []).length;
  const taken = new Set(game.state.players.slice(0, nHumans).map((p) => p.color));
  for (let i = 0; i < nBots; i++) {
    const p = game.state.players[nHumans + i];
    if (!p) break;
    const c = palette.find((c) => !taken.has(c)) || '#7a5c3e';
    p.color = c;
    taken.add(c);
  }

  const botIds = new Set(
    game.state.players
      .filter((p) => p.id.startsWith('b'))
      .map((p) => p.id)
  );
  const botByName = new Map(
    (config.bots || []).map((b, i) => ['b' + (i + 1), newBot(b.name || 'Bot ' + (i + 1), b.personality, b.level)])
  );

  // The host is the first human player (solo+bots: exactly one human in v1).
  const you = (config.players && config.players.length ? config.players[0] : { id: 'b1' }).id ||
    game.state.players[0].id;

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

  let destroyed = false;
  let timer = null; // bot-step timer
  let countTimer = null; // turn/placement countdown
  let count = null; // {until} epoch ms the countdown expires
  let countRemain = null; // ms left, saved across pause/resume + within-step actions
  let countKey = null; // the step the countdown is armed for
  let paused = false;

  // ---- turn / placement countdown (mirrors the server's semantics) ------------
  function stepKey() {
    const s = game.state;
    if (s.placement) return `pl-${s.placement.piece}-${s.placement.round}-${s.placement.step}`;
    return `t-${s.turnCount}`;
  }

  function clearCount() {
    if (countTimer) {
      clearTimeout(countTimer);
      countTimer = null;
    }
    count = null;
  }

  // Arm (or clear-broadcast) the countdown for the current step. Bots are
  // never timed (they run on their own cadence); a 0-limit config, a paused
  // game or a finished game all broadcast `{type:'timer', until: null}`.
  function armTimer() {
    clearCount();
    const s = game.state;
    const cur = s.players[s.turn];
    const t = s.timers || {};
    const limit = s.placement ? t.placement : t.turn;
    if (s.winner || paused || !limit || botIds.has(cur.id)) {
      countKey = stepKey();
      emit({ type: 'timer', until: null });
      return;
    }
    const key = stepKey();
    const remainMs = key === countKey ? (countRemain ?? limit * 1000) : limit * 1000;
    countKey = key;
    countRemain = remainMs;
    const until = Date.now() + remainMs;
    count = { until };
    countTimer = setTimeout(autoPlay, Math.max(0, remainMs));
    emit({ type: 'timer', until, kind: s.placement ? 'placement' : 'turn' });
  }

  // A stalled human step: auto-play the minimal safe move, then continue.
  function autoPlay() {
    countTimer = null;
    count = null;
    countRemain = null;
    const s = game.state;
    if (destroyed || paused || s.winner) return;
    const cur = s.players[s.turn];
    if (botIds.has(cur.id)) return; // bots run on their own cadence
    try {
      if (s.placement) {
        const auto = choosePlacement(newBot(cur.name, 'balanced', 'medium'), game);
        if (auto.type === 'placeSettlement' || auto.type === 'placeRoad') {
          game.applyAction(auto);
        } else {
          const legal = game.legalActions(cur.id).filter((a) => a.ok);
          if (!legal.length) throw new Error('no legal placement on timeout');
          game.applyAction(legal[0]);
        }
      } else {
        game.applyAction({ type: 'roll' });
        if (game.state.robberPending) {
          game.applyAction({ type: 'moveRobber', hex: autoRobberHex() });
        }
        game.applyAction({ type: 'pass' });
      }
    } catch (e) {
      console.error('[catow] auto-play failed', e);
      return;
    }
    emit({ type: 'state', state: game.state });
    if (game.state.winner) emit({ type: 'end' });
    else {
      scheduleBotStep(true);
      armTimer();
    }
  }

  // A hex to park the robber on for a timed-out 7: keep the current hex if
  // it has no buildings, else the first building-free hex (stable order).
  function autoRobberHex() {
    const s = game.state;
    const empty = (hi) =>
      !s.hexVertices[hi].some((v) => s.players.some((q) => q.settlements.includes(v) || q.cities.includes(v)));
    if (empty(s.robberHex)) return s.robberHex;
    for (let hi = 0; hi < s.hexes.length; hi++) if (empty(hi)) return hi;
    return s.robberHex;
  }

  // freshTurn: the bot's turn JUST started (give it a think) vs a follow-up
  // action within the same turn (quicker).
  function scheduleBotStep(freshTurn) {
    if (destroyed) return;
    const s = game.state;
    if (s.winner) return;
    const cur = s.players[s.turn];
    if (!botIds.has(cur.id)) return; // not a bot's turn — wait for a human send
    if (paused) return; // suspended; resume() re-schedules a pending bot turn
    const delay = freshTurn ? BOT_FIRST_DELAY : BOT_STEP_DELAY;
    timer = setTimeout(() => {
      timer = null;
      if (destroyed || game.state.winner) return;
      if (paused) {
        // Defensive (pause() already cleared us): pick the turn back up.
        timer = setTimeout(() => scheduleBotStep(freshTurn), 500);
        return;
      }
      const bot = botByName.get(cur.id);
      if (!bot) return;
      let action;
      try {
        action = chooseBotAction(bot, game);
      } catch (e) {
        console.error('[catow] bot action failed', e);
        action = { type: 'pass' };
      }
      try {
        game.applyAction(action);
      } catch (e) {
        console.error('[catow] bot action rejected', e);
        // Safety: a bot must never wedge the game — the safest legal move.
        try {
          if (game.state.placement) {
            const legal = game.legalActions(cur.id).filter((a) => a.ok);
            if (legal.length) game.applyAction(legal[0]);
            else game.applyAction({ type: 'pass' });
          } else {
            game.applyAction({ type: 'pass' });
          }
        } catch (e2) {
          console.error('[catow] bot pass rejected', e2);
        }
      }
      emit({ type: 'state', state: game.state });
      if (game.state.winner) emit({ type: 'end' });
      else {
        scheduleBotStep(false); // follow-up action in the same bot turn
        armTimer();
      }
    }, delay);
  }

  function send(payload) {
    if (destroyed) return;
    // Chat is not a game action: echo it locally (a local session IS the
    // room, so you are the only listener). Trimmed, max 200 chars; a
    // longer message gets {type:'error', error:'bad-message'} (mirrors the
    // server's cap) and is not echoed. Works while paused; a finished game
    // is not live, so chat is ignored then.
    if (payload && payload.type === 'chat') {
      const raw = String(payload.text == null ? '' : payload.text).trim();
      if (!raw) return;
      if (raw.length > 200) {
        emit({ type: 'error', error: 'bad-message' });
        return;
      }
      const me = game.state.players.find((p) => p.id === you);
      emit({ type: 'chat', from: me ? me.name : 'You', text: raw, ts: Date.now() });
      return;
    }
    if (paused || game.state.winner) return;
    const s = game.state;
    if (s.players[s.turn].id !== you) return; // only your own actions
    try {
      game.applyAction(payload);
    } catch (e) {
      // Bad action from the UI — report, never crash; the turn is still yours.
      emit({ type: 'error', error: e.message });
      return;
    }
    emit({ type: 'state', state: game.state });
    if (game.state.winner) emit({ type: 'end' });
    else {
      scheduleBotStep(true); // the human's action may have handed the turn to a bot
      armTimer();
    }
  }

  function on(sub, cb) {
    if (typeof sub === 'function') {
      // Existing contract: on(cb) — subscribe to ALL messages.
      listeners.add(sub);
      // A late subscriber gets the current state immediately (same as a WS
      // reconnect: `{type:'join'}` answers with the full state) — plus any
      // live countdown, so a re-mounted UI keeps the clock. Chat is
      // ephemeral: no catch-up for it.
      if (!destroyed) emit({ type: 'state', state: game.state });
      if (count) emit({ type: 'timer', until: count.until, kind: game.state.placement ? 'placement' : 'turn' });
      if (game.state.winner) emit({ type: 'end' });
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

  // ---- pause / resume / abandon (mirrors the server's room methods) ----------
  function pause() {
    if (paused || destroyed || game.state.winner) return;
    paused = true;
    game.state.paused = true;
    if (count) countRemain = Math.max(0, count.until - Date.now());
    clearCount();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    emit({ type: 'pause' });
  }

  function resume() {
    if (!paused || destroyed || game.state.winner) return;
    paused = false;
    game.state.paused = false;
    emit({ type: 'resume' });
    armTimer(); // re-arm any remaining countdown
    scheduleBotStep(true); // re-drive a suspended bot turn
  }

  function abandon() {
    if (destroyed) return;
    paused = false;
    game.state.paused = false;
    clearCount();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    emit({ type: 'abandon' });
  }

  function destroy() {
    destroyed = true;
    if (timer) clearTimeout(timer);
    clearCount();
    listeners.clear();
  }

  const session = {
    you,
    botIds,
    get destroyed() {
      return destroyed;
    },
    send,
    on,
    pause,
    resume,
    abandon,
    destroy,
    // Stage-3 convenience (not part of the interface): the underlying Game,
    // so the UI can show the score breakdown without re-implementing scoring.
    game,
    // Kick things off: the first player is always a human (p1) placing their
    // first settlement — bots wait for their step.
  };

  game.start();
  emit({ type: 'state', state: game.state });
  scheduleBotStep(true);
  armTimer();
  return session;
}
