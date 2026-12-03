// Crop of Catow — authoritative room (stage 4).
//
// One `Room` owns ONE `Game` (from web/game/engine.js) and drives the
// authoritative turn loop:
//   - humans act via `handleAction(playerId, action)` (validated by the engine);
//   - bots are driven server-side with `chooseBotAction` on a ~1.2s timer;
//   - every applied action broadcasts the full plain-JSON state to all
//     attached human sockets; `{type:'end'}` when a winner is set.
//   - turn / placement timers (host-configured seconds, 0 = off): while it is
//     a HUMAN's step, a countdown is armed and broadcast as
//     `{type:'timer', until, kind}` (epoch ms; `until: null` = no active
//     timer). On expiry the server auto-plays: a normal turn = a minimal safe
//     turn (roll — production is still collected — move the robber if a 7,
//     then pass); a placement step = the best legal placement (the shared bot
//     heuristic, first legal on tie/fallback). Bots never time out.
//   - `pause()` / `resume()` freeze (and re-arm) the timer and suspend bot
//     turns, broadcasting `{type:'pause'}` / `{type:'resume'}`; the flag also
//     lives on `state.paused` so a re-joining client sees it. `abandon(id)`
//     (host-only) ends the room for everyone: `{type:'abandon'}`.
//
// Turn order is seat order over ALL players (humans + bots interleaved):
// [h1, b1..bN, h2, h3, ...] — a late human join is appended to the end.
//
// Headless-testable: `attach`/`detach` take any object with `send(str)` and
// `readyState` (1 = OPEN) — a real `ws` socket or a test fake.
//
// In-memory only (v1): a server restart drops open rooms.

import { Game } from '../web/game/engine.js';
import { newBot, chooseBotAction, choosePlacement } from '../web/game/bots.js';
import { clampTimers } from '../web/game/mods.js';

export const MAX_PLAYERS = 4;
export const BOT_DELAY_MS = 1200;
export const MAX_CHAT_LEN = 200; // chat text cap (after trim)
export const LOG_CAP = 100; // state.log entries kept in a broadcast (engine caps its own copy too)
const PALETTE = ['#e0392b', '#2b6ce0', '#3aa03a', '#e0b42b', '#8e44ad', '#e67e22', '#16a085'];

export class Room {
  /**
   * @param {object} cfg
   * @param {string} cfg.code          8-char room code (server-issued)
   * @param {number} [cfg.seed]
   * @param {string} [cfg.map]         map archetype ('standard', ...)
   * @param {object} [cfg.mods]        engine mod config (clamped by getMods)
   * @param {string} [cfg.hostName]
   * @param {string} [cfg.hostColor]
   * @param {Array}  [cfg.bots]        [{name, personality, level}]
   * @param {number} [cfg.botDelayMs]  bot thinking delay (tests use ~1ms)
   * @param {number} [cfg.turnLimit]       seconds for a human's normal turn (0 = off)
   * @param {number} [cfg.placementLimit]  seconds for a human's placement step (0 = off)
   */
  constructor({
    code,
    seed = 0,
    map = 'standard',
    mods,
    hostName = 'Host',
    hostColor,
    bots = [],
    botDelayMs = BOT_DELAY_MS,
    turnLimit,
    placementLimit,
  } = {}) {
    this.code = code;
    this.botDelayMs = botDelayMs;
    this.over = false;
    this.paused = false;
    this.humans = []; // [{id, name}]
    this.botSpecs = new Map(); // bot player id -> bot spec (from bots.js)
    this.socketPlayer = new Map(); // socket -> player id
    this.playerSockets = new Map(); // player id -> Set<socket>
    this._botTimer = null;
    this._timerHandle = null; // turn/placement countdown setTimeout
    this._timer = null; // {until} epoch ms the countdown expires
    this._timerRemain = null; // ms left, saved across pause/resume + within-turn actions
    this._timerKey = null; // the step/turn the current timer is armed for
    this._usedColors = new Set();

    const host = { id: 'h1', name: String(hostName || 'Host'), color: hostColor || PALETTE[0] };
    this._usedColors.add(host.color);
    this.humans.push({ id: host.id, name: host.name });

    const players = [host];
    for (let i = 0; i < bots.length && players.length < MAX_PLAYERS; i++) {
      const b = bots[i] || {};
      const id = 'b' + (i + 1);
      const spec = newBot(b.name || 'Bot ' + (i + 1), b.personality, b.level);
      players.push({ id, name: spec.name, color: this._freshColor() });
      this.botSpecs.set(id, spec);
    }

    this.game = new Game({
      players,
      seed,
      archetype: map,
      mods,
      timers: clampTimers({ turn: turnLimit, placement: placementLimit }),
    });
    this.game.start();
    // Kick off the loop: the first turn is h1's (human) so this is usually a
    // no-op — it exists so a hostless/odd setup can't wedge either.
    this._driveIfBotTurn();
    // Arm the countdown for the first human placement step, if the host
    // configured a placement limit.
    this._armTimer();
  }

