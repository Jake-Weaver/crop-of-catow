// Crop of Catow — deterministic rules core (original settlement-building game, PEANUTS instead of wheat).
//
// Vanilla ESM, no DOM/browser globals, runs in Node and the browser.
// The authoritative websocket backend (stage 4) owns the state and drives it:
// it validates + applies every action and broadcasts the full JSON state. This
// module is that "the rules" — pure and deterministic (all randomness from an
// injected RNG; if none is given, one is derived from the seed).
//
// Public surface:
//   new Game({ players, seed, archetype, mods, rng })
//     .start()            build board + opening, ready to play
//     .applyAction(act)  dispatch roll | moveRobber | build | trade | buy | pass
//     .rollDice()
//     .moveRobber(hexIndex)
//     .build(playerId, kind, cell)   kind: settlement|city|road|knight
//     .bankTrade(playerId, offer, demand)
//     .playerTrade(p1, p2, offer, demand)
//     .discard(playerId, cards)
//     .score(playerId)
//     .checkWin()
//     .legalActions(playerId)        convenience for bots / UI (stage 2)
//     .clone()
//     .state              plain-JSON-serializable game state
//
// All "cards" are resource strings from RESOURCES (+DESERT as a non-resource tile).

import {
  generateBoard,
  deriveGeometry,
  vertexAdjacency,
  mulberry32,
  RESOURCES,
  DESERT,
} from './maps.js';
import { getMods } from './mods.js';

