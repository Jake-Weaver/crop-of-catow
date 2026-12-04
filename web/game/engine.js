// Crop of Catow — deterministic rules core (original settlement-building game, PEANUTS instead of wheat).
//
// Vanilla ESM, no DOM/browser globals, runs in Node and the browser.
// The authoritative websocket backend (stage 4) owns the state and drives it:
// it validates + applies every action and broadcasts the full JSON state. This
// module is that "the rules" — pure and deterministic (all randomness from an
// injected RNG; if none is given, one is derived from the seed).
//
// Public surface:
//   new Game({ players, seed, archetype, mods, rng, timers })
//     .start()            build board + opening, ready to play
//     .applyAction(act)  dispatch placeSettlement | placeRoad | roll | moveRobber
//                        | build | trade | buy (resources OR {DEV:1} dev card)
//                        | playDevCard | pass
//     .rollDice()
//     .moveRobber(hexIndex)
//     .placeSettlement(playerId, vertexId)  opening placement (free)
//     .placeRoad(playerId, edgeIndex)       opening placement (free)
//     .build(playerId, kind, cell)   kind: settlement|city|road|knight
//     .bankTrade(playerId, offer, demand)
//     .buyDevCard(playerId)          bank trade: 1 sheep + 1 ore + 1 peanut
//     .playDevCard(playerId, card, payload)
//     .playerTrade(p1, p2, offer, demand)
//     .discard(playerId, cards)
//     .score(playerId)
//     .checkWin()
//     .legalActions(playerId)        convenience for bots / UI (stage 2)
//     .clone()
//     .state              plain-JSON-serializable game state
//
// Opening placement (snake draft): after .start(), going around the table
// each player places a settlement and then IMMEDIATELY places a road on that
// settlement — settle, road, settle, road (2 of each) via
// placeSettlement / placeRoad.
// state.placement = {piece:'settlement'|'road', round:1|2, step} | null.
// Draft road rule: each road is placed immediately after the settlement it
// goes on, so a round-r road must touch the settlement placed in round r;
// a player can never put both roads on the same settlement.
// Post-draft settlement rule: a settlement may only be BUILT on a vertex
// adjacent to at least one of the player's own roads (and, as before, not
// edge-adjacent to any other settlement/city).
// Development cards: bought from the bank (1 sheep + 1 ore + 1 peanut for a
// card from the shuffled 25-card devDeck) into the player's hidden hand
// (player.devCards, plain JSON — the UI hides other players' card faces);
// played with playDevCard (one per turn): knight (+1 army, may move the
// robber + steal, no discard), roadBuilder (one free road), yearOfPlenty
// (+2 of the named resource), vp (+1 hidden VP, player.vpCards, in score).
// Largest army uses the EFFECTIVE army: player.army (knights played/built)
// + knight cards still held in devCards.
// state.stats tracks rolls, per-player resources received, and final
// standings (set when a winner is found); state.log keeps the most recent
// 100 per-roll entries (gain, robber, short events — see STATE.md).
//
// All "cards" are resource strings from RESOURCES (+DESERT as a non-resource tile).

import {
  generateBoard,
  deriveGeometry,
  vertexAdjacency,
  mulberry32,
  shuffle,
  RESOURCES,
  DESERT,
} from './maps.js';
import { getMods, clampTimers } from './mods.js';

export const RES = RESOURCES;
export const BUILD_COSTS = {
  settlement: { SHEEP: 1, ORE: 1, WOOD: 1, PEANUTS: 1 },
  road: { ORE: 1, WOOD: 1 },
  city: { ORE: 2, PEANUTS: 3 }, // upgrade: removes the settlement
  knight: { PEANUTS: 5 },
};
const CAP = 7;

// Development cards. The deck per game: 10 knight, 5 of each other card
// (25 total), drawn shuffled from the game rng (state.devDeck).
export const DEV_CARDS = ['knight', 'roadBuilder', 'yearOfPlenty', 'vp'];
// Bank price of a dev card (official: 1 ore + 1 wool/sheep + 1 grain/peanut).
export const DEV_COST = { SHEEP: 1, ORE: 1, PEANUTS: 1 };
// Per-roll log kept on state.log: the most recent LOG_CAP entries.
export const LOG_CAP = 100;

const DEFAULT_PLAYERS = [
  { id: 'p1', name: 'Red', color: '#e0392b' },
  { id: 'p2', name: 'Blue', color: '#2b6ce0' },
  { id: 'p3', name: 'Green', color: '#3aa03a' },
  { id: 'p4', name: 'Yellow', color: '#e0b42b' },
];

function countCards(res) {
  let n = 0;
  for (const k of Object.keys(res || {})) n += res[k] || 0;
  return n;
}
function hasAll(res, cost) {
  for (const k of Object.keys(cost)) if ((res[k] || 0) < cost[k]) return false;
  return true;
}
function pay(res, cost) {
  for (const k of Object.keys(cost)) res[k] = (res[k] || 0) - cost[k];
  return res;
}
function gain(res, cost) {
  for (const k of Object.keys(cost)) res[k] = (res[k] || 0) + cost[k];
  return res;
}