  // ---- colors -----------------------------------------------------------------
  _freshColor() {
    const c = PALETTE.find((c) => !this._usedColors.has(c)) || '#7a5c3e';
    this._usedColors.add(c);
    return c;
  }

  // ---- humans -----------------------------------------------------------------
  /** Add a late-joining human (`h2`, `h3`, ...) if there's a free seat.
   *  The new player gets the standard start (resources + a free opening
   *  settlement & road) so the game stays fair. Returns the id, or null
   *  when the room is full. */
  addHuman(name) {
    const s = this.game.state;
    if (s.players.length >= MAX_PLAYERS) return null;
    const id = 'h' + (this.humans.length + 1);
    if (s.players.some((p) => p.id === id)) return null;
    const p = {
      id,
      name: String(name || 'Player ' + (this.humans.length + 1)).slice(0, 18),
      color: this._freshColor(),
      resources: {},
      settlements: [],
      cities: [],
      roads: [],
      army: 0,
    };
    // Same opening hand the engine dealt at start().
    const startRes = { ...this.game.mods.startResources };
    if (this.game.mods.extraPeanuts) startRes.PEANUTS = (startRes.PEANUTS || 0) + 3;
    for (const k of Object.keys(startRes)) p.resources[k] = startRes[k] || 0;
    // Forward-compat: mirror any player field the engine adds (e.g. devCards
    // / vpCards for card phases) from the host player, so the joiner's
    // object matches the shape engine code expects — fresh values, not the
    // host's. The fields above keep their own start-of-game values.
    const mirror = s.players[0];
    if (mirror) {
      for (const k of Object.keys(mirror)) {
        if (k in p) continue;
        const v = mirror[k];
        p[k] = Array.isArray(v) ? [] : v && typeof v === 'object' ? {} : typeof v === 'number' ? 0 : null;
      }
    }
    s.players.push(p);
    this.humans.push({ id, name: p.name });
    this._giveOpening(p);
    return id;
  }

  // Free opening (1 settlement + 1 road) for a late joiner: the first
  // unoccupied, non-adjacent vertex (perimeter first) + first free incident edge.
  _giveOpening(p) {
    const s = this.game.state;
    const occupants = (v) =>
      s.players.reduce((n, q) => n + (q.settlements.includes(v) ? 1 : 0) + (q.cities.includes(v) ? 1 : 0), 0);
    const owned = (v) => s.players.some((q) => q.settlements.includes(v) || q.cities.includes(v));
    const candidates = s.vertices
      .map((_, i) => i)
      .filter((i) => occupants(i) === 0 && !(s.vertexAdj[i] || []).some((u) => owned(u)))
      .sort((a, b) => {
        const va = s.vertices[a], vb = s.vertices[b];
        return va.hexes.length - vb.hexes.length || va.y - vb.y || va.x - vb.x;
      });
    if (!candidates.length) return; // board is full — the joiner just plays from the bank
    const v = candidates[0];
    p.settlements.push(v);
    for (let e = 0; e < s.edges.length; e++) {
      const ed = s.edges[e];
      if ((ed.a === v || ed.b === v) && !p.roads.includes(e)) {
        p.roads.push(e);
        break;
      }
    }
  }