export const RES = RESOURCES;
export const BUILD_COSTS = {
  settlement: { SHEEP: 1, ORE: 1, WOOD: 1, PEANUTS: 1 },
  road: { ORE: 1, WOOD: 1 },
  city: { ORE: 2, PEANUTS: 3 }, // upgrade: removes the settlement
  knight: { PEANUTS: 5 },
};
const CAP = 7;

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
        army: 0,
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

    // Starting hand (deterministic — no random draw).
    const startRes = { ...this.mods.startResources };
    if (this.mods.extraPeanuts) startRes.PEANUTS = (startRes.PEANUTS || 0) + 3;
    for (const p of s.players) {
      p.resources = {};
      for (const k of Object.keys(startRes)) p.resources[k] = startRes[k] || 0;
    }

    this._placeOpening();
    this._recomputeBonuses();
    s.started = true;
    return this;
  }

  // Fixed legal opening: 1 settlement + 1 road per player on spread perimeter
  // vertices (mutually non-adjacent). Free (no cost) so play can begin.
  _placeOpening() {
    const s = this.state;
    const n = s.players.length;
    // Perimeter vertices: touch <= 2 hexes. Stable sort by (y, x).
    const perimeter = s.vertices
      .map((v, i) => i)
      .filter((i) => s.vertices[i].hexes.length <= 2)
      .sort((a, b) => {
        const va = s.vertices[a], vb = s.vertices[b];
        return va.y - vb.y || va.x - vb.x;
      });
    const adj = s.vertexAdj;
    const chosen = [];
    const adjToChosen = (vid) => chosen.some((c) => (adj[c] || []).includes(vid));
    for (const vid of perimeter) {
      if (chosen.length >= n) break;
      if (adjToChosen(vid)) continue;
      chosen.push(vid);
    }
    // Fallback (very unlikely): pull interior vertices, still non-adjacent.
    if (chosen.length < n) {
      for (let vid = 0; vid < s.vertices.length && chosen.length < n; vid++) {
        if (chosen.includes(vid)) continue;
        if (adjToChosen(vid)) continue;
        chosen.push(vid);
      }
    }
    const usedEdges = new Set();
    for (let i = 0; i < n; i++) {
      const p = s.players[i];
      const v = chosen[i];
      if (v == null) continue;
      p.settlements.push(v);
      // A road extending from the new settlement: first free incident edge.
      let road = null;
      for (const e of s.edges) {
        if (usedEdges.has(s.edges.indexOf(e))) continue;
        if (e.a === v || e.b === v) {
          road = s.edges.indexOf(e);
          break;
        }
      }
      if (road != null) {
        p.roads.push(road);
        usedEdges.add(road);
      }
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
  // action: {type:'roll'} | {type:'moveRobber',hex} |
  //         {type:'build',kind,cell,player?} | {type:'trade',with,offer,demand} |
  //         {type:'buy',offer,demand} | {type:'pass'}
  // Returns the (possibly winning) state.
  applyAction(action) {
    const s = this.state;
    if (s.winner) return s;
    const me = this._current();
    switch (action.type) {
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
        this.bankTrade(me.id, action.offer, action.demand);
        break;
      case 'pass':
        this.pass(me.id);
        break;
      default:
        throw new Error('unknown action type: ' + action.type);
    }
    this._recomputeBonuses();
    this.checkWin();
    return s;
  }

  rollDice(playerId) {
    const s = this.state;
    if (playerId != null) this._assertTurn(playerId);
    if (s.rolled) throw new Error('already rolled this turn');
    const a = 1 + Math.floor(this.rng() * 6);
    const b = 1 + Math.floor(this.rng() * 6);
    const roll = a + b;
    s.lastRoll = [a, b];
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
    for (const h of s.hexes) {
      if (h.number !== roll || h.resource === DESERT) continue;
      for (const v of s.hexVertices[h.index]) {
        for (const p of s.players) {
          let mult = 0;
          if (p.settlements.includes(v)) mult = 1;
          if (p.cities.includes(v)) mult = 2;
          if (mult) p.resources[h.resource] = (p.resources[h.resource] || 0) + mult;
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

    // Steal one random card from a random player on this tile (if any).
    const victims = s.players.filter((p) =>
      s.hexVertices[hexIndex].some((v) => p.settlements.includes(v) || p.cities.includes(v))
    );
    if (victims.length) {
      const victim = victims[Math.floor(this.rng() * victims.length)];
      const cards = Object.keys(victim.resources).filter((k) => victim.resources[k] > 0);
      if (cards.length) {
        const card = cards[Math.floor(this.rng() * cards.length)];
        victim.resources[card]--;
        const me = this._player(playerId);
        me.resources[card] = (me.resources[card] || 0) + 1;
        if (me.resources[card] > CAP) this._discardTo(me, CAP);
      }
    }
    return s;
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
      if (here >= 2) throw new Error('vertex full (max 2 settlements)');
      // Not adjacent to any owned vertex.
      const near = (s.vertexAdj[v] || []).some((u) =>
        s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u))
      );
      if (near) throw new Error('settlement too close to an existing one');
      pay(p.resources, cost);
      p.settlements.push(v);
    } else if (kind === 'city') {
      const v = cell;
      if (!p.settlements.includes(v)) throw new Error('no settlement to upgrade');
      pay(p.resources, cost);
      p.settlements = p.settlements.filter((x) => x !== v);
      p.cities.push(v);
    } else if (kind === 'road') {
      const e = cell;
      if (!Number.isInteger(e) || e < 0 || e >= s.edges.length) throw new Error('bad edge');
      if (p.roads.includes(e)) throw new Error('road already there');
      const edge = s.edges[e];
      const owned = p.settlements.includes(edge.a) || p.cities.includes(edge.a) ||
        p.settlements.includes(edge.b) || p.cities.includes(edge.b);
      if (!owned) throw new Error('road needs an owned endpoint');
      pay(p.resources, cost);
      p.roads.push(e);
    } else if (kind === 'knight') {
      pay(p.resources, cost);
      p.army += 1;
    } else {
      throw new Error('unknown build kind: ' + kind);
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
    gain(p.resources, { [B]: 1 });
    this._discardTo(p, CAP);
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
    // Largest army (>= 3 knights).
    const armies = s.players.map((p) => p.army);
    const maxArmy = Math.max(...armies, 0);
    if (maxArmy >= 3) {
      const holders = s.players.filter((p) => p.army === maxArmy).map((p) => p.id);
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
    let sc = p.settlements.length * 1 + p.cities.length * 2;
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
        return s.winner;
      }
    }
    return null;
  }

  // ---- misc ----------------------------------------------------------------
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
                if (owned && !p.roads.includes(e)) out.push({ type: 'build', kind, cell: e });
                if (out.length > 200) break;
              }
            } else if (kind === 'settlement') {
              for (let v = 0; v < s.vertices.length; v++) {
                if (!s.vertexAdj[v]) continue;
                const here = s.players.reduce(
                  (n, q) => n + (q.settlements.includes(v) ? 1 : 0) + (q.cities.includes(v) ? 1 : 0),
                  0
                );
                const near = (s.vertexAdj[v] || []).some((u) =>
                  s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u))
                );
                if (here < 2 && !near) out.push({ type: 'build', kind, cell: v });
              }
            } else if (kind === 'city') {
              for (const v of p.settlements) out.push({ type: 'build', kind, cell: v });
            }
          }
        }
        // Simple bank trade affordances (base named trade).
        for (const B of RES) {
          for (const A of RES) {
            if (A === B) continue;
            if ((p.resources[A] || 0) >= this.mods.tradeRatio) {
              out.push({ type: 'buy', offer: { [A]: this.mods.tradeRatio }, demand: { [B]: 1 } });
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