export class Game {
  constructor(cfg = {}) {
    this.seed = (cfg.seed ?? 0) >>> 0;
    this.archetype = cfg.archetype || 'standard';
    this.mods = getMods(cfg.mods);
    this.rng = cfg.rng || mulberry32(this.seed);
    this.timers = clampTimers(cfg.timers); // {turn, placement} seconds (0 = off)

    const raw = cfg.players && cfg.players.length ? cfg.players : DEFAULT_PLAYERS;
    this.playerDefs = raw.map((p, i) => ({
      id: p.id != null ? p.id : 'p' + (i + 1),
      name: p.name || 'Player ' + (i + 1),
      color: p.color || DEFAULT_PLAYERS[i % DEFAULT_PLAYERS.length].color,
    }));

    // Plain-JSON state (no Sets, no functions, no Maps).
    this.state = {
      seed: this.seed,
      archetype: this.archetype,
      mods: this.mods,
      hexes: [],
      vertices: [],
      edges: [],
      vertexAdj: [],
      hexVertices: [],
      players: this.playerDefs.map((d) => ({
        ...d,
        resources: {},
        settlements: [], // vertex ids
        cities: [], // vertex ids
        roads: [], // edge ids
        army: 0, // knights played (built for 5 peanuts or via a knight card)
        devCards: [], // hidden dev-card hand: ['knight','roadBuilder','yearOfPlenty','vp',...]
        vpCards: 0, // victory-point cards played (hidden +1 VP each, in score)
      })),
      robberHex: 0,
      turn: 0,
      turnCount: 0,
      rolled: false,
      robberPending: false,
      lastRoll: null,
      longestRoad: { player: null, length: 0 },
      largestArmy: { player: null, size: 0 },
      winner: null,
      started: false,
      placement: null, // {piece:'settlement'|'road', round:1|2, step} | null
      devDeck: null, // 25-card shuffled dev deck (drawn from the top of this list)
      devPlayed: false, // one dev card per turn (reset on pass)
      log: [], // per-roll entries, most recent LOG_CAP (see STATE.md)
      stats: { rolls: {}, resReceived: {}, rollHistory: [], standings: null },
      stall: 0, // consecutive turns without any build/dev progress
      turnProgress: false, // true if the current turn produced one (anti-stall)
      timers: this.timers, // {turn, placement} seconds (0 = off) — set by the host
      paused: false, // transport-level flag (the server/session toggles it)
    };
  }

  // ---- setup --------------------------------------------------------------
  start() {
    const s = this.state;
    const board = generateBoard(this.seed, this.archetype);
    s.hexes = board.hexes;
    s.robberHex = board.robberHex;

    const geo = deriveGeometry(s.hexes);
    s.vertices = geo.vertices;
    s.edges = geo.edges;
    const adj = vertexAdjacency(s.edges);
    s.vertexAdj = s.vertices.map((_, i) => (adj.get(i) || []).slice());
    // per-hex vertex ids (for production / robber / ports)
    s.hexVertices = s.hexes.map(() => []);
    for (const v of s.vertices) for (const h of v.hexes) s.hexVertices[h].push(v.id);

    // Starting hand (deterministic — no random draw; tracked in stats).
    const startRes = { ...this.mods.startResources };
    if (this.mods.extraPeanuts) startRes.PEANUTS = (startRes.PEANUTS || 0) + 3;
    s.stats = {
      rolls: {},
      resReceived: s.players.map((p) => p.id).reduce((o, id) => {
        o[id] = {};
        for (const k of RES) o[id][k] = 0;
        return o;
      }, {}),
      rollHistory: [],
      standings: null,
    };
    for (const p of s.players) {
      p.resources = {};
      for (const k of Object.keys(startRes)) this._grant(p, k, startRes[k] || 0);
    }

    // Development deck (25 cards), shuffled with the game rng — deterministic
    // per seed. Cards are dealt face-up to the buyer's hidden hand
    // (player.devCards); the UI is responsible for hiding other players' faces.
    const deck = [];
    for (let i = 0; i < 10; i++) deck.push('knight');
    for (const t of ['roadBuilder', 'yearOfPlenty', 'vp'])
      for (let i = 0; i < 5; i++) deck.push(t);
    s.devDeck = shuffle(deck, this.rng);
    s.log = [];
    s.devPlayed = false;

    // Real opening placement (the snake draft): each player places a
    // settlement, then immediately a road on that settlement, twice.
    // Players drive it with placeSettlement / placeRoad.
    s.placement = { piece: 'settlement', round: 1, step: 0 };
    this._recomputeBonuses();
    s.started = true;
    return this;
  }

