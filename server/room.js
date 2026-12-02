// Crop of Catow — authoritative room (stage 4).
//
// One `Room` owns ONE `Game` (from web/game/engine.js) and drives the
// authoritative turn loop:
//   - humans act via `handleAction(playerId, action)` (validated by the engine);
//   - bots are driven server-side with `chooseBotAction` on a ~1.2s timer;
//   - every applied action broadcasts the full plain-JSON state to all
//     attached human sockets; `{type:'end'}` when a winner is set.
//
// Turn order is seat order over ALL players (humans + bots interleaved):
// [h1, b1..bN, h2, h3, ...] — a late human join is appended to the end.
//
// Headless-testable: `attach`/`detach` take any object with `send(str)` and
// `readyState` (1 = OPEN) — a real `ws` socket or a test fake.
//
// In-memory only (v1): a server restart drops open rooms.

import { Game } from '../web/game/engine.js';
import { newBot, chooseBotAction } from '../web/game/bots.js';

export const MAX_PLAYERS = 4;
export const BOT_DELAY_MS = 1200;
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
  } = {}) {
    this.code = code;
    this.botDelayMs = botDelayMs;
    this.over = false;
    this.humans = []; // [{id, name}]
    this.botSpecs = new Map(); // bot player id -> bot spec (from bots.js)
    this.socketPlayer = new Map(); // socket -> player id
    this.playerSockets = new Map(); // player id -> Set<socket>
    this._botTimer = null;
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

    this.game = new Game({ players, seed, archetype: map, mods });
    this.game.start();
    // Kick off the loop: the first turn is h1's (human) so this is usually a
    // no-op — it exists so a hostless/odd setup can't wedge either.
    this._driveIfBotTurn();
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
    this.broadcast({ type: 'state', state: s });
    if (s.winner) {
      this.over = true;
      this._clearBotTimer();
      this.broadcast({ type: 'end' });
      return;
    }
    const cur = s.players[s.turn];
    if (this.botSpecs.has(cur.id)) this.driveBotTurn(cur.id);
    // Human's turn: if they have no attached socket, the room simply waits —
    // the client reconnects and re-joins by name (full state is on the reply).
  }

  // ---- bots ------------------------------------------------------------------------
  /** Drive one bot's turn on a timer: pick + apply an action, then
   *  `afterAction()` (which drives the next bot if the turn landed on one). */
  driveBotTurn(playerId) {
    if (this.over) return;
    this._clearBotTimer();
    this._botTimer = setTimeout(() => {
      this._botTimer = null;
      const s = this.game.state;
      if (s.winner) return;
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
        // A bot must never wedge the game: fall back to roll-then-pass.
        try {
          if (!this.game.state.rolled) this.game.applyAction({ type: 'roll' });
          this.game.applyAction({ type: 'pass' });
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

  /** Stop all timers (GC / server shutdown). */
  destroy() {
    this._clearBotTimer();
    this.over = true;
  }
}
