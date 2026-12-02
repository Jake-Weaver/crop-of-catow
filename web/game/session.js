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
//                                            | {type:'trade',with,offer,demand} | {type:'pass'});
//                                            ignored if it's not your turn
//   session.on(cb)         () -> unsub       subscribe to messages. `cb(msg)`
//                                           receives exactly the shapes the WS
//                                           protocol sends:
//                                           { type:'state', state }  full engine state
//                                           { type:'end' }          winner set
//   session.destroy()      void              stop timers / sockets
//
// `config` (both implementations):
//   { players: [{id,name,color}...], bots: [bot spec...], map, mods, seed }
//
// Bot specs are the plain objects from `newBot()` in bots.js:
//   { name, personality, level }
// A localSession invents player ids for bots ('b1', 'b2', ...) and plays them
// with chooseBotAction; a netSession sends them to the server instead.

import { Game, BUILD_COSTS } from './engine.js';
import { newBot, chooseBotAction } from './bots.js';

// Bot pacing: a beat before a bot's first move, quicker moves after.
const BOT_FIRST_DELAY = 1200;
const BOT_STEP_DELAY = 450;
const BOT_CAP = 40;

export function localSession(config) {
  const game = new Game({
    seed: config.seed ?? 0,
    archetype: config.map || 'standard',
    mods: config.mods, // the engine merges/clamps via getMods (safe on bad values)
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
  let timer = null;

  // freshTurn: the bot's turn JUST started (give it a think) vs a follow-up
  // action within the same turn (quicker).
  function scheduleBotStep(freshTurn) {
    if (destroyed) return;
    const s = game.state;
    if (s.winner) return;
    const cur = s.players[s.turn];
    if (!botIds.has(cur.id)) return; // not a bot's turn — wait for a human send
    const delay = freshTurn ? BOT_FIRST_DELAY : BOT_STEP_DELAY;
    timer = setTimeout(() => {
      timer = null;
      if (destroyed || game.state.winner) return;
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
        // Safety: a bot must never wedge the game — end its turn.
        try {
          game.applyAction({ type: 'pass' });
        } catch (e2) {
          console.error('[catow] bot pass rejected', e2);
        }
      }
      emit({ type: 'state', state: game.state });
      if (game.state.winner) emit({ type: 'end' });
      else scheduleBotStep(false); // follow-up action in the same bot turn
    }, delay);
  }

  function send(action) {
    if (destroyed || game.state.winner) return;
    const s = game.state;
    if (s.players[s.turn].id !== you) return; // only your own actions
    try {
      game.applyAction(action);
    } catch (e) {
      // Bad action from the UI — report, never crash; the turn is still yours.
      emit({ type: 'error', error: e.message });
      return;
    }
    emit({ type: 'state', state: game.state });
    if (game.state.winner) emit({ type: 'end' });
    else scheduleBotStep(true); // the human's action may have handed the turn to a bot
  }

  function on(cb) {
    listeners.add(cb);
    // A late subscriber gets the current state immediately (same as a WS
    // reconnect: `{type:'join'}` answers with the full state).
    if (!destroyed) emit({ type: 'state', state: game.state });
    if (game.state.winner) emit({ type: 'end' });
    return () => listeners.delete(cb);
  }

  function destroy() {
    destroyed = true;
    if (timer) clearTimeout(timer);
    listeners.clear();
  }

  const session = {
    you,
    botIds,
    send,
    on,
    destroy,
    // Stage-3 convenience (not part of the interface): the underlying Game,
    // so the UI can show the score breakdown without re-implementing scoring.
    game,
    // Kick things off: first player is always a human (p1) — bots wait.
  };

  game.start();
  emit({ type: 'state', state: game.state });
  scheduleBotStep(true);
  return session;
}