  // ---- opening placement -----------------------------------------------------
  // Settlement legality: EMPTY vertex (no settlement/city of any player may
  // share a corner — with the road rule below, a shared corner is "road-dead"
  // and could deadlock a draft road), and NOT adjacent (via an edge) to any
  // existing settlement/city of any player (the distance rule: a settlement
  // is never less than two roads from another). Interior corners (touching 3
  // hexes) ARE legal — exactly as a post-draft build() — they just need every
  // edge-adjacent corner to be empty.
  // Road legality: edge not yet taken by any road, adjacent to one of the
  // placer's own settlements/cities (occupying an edge also forbids a second
  // road of any player's on it). DRAFT ROAD RULE: each road is placed
  // IMMEDIATELY after the settlement it goes on (settle, road, settle,
  // road), so a round-r road must touch the settlement placed in round r —
  // the most recently placed one; both roads can never sit on the same
  // settlement. (A late joiner with one settlement + one road places next
  // to its only settlement.)
  _placementSettlementLegal(v) {
    const s = this.state;
    if (!Number.isInteger(v) || v < 0 || v >= s.vertices.length) return false;
    const here = s.players.reduce(
      (n, q) => n + (q.settlements.includes(v) ? 1 : 0) + (q.cities.includes(v) ? 1 : 0),
      0
    );
    if (here >= 1) return false; // corners hold at most ONE building
    return !(s.vertexAdj[v] || []).some((u) =>
      s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u))
    );
  }
  _placementRoadLegal(p, e) {
    const s = this.state;
    if (!Number.isInteger(e) || e < 0 || e >= s.edges.length) return false;
    if (s.players.some((q) => q.roads.includes(e))) return false;
    const ed = s.edges[e];
    if (s.placement && s.placement.piece === 'road') {
      const n = p.settlements.length;
      // Draft rule: the road goes on the settlement JUST placed (in the new
      // settle→road order, that's always the most recent one: round 1 ->
      // settlements[0], round 2 -> settlements[1]).
      const req = !n ? null : p.settlements[n - 1];
      if (req != null && ed.a !== req && ed.b !== req)
        return false;
    }
    if (!this._roadEndpointClear(p, ed)) return false;
    return (
      p.settlements.includes(ed.a) || p.cities.includes(ed.a) ||
      p.settlements.includes(ed.b) || p.cities.includes(ed.b)
    );
  }
  // A road must never sit on another player's building: neither endpoint of
  // the edge may hold a settlement/city that belongs to someone else (an
  // endpoint with the PLACER's own building is fine — that's what the road
  // extends from). Applies to every road placement: draft, post-draft build,
  // and roadBuilder cards.
  _roadEndpointClear(p, ed) {
    const s = this.state;
    for (const v of [ed.a, ed.b]) {
      for (const q of s.players) {
        if (q.id === p.id) continue;
        if (q.settlements.includes(v) || q.cities.includes(v)) return false;
      }
    }
    return true;
  }
  placeSettlement(playerId, cell) {
    const s = this.state;
    this._assertTurn(playerId);
    if (!s.placement || s.placement.piece !== 'settlement')
      throw new Error('opening settlement placement is not active');
    const p = this._player(playerId);
    if (p.settlements.includes(cell) || p.cities.includes(cell))
      throw new Error('that corner already has your building');
    if (!this._placementSettlementLegal(cell))
      throw new Error('illegal settlement spot (occupied, interior, or too close)');
    if (this._vertexHasOpponentRoad(p, cell))
      throw new Error('a settlement cannot sit on another player\'s road');
    p.settlements.push(cell);
    this._advancePlacement();
    return p;
  }
  placeRoad(playerId, cell) {
    const s = this.state;
    this._assertTurn(playerId);
    if (!s.placement || s.placement.piece !== 'road')
      throw new Error('opening road placement is not active');
    const p = this._player(playerId);
    if (p.roads.includes(cell)) throw new Error('you already own that edge');
    if (!this._placementRoadLegal(p, cell))
      throw new Error(
        'a road must touch the settlement you just placed (draft rule: each ' +
          'road is placed immediately after its settlement)'
      );
    p.roads.push(cell);
    this._advancePlacement();
    return p;
  }
  _advancePlacement() {
    const s = this.state;
    const pl = s.placement;
    if (!pl) return;
    const n = s.players.length;
    pl.step += 1;
    if (pl.step < n) {
      s.turn = pl.step;
      return;
    }
    // Round complete — same turn order in every round (Catow keeps the simple
    // order; the official reversed round-2 order is a house-rule variant).
    // Draft order: settle(1) -> road(1) -> settle(2) -> road(2).
    pl.step = 0;
    s.turn = 0;
    if (pl.piece === 'settlement') pl.piece = 'road';
    else if (pl.round === 1) {
      pl.piece = 'settlement';
      pl.round = 2;
    } else {
      s.placement = null; // all placed — normal turns begin with player 0
      s.turn = 0;
    }
  }

  // ---- current player helpers --------------------------------------------
  _player(idxOrId) {
    const s = this.state;
    if (typeof idxOrId === 'number') return s.players[idxOrId];
    return s.players.find((p) => p.id === idxOrId) || null;
  }
  _playerIndex(id) {
    const s = this.state;
    const i = s.players.findIndex((p) => p.id === id);
    return i;
  }
  _current() {
    return this.state.players[this.state.turn];
  }
  _assertTurn(playerId) {
    const s = this.state;
    if (s.winner) throw new Error('game already has a winner');
    if (this._playerIndex(playerId) !== s.turn) throw new Error('not your turn');
  }

  // ---- actions ------------------------------------------------------------
  // action: {type:'placeSettlement',cell} | {type:'placeRoad',cell} |
  //         {type:'roll'} | {type:'moveRobber',hex} |
  //         {type:'build',kind,cell,player?} | {type:'trade',with,offer,demand} |
  //         {type:'buy',offer,demand} | {type:'pass'}
  // Returns the (possibly winning) state.
  applyAction(action) {
    const s = this.state;
    if (s.winner) return s;
    const me = this._current();
    const isPlacement = action.type === 'placeSettlement' || action.type === 'placeRoad';
    if (s.placement && !isPlacement) throw new Error('opening placement must finish first');
    if (!s.placement && isPlacement) throw new Error('opening placement is already over');
    switch (action.type) {
      case 'placeSettlement':
        this.placeSettlement(me.id, action.cell);
        break;
      case 'placeRoad':
        this.placeRoad(me.id, action.cell);
        break;
      case 'roll':
        this.rollDice(me.id);
        break;
      case 'moveRobber':
        this.moveRobber(me.id, action.hex);
        break;
      case 'build':
        this.build(me.id, action.kind, action.cell);
        break;
      case 'trade':
        // player-to-player: `with` = the other player's id
        this.playerTrade(me.id, action.with, action.offer, action.demand);
        break;
      case 'buy':
        // demand {DEV: 1} = buy a dev card (fixed DEV_COST), else a normal
        // bank trade {offer:{RES:amt}, demand:{RES:1}}.
        if (action.demand && action.demand.DEV) this.buyDevCard(me.id);
        else this.bankTrade(me.id, action.offer, action.demand);
        break;
      case 'playDevCard':
        this.playDevCard(me.id, action.card, action);
        break;
      case 'pass':
        this.pass(me.id);
        break;
      default:
        throw new Error('unknown action type: ' + action.type);
    }
    // Anti-stall: a build or actually PLAYING a dev card changes the board
    // state and counts as progress for the turn. Rolls, bank trades, player
    // trades, passes and even dev-card PURCHASES do not — in a walled-in game
    // a bot can oscillate buying/holding dev cards forever, so only a real
    // board change resets the stall.
    if (action.type === 'build' || action.type === 'playDevCard')
      s.turnProgress = true;
    this._recomputeBonuses();
    this.checkWin();
    return s;
  }

  rollDice(playerId) {
    const s = this.state;
    if (playerId != null) this._assertTurn(playerId);
    if (s.rolled) throw new Error('already rolled this turn');
    // Anti-stall: settle the PREVIOUS turn's progress into the stall counter
    // at turn start. Every turn begins with a roll, so this advances exactly
    // once per turn even when a player spins on buys/trades and never passes.
    s.stall = s.turnProgress ? 0 : s.stall + 1;
    s.turnProgress = false;
    let a = 1 + Math.floor(this.rng() * 6);
    let b = 1 + Math.floor(this.rng() * 6);
    let roll = a + b;
    // First-roll-7 rule (official base): if the very first roll of the game
    // is a 7, it is re-rolled; the re-roll decides (if that is a 7 too, the
    // normal 7 path applies: move the robber, everyone discards to the cap).
    if (roll === 7 && s.turnCount === 0) {
      a = 1 + Math.floor(this.rng() * 6);
      b = 1 + Math.floor(this.rng() * 6);
      roll = a + b;
    }
    s.lastRoll = [a, b];
    // Stats: count the effective roll (the re-roll's value, if it happened).
    s.stats.rolls[roll] = (s.stats.rolls[roll] || 0) + 1;
    s.stats.rollHistory.push(roll);
    if (s.stats.rollHistory.length > 10) s.stats.rollHistory.shift();
    // Per-roll log entry (kept to the most recent LOG_CAP). `gain` is filled
    // by _produce; `robber` by the robber/knight move; `events` by the
    // builds / bank buys / dev-card plays of this turn.
    s.log.push({ n: s.turnCount + 1, roll: [a, b], gain: {}, robber: null, events: [] });
    if (s.log.length > LOG_CAP) s.log.splice(0, s.log.length - LOG_CAP);
    s.rolled = true;
    if (roll === 7) {
      s.robberPending = true; // current player must move the robber
      // Everyone over the cap must discard down to CAP (deterministic).
      for (const p of s.players) this._discardTo(p, CAP);
    } else {
      this._produce(roll);
      for (const p of s.players) this._discardTo(p, CAP); // enforce cap
      if (this.mods.robberLuck > 0 && this.rng() < this.mods.robberLuck) {
        s.robberPending = true;
      }
    }
    return roll;
  }

  _produce(roll) {
    const s = this.state;
    const entry = s.log[s.log.length - 1]; // this roll's log entry (if any)
    for (const h of s.hexes) {
      if (h.number !== roll || h.resource === DESERT) continue;
      for (const v of s.hexVertices[h.index]) {
        for (const p of s.players) {
          let mult = 0;
          if (p.settlements.includes(v)) mult = 1;
          if (p.cities.includes(v)) mult = 2;
          if (mult) {
            this._grant(p, h.resource, mult);
            if (entry) {
              entry.gain[p.id] = entry.gain[p.id] || {};
              entry.gain[p.id][h.resource] = (entry.gain[p.id][h.resource] || 0) + mult;
            }
          }
        }
      }
    }
  }

  moveRobber(playerId, hexIndex) {
    const s = this.state;
    this._assertTurn(playerId);
    if (!s.rolled) throw new Error('must roll before moving the robber');
    if (!s.robberPending) throw new Error('no robber move pending');
    if (!Number.isInteger(hexIndex) || hexIndex < 0 || hexIndex >= s.hexes.length) {
      throw new Error('invalid hex');
    }
    s.robberHex = hexIndex;
    s.robberPending = false;
    const entry = s.log[s.log.length - 1];
    if (entry) entry.robber = { hex: hexIndex, movedBy: playerId };
    this._stealFromHex(hexIndex, playerId);
    return s;
  }
  // Steal one random card from a random player who touches `hexIndex` (if
  // any). Shared by the 7-roll robber move and a knight's optional move.
  _stealFromHex(hexIndex, playerId) {
    const s = this.state;
    const victims = s.players.filter((p) =>
      s.hexVertices[hexIndex].some((v) => p.settlements.includes(v) || p.cities.includes(v))
    );
    if (!victims.length) return;
    const victim = victims[Math.floor(this.rng() * victims.length)];
    const cards = Object.keys(victim.resources).filter((k) => victim.resources[k] > 0);
    if (!cards.length) return;
    const card = cards[Math.floor(this.rng() * cards.length)];
    victim.resources[card]--;
    const me = this._player(playerId);
    this._grant(me, card, 1);
    if (me.resources[card] > CAP) this._discardTo(me, CAP);
  }

  build(playerId, kind, cell) {
    const s = this.state;
    this._assertTurn(playerId);
    if (!s.rolled) throw new Error('must roll before building');
    if (s.robberPending) throw new Error('move the robber before building');
    const p = this._player(playerId);
    const cost = BUILD_COSTS[kind];
    if (!cost) throw new Error('unknown build kind: ' + kind);
    if (!hasAll(p.resources, cost)) throw new Error('not enough resources for ' + kind);

    if (kind === 'settlement') {
      const v = cell;
      if (!Number.isInteger(v) || v < 0 || v >= s.vertices.length) throw new Error('bad vertex');
      const here = s.players.reduce(
        (n, q) => n + (q.settlements.includes(v) ? 1 : 0) + (q.cities.includes(v) ? 1 : 0),
        0
      );
      if (here >= 1) throw new Error('that corner already has a building');
      // Not adjacent to any owned vertex (distance rule: every settlement /
      // city is at least one full vertex away).
      const near = (s.vertexAdj[v] || []).some((u) =>
        s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u))
      );
      if (near) throw new Error('settlement too close to an existing one');
      // Post-draft road rule: a built settlement must sit on a corner that
      // touches at least one of the player's own roads.
      if (!this._vertexHasRoad(p, v))
        throw new Error('a settlement needs one of your roads on that corner');
      if (this._vertexHasOpponentRoad(p, v))
        throw new Error('a settlement cannot sit on another player\'s road');
      pay(p.resources, cost);
      p.settlements.push(v);
      this._logEvent(p, 'built a settlement');
    } else if (kind === 'city') {
      const v = cell;
      if (!p.settlements.includes(v)) throw new Error('no settlement to upgrade');
      pay(p.resources, cost);
      p.settlements = p.settlements.filter((x) => x !== v);
      p.cities.push(v);
      this._logEvent(p, 'upgraded a settlement to a city');
    } else if (kind === 'road') {
      const e = cell;
      if (!Number.isInteger(e) || e < 0 || e >= s.edges.length) throw new Error('bad edge');
      if (p.roads.includes(e)) throw new Error('road already there');
      const edge = s.edges[e];
      const owned = p.settlements.includes(edge.a) || p.cities.includes(edge.a) ||
        p.settlements.includes(edge.b) || p.cities.includes(edge.b);
      if (!owned) throw new Error('road needs an owned endpoint');
      if (!this._roadEndpointClear(p, edge))
        throw new Error('a road cannot sit on another player\'s settlement');
      pay(p.resources, cost);
      p.roads.push(e);
      this._logEvent(p, 'built a road');
    } else if (kind === 'knight') {
      pay(p.resources, cost);
      p.army += 1;
      this._logEvent(p, 'built a knight (army ' + p.army + ')');
    } else {
      throw new Error('unknown build kind: ' + kind);
    }
    return p;
  }

  // A corner the player can build a settlement on must touch one of their
  // own roads (post-draft rule; draft placement is exempt — see
  // _placementRoadLegal for the phase-specific road rules).
  _vertexHasRoad(p, v) {
    const s = this.state;
    for (const e of p.roads) {
      const ed = s.edges[e];
      if (ed.a === v || ed.b === v) return true;
    }
    return false;
  }
  // Mirror of _roadEndpointClear: a corner that holds an OPPONENT's road may
  // not become your settlement/city. Without this, a road placed on an empty
  // corner could later be "orphaned" onto a foreign settlement when someone
  // builds there — the visual the 12-03 road-ownership fix closed one way
  // only. In the opening draft this is a no-op (the distance rule already keeps
  // a round-2 settlement off every round-1 road endpoint); it bites in the
  // post-draft build phase.
  _vertexHasOpponentRoad(p, v) {
    const s = this.state;
    for (const q of s.players) {
      if (q.id === p.id) continue;
      for (const e of q.roads) {
        const ed = s.edges[e];
        if (ed.a === v || ed.b === v) return true;
      }
    }
    return false;
  }
  // Free road from a roadBuilder card: unowned edge free-touching one of the
  // player's own settlements/cities (NOT subject to the draft road rule —
  // dev cards can only be played in the normal phase).
  _roadBuilderLegal(p, e) {
    const s = this.state;
    if (!Number.isInteger(e) || e < 0 || e >= s.edges.length) return false;
    if (s.players.some((q) => q.roads.includes(e))) return false;
    const ed = s.edges[e];
    if (!this._roadEndpointClear(p, ed)) return false;
    return (
      p.settlements.includes(ed.a) || p.cities.includes(ed.a) ||
      p.settlements.includes(ed.b) || p.cities.includes(ed.b)
    );
  }

  // ---- development cards ----------------------------------------------------
  // Bank trade: 1 sheep + 1 ore + 1 peanut for the top card of state.devDeck
  // into the buyer's hidden hand (player.devCards).
  buyDevCard(playerId) {
    const s = this.state;
    this._assertTurn(playerId);
    if (!s.rolled) throw new Error('must roll before trading');
    if (!s.devDeck.length) throw new Error('the dev-card deck is empty');
    const p = this._player(playerId);
    if (!hasAll(p.resources, DEV_COST)) throw new Error('not enough resources for a dev card');
    pay(p.resources, DEV_COST);
    p.devCards = p.devCards || [];
    p.devCards.push(s.devDeck.shift());
    this._logEvent(p, 'bought a dev card');
    return p;
  }
  // Play one dev card from the hidden hand (one per turn, after the robber
  // is resolved). `payload` may carry {hex} (knight robber move) /
  // {cell} (roadBuilder edge) / {resource} (yearOfPlenty).
  playDevCard(playerId, card, payload = {}) {
    const s = this.state;
    this._assertTurn(playerId);
    if (!s.rolled) throw new Error('must roll before playing a dev card');
    if (s.robberPending) throw new Error('move the robber before playing a dev card');
    if (s.devPlayed) throw new Error('one dev card per turn');
    const p = this._player(playerId);
    p.devCards = p.devCards || [];
    const i = p.devCards.indexOf(card);
    if (i < 0) throw new Error('you do not hold that dev card');
    p.devCards.splice(i, 1);
    s.devPlayed = true;
    switch (card) {
      case 'knight':
        p.army += 1;
        // The knight may move the robber (+ steal) to a chosen hex; this is a
        // knight move, not a 7-roll, so there is no discard step.
        if (payload.hex != null) {
          if (!Number.isInteger(payload.hex) || payload.hex < 0 || payload.hex >= s.hexes.length)
            throw new Error('invalid hex');
          if (payload.hex === s.robberHex) throw new Error('the robber is already there');
          s.robberHex = payload.hex;
          this._stealFromHex(payload.hex, playerId);
          const entry = s.log[s.log.length - 1];
          if (entry) entry.robber = { hex: payload.hex, movedBy: p.id };
        }
        this._logEvent(p, 'played a knight (army ' + p.army + ')');
        break;
      case 'roadBuilder':
        if (!this._roadBuilderLegal(p, payload.cell))
          throw new Error('illegal edge for the road builder');
        p.roads.push(payload.cell);
        this._logEvent(p, 'built a free road (road builder)');
        break;
      case 'yearOfPlenty':
        if (!RES.includes(payload.resource))
          throw new Error('name a resource for the year of plenty');
        this._grant(p, payload.resource, 2);
        this._discardTo(p, CAP);
        this._logEvent(p, 'played year of plenty (+2 ' + payload.resource + ')');
        break;
      case 'vp':
        p.vpCards = (p.vpCards || 0) + 1;
        this._logEvent(p, 'played a victory-point card');
        break;
      default:
        throw new Error('unknown dev card: ' + card);
    }
    return p;
  }

  // ---- trading ------------------------------------------------------------
  _controlsPort(playerId, pred) {
    const s = this.state;
    const p = this._player(playerId);
    for (const h of s.hexes) {
      if (!h.ports.some(pred)) continue;
      const onIt = s.hexVertices[h.index].some(
        (v) => p.settlements.includes(v) || p.cities.includes(v)
      );
      if (onIt) return true;
    }
    return false;
  }

  bankTrade(playerId, offer, demand) {
    const s = this.state;
    this._assertTurn(playerId);
    if (!s.rolled) throw new Error('must roll before trading');
    const p = this._player(playerId);
    // offer: one resource type; demand: one unit of one resource type.
    const offerKeys = Object.keys(offer).filter((k) => offer[k] > 0);
    const demandKeys = Object.keys(demand).filter((k) => demand[k] > 0);
    if (offerKeys.length !== 1 || demandKeys.length !== 1) throw new Error('single-resource trade only');
    const A = offerKeys[0], B = demandKeys[0];
    if (A === B) throw new Error('no trade');
    if (demand[B] !== 1) throw new Error('demand must be 1 unit');
    const amt = offer[A];
    const baseRatio = this.mods.tradeRatio;
    const anyPort = this._controlsPort(playerId, (pt) => pt.kind === 'any');
    const ratioPortA = this._controlsPort(playerId, (pt) => pt.kind === 'ratio' && pt.resource === A);
    const ok =
      amt === baseRatio || // base named trade
      (anyPort && amt === 3) || // 3:1 any via a controlled 3:1 port
      (ratioPortA && amt === 2); // 2:1 specific via a controlled 2:1 port
    if (!ok) throw new Error('invalid bank trade ratio');
    if (!hasAll(p.resources, { [A]: amt })) throw new Error('not enough resources');
    pay(p.resources, { [A]: amt });
    this._grant(p, B, 1); // _grant both adds the card and records it in stats
    this._discardTo(p, CAP);
    this._logEvent(p, 'traded ' + amt + ' ' + A + ' for 1 ' + B);
    return p;
  }

  playerTrade(playerIdA, playerIdB, offer, demand) {
    const s = this.state;
    this._assertTurn(playerIdA);
    if (!s.rolled) throw new Error('must roll before trading');
    const a = this._player(playerIdA);
    const b = this._player(playerIdB);
    if (!a || !b) throw new Error('unknown player');
    if (!hasAll(a.resources, offer)) throw new Error('A lacks offer');
    if (!hasAll(b.resources, demand)) throw new Error('B lacks demand');
    pay(a.resources, offer);
    gain(a.resources, demand);
    pay(b.resources, demand);
    gain(b.resources, offer);
    for (const k of Object.keys(demand)) this._grant(a, k, demand[k] || 0);
    for (const k of Object.keys(offer)) this._grant(b, k, offer[k] || 0);
    this._discardTo(a, CAP);
    this._discardTo(b, CAP);
    return [a, b];
  }

  // Explicit discard (humans / UI). `cards` = array of resource strings.
  discard(playerId, cards) {
    const s = this.state;
    this._assertTurn(playerId);
    const p = this._player(playerId);
    for (const c of cards) {
      if (!p.resources[c] || p.resources[c] <= 0) throw new Error('cannot discard ' + c);
      p.resources[c]--;
    }
    return p;
  }

  pass(playerId) {
    const s = this.state;
    this._assertTurn(playerId);
    if (!s.rolled) throw new Error('must roll before passing');
    s.turn = (s.turn + 1) % s.players.length;
    s.turnCount++;
    s.rolled = false;
    s.robberPending = false;
    s.devPlayed = false;
    s.lastRoll = null;
    this._recomputeBonuses();
    this.checkWin();
    return s;
  }

  // ---- scoring -------------------------------------------------------------
  _longestRoadLength(p) {
    const s = this.state;
    // Build a vertex graph restricted to this player's roads.
    const adj = new Map();
    for (const e of p.roads) {
      const edge = s.edges[e];
      if (!adj.has(edge.a)) adj.set(edge.a, []);
      if (!adj.has(edge.b)) adj.set(edge.b, []);
      adj.get(edge.a).push(edge.b);
      adj.get(edge.b).push(edge.a);
    }
    let best = 0;
    const nodes = [...adj.keys()];
    for (const start of nodes) {
      // DFS for the longest simple path from `start`.
      const stack = [];
      const path = [start];
      const visited = new Set([start]);
      const dfs = (u) => {
        best = Math.max(best, path.length);
        for (const w of adj.get(u) || []) {
          if (visited.has(w)) continue;
          visited.add(w);
          path.push(w);
          dfs(w);
          path.pop();
          visited.delete(w);
        }
      };
      dfs(start);
    }
    return best; // number of edges in the longest path (nodes-1)
  }

  _recomputeBonuses() {
    const s = this.state;
    if (!s.started) return;
    // Longest road (>= 5 edges, strictly best; ties keep the previous holder).
    const lens = s.players.map((p) => this._longestRoadLength(p));
    const maxLR = Math.max(...lens, 0);
    if (maxLR >= 5) {
      const holders = s.players.map((p, i) => (lens[i] === maxLR ? p.id : null)).filter(Boolean);
      if (holders.length === 1) s.longestRoad = { player: holders[0], length: maxLR };
      else if (holders.length > 1 && s.longestRoad.player && holders.includes(s.longestRoad.player)) {
        s.longestRoad = { player: s.longestRoad.player, length: maxLR };
      } else s.longestRoad = { player: null, length: maxLR };
    } else {
      s.longestRoad = { player: null, length: maxLR };
    }
    // Largest army (>= 3 knights). The EFFECTIVE army counts knights played
    // (p.army) plus knight cards still HELD in the dev-card hand (they count
    // while held; playing one moves it from hand to army, total unchanged).
    const effArmy = (p) =>
      p.army + (p.devCards || []).filter((c) => c === 'knight').length;
    const armies = s.players.map(effArmy);
    const maxArmy = Math.max(...armies, 0);
    if (maxArmy >= 3) {
      const holders = s.players.filter((p) => effArmy(p) === maxArmy).map((p) => p.id);
      if (holders.length === 1) s.largestArmy = { player: holders[0], size: maxArmy };
      else if (s.largestArmy.player && holders.includes(s.largestArmy.player)) {
        s.largestArmy = { player: s.largestArmy.player, size: maxArmy };
      } else s.largestArmy = { player: null, size: maxArmy };
    } else {
      s.largestArmy = { player: null, size: maxArmy };
    }
  }

  score(playerId) {
    const s = this.state;
    const i = this._playerIndex(playerId);
    if (i < 0) return 0;
    const p = s.players[i];
    let sc = p.settlements.length * 1 + p.cities.length * 2 + (p.vpCards || 0);
    if (s.longestRoad.player === p.id) sc += 2;
    if (s.largestArmy.player === p.id) sc += 2;
    return sc;
  }

  checkWin() {
    const s = this.state;
    if (s.winner) return s.winner;
    for (const p of s.players) {
      if (this.score(p.id) >= this.mods.targetScore) {
        s.winner = p.id;
        // Final standings (all players, best first) — feeds the stats screen.
        s.stats.standings = [...s.players]
          .sort((x, y) => this.score(y.id) - this.score(x.id))
          .map((q, i) => ({ rank: i + 1, id: q.id, name: q.name, score: this.score(q.id) }));
        return s.winner;
      }
    }
    // Anti-stall endgame: if the last `stallTurns` turns (default 12, or
    // mods.stallTurns; 0 = off) had NO build / dev-card progress, the game is
    // deadlocked (e.g. both sides walled in by the settlement distance +
    // road rules) — the highest score wins. A tie keeps the game going.
    const limit = this.mods.stallTurns || 12;
    if (limit > 0 && s.stall >= limit) {
      const best = Math.max(...s.players.map((p) => this.score(p.id)));
      const leaders = s.players.filter((p) => this.score(p.id) === best).map((p) => p.id);
      if (leaders.length === 1) {
        s.winner = leaders[0];
        s.stats.standings = [...s.players]
          .sort((x, y) => this.score(y.id) - this.score(x.id))
          .map((q, i) => ({ rank: i + 1, id: q.id, name: q.name, score: this.score(q.id) }));
        return s.winner;
      }
    }
    return null;
  }

  // ---- misc ----------------------------------------------------------------
  // Grant `n` of `resource` to `p` and record it in state.stats.resReceived
  // (total gained the whole game: opening hand, production, trades, steals).
  _grant(p, resource, n = 1) {
    if (!n) return;
    p.resources[resource] = (p.resources[resource] || 0) + n;
    const got = this.state.stats.resReceived[p.id];
    if (got) got[resource] = (got[resource] || 0) + n;
  }
  // Append a short event string to the current roll's log entry (a no-op
  // before the first roll — every loggable action happens after one).
  _logEvent(p, msg) {
    const s = this.state;
    const entry = s.log[s.log.length - 1];
    if (entry) entry.events.push(p.name + ' ' + msg);
  }
  // Deterministic auto-discard down to `cap`, removing from the largest pile.
  _discardTo(p, cap) {
    while (countCards(p.resources) > cap) {
      let maxK = null, maxV = -1;
      for (const k of Object.keys(p.resources)) {
        if (p.resources[k] > maxV) {
          maxV = p.resources[k];
          maxK = k;
        }
      }
      if (maxK == null) break;
      p.resources[maxK]--;
    }
  }

  // Convenience for bots / UI: a list of legal actions the given player may take.
  legalActions(playerId) {
    const s = this.state;
    const out = [];
    if (s.winner) return out;
    if (this._playerIndex(playerId) !== s.turn) return out;
    // During opening placement the only legal actions are the LEGAL
    // placement candidates (filtered — each still carries `ok: true` for
    // callers that filter on it). Draft road rule applied: in the
    // settle→road→settle→road order, each road must touch the settlement
    // JUST placed (road #1 -> settlement #1, road #2 -> settlement #2).
    if (s.placement) {
      const p = this._player(playerId);
      if (s.placement.piece === 'settlement') {
        for (let v = 0; v < s.vertices.length; v++) {
          const own = p.settlements.includes(v) || p.cities.includes(v);
          if (!own && this._placementSettlementLegal(v))
            out.push({ type: 'placeSettlement', cell: v, ok: true });
        }
      } else {
        for (let e = 0; e < s.edges.length; e++)
          if (this._placementRoadLegal(p, e)) out.push({ type: 'placeRoad', cell: e, ok: true });
      }
      return out;
    }
    if (!s.rolled) out.push({ type: 'roll' });
    if (s.rolled) {
      if (s.robberPending) out.push({ type: 'moveRobber', hex: s.robberHex });
      else {
        out.push({ type: 'pass' });
        const p = this._player(playerId);
        for (const kind of Object.keys(BUILD_COSTS)) {
          if (hasAll(p.resources, BUILD_COSTS[kind])) {
            if (kind === 'knight') out.push({ type: 'build', kind });
            else if (kind === 'road') {
              // candidate edges (owned endpoint, not already owned)
              for (let e = 0; e < s.edges.length; e++) {
                const ed = s.edges[e];
                const owned =
                  p.settlements.includes(ed.a) || p.cities.includes(ed.a) ||
                  p.settlements.includes(ed.b) || p.cities.includes(ed.b);
                if (owned && !p.roads.includes(e) && this._roadEndpointClear(p, ed))
                  out.push({ type: 'build', kind, cell: e });
                if (out.length > 200) break;
              }
            } else if (kind === 'settlement') {
              // Post-draft rule: needs at least one of the player's roads on
              // the corner (and the existing occupancy / distance checks).
              for (let v = 0; v < s.vertices.length; v++) {
                if (!s.vertexAdj[v]) continue;
                const here = s.players.reduce(
                  (n, q) => n + (q.settlements.includes(v) ? 1 : 0) + (q.cities.includes(v) ? 1 : 0),
                  0
                );
                const near = (s.vertexAdj[v] || []).some((u) =>
                  s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u))
                );
                if (
                  here === 0 && !near && this._vertexHasRoad(p, v) &&
                  !this._vertexHasOpponentRoad(p, v) // corners hold one building
                )
                  out.push({ type: 'build', kind, cell: v });
              }
            } else if (kind === 'city') {
              for (const v of p.settlements) out.push({ type: 'build', kind, cell: v });
            }
          }
        }
        // Dev cards: buy one from the bank (fixed DEV_COST), or play a held
        // one (one per turn, and only once the robber is resolved).
        if (s.devDeck.length && hasAll(p.resources, DEV_COST))
          out.push({ type: 'buy', offer: { ...DEV_COST }, demand: { DEV: 1 } });
        if (!s.devPlayed) {
          for (const card of p.devCards || []) {
            if (card === 'knight') {
              out.push({ type: 'playDevCard', card }); // army only, no robber move
              for (let h = 0; h < s.hexes.length; h++)
                if (h !== s.robberHex) out.push({ type: 'playDevCard', card, hex: h });
            } else if (card === 'roadBuilder') {
              for (let e = 0; e < s.edges.length; e++)
                if (this._roadBuilderLegal(p, e)) out.push({ type: 'playDevCard', card, cell: e });
            } else if (card === 'yearOfPlenty') {
              for (const res of RES) out.push({ type: 'playDevCard', card, resource: res });
            } else {
              out.push({ type: 'playDevCard', card });
            }
          }
        }
        // Bank trade affordances: the base 4:1 always; better rates only via
        // a port the player controls (settlement/city ON the port hex) —
        // 3:1 from a generic any port, 2:1 from a 2:1 port of resource A.
        const anyPort = this._controlsPort(playerId, (pt) => pt.kind === 'any');
        for (const B of RES) {
          for (const A of RES) {
            if (A === B) continue;
            const ratios = [this.mods.tradeRatio];
            if (anyPort) ratios.push(3);
            if (
              this._controlsPort(playerId, (pt) => pt.kind === 'ratio' && pt.resource === A)
            )
              ratios.push(2);
            for (const r of [...new Set(ratios)].sort((x, y) => x - y)) {
              if ((p.resources[A] || 0) >= r)
                out.push({ type: 'buy', offer: { [A]: r }, demand: { [B]: 1 } });
            }
          }
        }
      }
    }
    return out;
  }

  // Deep-clone the game (state only). Returns a fresh Game sharing config.
  clone() {
    const g = new Game({
      seed: this.state.seed,
      archetype: this.state.archetype,
      mods: this.state.mods,
      players: this.playerDefs,
    });
    g.state = structuredClone(this.state);
    g.rng = this.rng; // share the RNG stream reference (best-effort)
    return g;
  }

  // JSON-safe snapshot of the state (state is already plain JSON).
  toJSON() {
    return this.state;
  }
}