  // ---- sockets ------------------------------------------------------------------
  /** Attach a socket to a human by name (reconnect = same name, same id).
   *  Returns the player id, or null if no human by that name exists. */
  attach(socket, name) {
    const id = this.humans.find((h) => h.name === String(name || '').trim()).id || null;
    if (!id) return null;
    this.socketPlayer.set(socket, id);
    if (!this.playerSockets.has(id)) this.playerSockets.set(id, new Set());
    this.playerSockets.get(id).add(socket);
    return id;
  }

  /** Detach a socket (player id optional — defaults to the socket's binding). */
  detach(socket, playerId) {
    const id = playerId || this.socketPlayer.get(socket);
    this.socketPlayer.delete(socket);
    const set = this.playerSockets.get(id);
    if (set) {
      set.delete(socket);
      if (!set.size) this.playerSockets.delete(id);
    }
  }

  hasAttachedSockets(playerId) {
    return (this.playerSockets.get(playerId) || new Set()).size > 0;
  }

  broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const set of this.playerSockets.values())
      for (const so of set) if (so.readyState === 1) so.send(data);
  }

  _sendError(sockets, message) {
    const data = JSON.stringify({ type: 'error', error: message });
    for (const so of sockets) if (so.readyState === 1) so.send(data);
  }

  /** Plain-JSON snapshot of the state for broadcast: `state.log` (the
   *  engine's per-roll log entries `{n, roll, gain, robber, events}`) is
   *  trimmed to `LOG_CAP` here as defense-in-depth — the engine caps its
   *  own copy, and this keeps a hand-edited or bloated array from ever
   *  reaching a client. Everything else rides through verbatim (new
   *  engine fields like devCards/vpCards round-trip untouched). */
  stateSnapshot() {
    const s = this.game.state;
    if (Array.isArray(s.log) && s.log.length > LOG_CAP) s.log.length = LOG_CAP;
    return s;
  }

  // ---- actions -------------------------------------------------------------------
  /** Apply one engine action for `playerId`'s turn. Returns true only if it
   *  was their turn AND the action was legal (the engine throws otherwise —
   *  we catch it and send `{type:'error'}` to the sending socket).
   *  A malformed action payload is never applied: it surfaces as a
   *  `bad-message` error, so a bad client can't wedge or crash the loop. */
  handleAction(playerId, action, socket) {
    const s = this.game.state;
    const targets = socket ? [socket] : [...(this.playerSockets.get(playerId) || [])];
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      this._sendError(targets, 'bad-message');
      return false;
    }
    if (s.winner) return false;
    if (s.players[s.turn].id !== playerId) return false;
    try {
      this.game.applyAction(action);
    } catch (e) {
      // Engine validation errors (not your turn, move-the-robber-before-
      // building on a 7, illegal build, unknown action type, ...) surface
      // verbatim to the sender; the turn stays where it was.
      this._sendError(targets, e.message);
      return false;
    }
    this.afterAction();
    return true;
  }

  /** After any applied action: broadcast state, fire `{end}` on a winner,
   *  drive bot turns, and stall (wait for a reconnect) if the current human
   *  has no attached socket. */
  afterAction() {
    const s = this.game.state;
    this.broadcast({ type: 'state', state: this.stateSnapshot() });
    if (s.winner) {
      this.over = true;
      this._clearBotTimer();
      this._clearTimer();
      this.broadcast({ type: 'end' });
      return;
    }
    const cur = s.players[s.turn];
    if (this.botSpecs.has(cur.id)) this.driveBotTurn(cur.id);
    // Human's turn: if they have no attached socket, the room simply waits —
    // the client reconnects and re-joins by name (full state is on the reply).
    this._armTimer();
  }

  // ---- chat ---------------------------------------------------------------------
  /** Ephemeral room chat. Trims `text`, caps it at `MAX_CHAT_LEN` (a
   *  longer message is rejected with a `bad-message` error to the sender
   *  and NOT broadcast); only a SEATED player (in `state.players`, not a
   *  bot) of a LIVE room (not over/abandoned) can chat. Broadcasts
   *  `{type:'chat', from: <player name>, text, ts: <epoch ms>}` to every
   *  attached socket — the sender included. Chat is NOT stored in the
   *  state: a re-joiner gets no history. */
  handleChat(playerId, text, socket) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return false; // nothing to say — ignore quietly
    if (raw.length > MAX_CHAT_LEN) {
      this._sendError(socket ? [socket] : [], 'bad-message'); // oversized — rejected
      return false;
    }
    if (this.over) return false; // live rooms only
    const p = this.game.state.players.find((q) => q.id === playerId);
    if (!p || this.botSpecs.has(playerId)) return false; // seated humans only
    this.broadcast({ type: 'chat', from: p.name, text: raw, ts: Date.now() });
    return true;
  }

  // ---- bots ------------------------------------------------------------------------
  /** Drive one bot's turn on a timer: pick + apply an action, then
   *  `afterAction()` (which drives the next bot if the turn landed on one). */
  driveBotTurn(playerId) {
    if (this.over) return;
    if (this.paused) return; // suspended; resume() re-drives a pending bot turn
    this._clearBotTimer();
    this._botTimer = setTimeout(() => {
      this._botTimer = null;
      const s = this.game.state;
      if (this.over || s.winner) return;
      if (this.paused) {
        // Paused mid-think (defensive — pause() clears the timer): pick the
        // turn back up in a moment so a resume still finds it in flight.
        this._botTimer = setTimeout(() => this.driveBotTurn(playerId), 500);
        return;
      }
      const cur = s.players[s.turn];
      if (cur.id !== playerId || !this.botSpecs.has(cur.id)) return; // afterAction drives the right bot
      let action;
      try {
        action = chooseBotAction(this.botSpecs.get(cur.id), this.game);
      } catch (e) {
        console.error('[catow-ws] bot action failed', e);
        action = { type: 'pass' };
      }
      try {
        this.game.applyAction(action);
      } catch (e) {
        // A bot must never wedge the game: fall back to the safest legal move.
        try {
          if (this.game.state.placement) {
            const legal = this.game.legalActions(cur.id).filter((a) => a.ok);
            if (!legal.length) throw new Error('no legal placement for bot');
            this.game.applyAction(legal[0]);
          } else {
            if (!this.game.state.rolled) this.game.applyAction({ type: 'roll' });
            this.game.applyAction({ type: 'pass' });
          }
        } catch (e2) {
          console.error('[catow-ws] bot turn stuck', e2);
          return;
        }
      }
      this.afterAction();
    }, this.botDelayMs);
  }

  _driveIfBotTurn() {
    const s = this.game.state;
    if (s.winner || this.botSpecs.has(s.players[s.turn].id)) this.driveBotTurn(s.players[s.turn].id);
  }

  _clearBotTimer() {
    if (this._botTimer) {
      clearTimeout(this._botTimer);
      this._botTimer = null;
    }
  }

  // ---- turn / placement timers -------------------------------------------------
  /** What step the armed countdown belongs to (a placement step or a turn).
   *  When the key changes after an action the new step gets a FRESH limit;
   *  actions within the same step/turn (e.g. a build before passing) keep
   *  counting down the same clock. */
  _stepKey() {
    const s = this.game.state;
    if (s.placement) return `pl-${s.placement.piece}-${s.placement.round}-${s.placement.step}`;
    return `t-${s.turnCount}`;
  }

  /** Arm (or clear + clear-broadcast) the countdown for the current step.
   *  Only human steps are ever timed; bot steps, 0-limit configs, a paused
   *  room, or a finished game all broadcast `{type:'timer', until: null}`
   *  so clients drop any visible countdown. */
  _armTimer() {
    const s = this.game.state;
    this._clearTimer();
    const cur = s.players[s.turn];
    const limit = s.placement ? s.timers.placement : s.timers.turn;
    if (s.winner || this.over || this.paused || !limit || this.botSpecs.has(cur.id)) {
      this._timerKey = this._stepKey();
      this.broadcast({ type: 'timer', until: null });
      return;
    }
    const key = this._stepKey();
    let remainMs = key === this._timerKey ? (this._timerRemain ?? limit * 1000) : limit * 1000;
    this._timerKey = key;
    this._timerRemain = remainMs;
    const until = Date.now() + remainMs;
    this._timer = { until };
    this._timerHandle = setTimeout(() => this._autoPlay(), Math.max(0, remainMs));
    this.broadcast({ type: 'timer', until, kind: s.placement ? 'placement' : 'turn' });
  }

  _clearTimer() {
    if (this._timerHandle) {
      clearTimeout(this._timerHandle);
      this._timerHandle = null;
    }
    this._timer = null;
  }

  /** Timer expired: auto-play for the stalled human.
   *   - placement step: the best legal placement (the shared bot heuristic;
   *     the first legal option in stable order if that ever bails out);
   *   - normal turn: a minimal safe turn — roll (production is still
   *     collected), move the robber if a 7 forced it (parking on a hex with
   *     no buildings), then pass.
   *  The action goes through the normal afterAction() path, so state,
   *  stats and the next timer all update as usual. */
  _autoPlay() {
    this._timerHandle = null;
    this._timerRemain = null;
    const s = this.game.state;
    if (this.over || s.winner || this.paused) return;
    const cur = s.players[s.turn];
    if (this.botSpecs.has(cur.id)) return; // bots run on their own cadence
    try {
      if (s.placement) {
        const auto = choosePlacement(newBot(cur.name, 'balanced', 'medium'), this.game);
        if (auto.type === 'placeSettlement' || auto.type === 'placeRoad') {
          this.game.applyAction(auto);
        } else {
          const legal = this.game.legalActions(cur.id).filter((a) => a.ok);
          if (!legal.length) throw new Error('no legal placement on timeout');
          this.game.applyAction(legal[0]);
        }
      } else {
        this.game.applyAction({ type: 'roll' });
        if (this.game.state.robberPending) {
          this.game.applyAction({ type: 'moveRobber', hex: this._autoRobberHex() });
        }
        this.game.applyAction({ type: 'pass' });
      }
    } catch (e) {
      console.error('[catow-ws] auto-play failed', e);
      return;
    }
    this.afterAction();
  }

  /** A hex to park the robber on for a timed-out 7: keep the current hex if
   *  it has no buildings, else the first building-free hex (stable order). */
  _autoRobberHex() {
    const s = this.game.state;
    const empty = (hi) =>
      !s.hexVertices[hi].some((v) => s.players.some((q) => q.settlements.includes(v) || q.cities.includes(v)));
    if (empty(s.robberHex)) return s.robberHex;
    for (let hi = 0; hi < s.hexes.length; hi++) if (empty(hi)) return hi;
    return s.robberHex;
  }

  // ---- pause / resume / abandon --------------------------------------------------
  /** Freeze the game: clear the countdown (remembering its remaining time),
   *  suspend bot turns, set `state.paused`, broadcast `{type:'pause'}`. */
  pause() {
    const s = this.game.state;
    if (this.paused || this.over || s.winner) return;
    this.paused = true;
    s.paused = true;
    if (this._timer) this._timerRemain = Math.max(0, this._timer.until - Date.now());
    this._clearTimer();
    this._clearBotTimer();
    this.broadcast({ type: 'pause' });
  }

  /** Unfreeze: re-arm any remaining countdown, re-drive a suspended bot turn,
   *  clear `state.paused`, broadcast `{type:'resume'}`. */
  resume() {
    const s = this.game.state;
    if (!this.paused || this.over || s.winner) return;
    this.paused = false;
    s.paused = false;
    this.broadcast({ type: 'resume' });
    this._armTimer();
    this._driveIfBotTurn();
  }

  /** End the room for EVERYONE (back to the lobby). Host-only: any other
   *  sender gets a `not-host` error. Broadcasts `{type:'abandon'}`. */
  abandon(byPlayerId) {
    if (this.over) return false;
    if (byPlayerId !== 'h1') {
      this._sendError([...(this.playerSockets.get(byPlayerId) || [])], 'not-host');
      return false;
    }
    this.over = true;
    this.paused = false;
    this.game.state.paused = false;
    this._clearBotTimer();
    this._clearTimer();
    this.broadcast({ type: 'abandon' });
    return true;
  }

  /** Stop all timers (GC / server shutdown). */
  destroy() {
    this._clearBotTimer();
    this._clearTimer();
    this.over = true;
  }
}
