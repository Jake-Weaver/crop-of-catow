// Crop of Catow — server-side bot AI (stage 2).
//
// Vanilla ESM, no DOM/browser globals: loads in Node (server + tests) and in
// the browser in case a local-solo mode appears later.
//
// Determinism: ALL randomness comes from the game's injected RNG
// (mulberry32(seed) in maps.js). This module never calls Math.random(), so
// (seed + bot config + action history) fully determines the next action.
//
// Public surface:
//   PERSONALITIES             { aggressive, balanced, cautious } (name -> blurb)
//   listPersonalities()      -> ['aggressive','balanced','cautious']
//   LEVELS                   ['easy','medium','hard']
//   newBot(name, personality, level) -> { name, personality, level }
//   chooseBotAction(bot, game) -> ONE engine action for the bot's current turn:
//     { type:'placeSettlement', cell } | { type:'placeRoad', cell } (opening
//     placement) | { type:'roll' } | { type:'moveRobber', hex }
//     | { type:'build', kind, cell }
//     | { type:'buy', offer, demand } (demand {DEV:1} = buy a dev card;
//       the fixed dev price 1 SHEEP + 1 ORE + 1 PEANUTS is offered)
//     | { type:'playDevCard', card, hex?|cell?|resource? }
//     | { type:'trade', with, offer, demand } | { type:'pass' }
//     The bot operates on the CURRENT player (game.state.players[state.turn]) —
//     the server calls it only when it is the bot's turn.
//   choosePlacement(bot, game) -> the best legal opening placement action
//     (shared deterministic heuristic; also used by timer auto-play).
//   runBotTurn(bot, game, cap?) -> convenience loop: roll -> actions -> pass.
//     Applies each action via game.applyAction; returns game.state; stops when
//     the turn ends (pass) or a winner is set.
//
// Deadlock-avoidance (the proven pattern from engine.test.js): expand
// settlements up to ~settleMax (per personality, 3-5) to diversify income,
// then convert to cities / build knights, and use bank trades to fill gaps.
// A bot that can afford nothing passes the turn instead of stalling.

import { RESOURCES } from './maps.js';
import { BUILD_COSTS } from './engine.js';

// ---- personalities ---------------------------------------------------------
// Personality weights tune one shared value function:
//   points    — value of score-producing buildings (settlement/city)
//   income    — value of production quality at a build site
//   diversity — value of touching many distinct resources (anti-starvation)
//   road      — value of road-building / longest-road progress
//   army      — value of knights (largest-army bonus)
//   settleMax — settlements before converting to cities (deadlock pattern)
export const PERSONALITIES = {
  aggressive: 'Runs to the win: rushes settlements and cities, grabs income to afford builds, ignores army/roads.',
  balanced: 'The smart default: mixes income, building, a bit of army and road.',
  cautious: 'Plays safe: diversifies income first, banks before big builds, chases longest-road + army bonuses.',
};

export function listPersonalities() {
  return Object.keys(PERSONALITIES);
}

export const LEVELS = ['easy', 'medium', 'hard'];

const TARGETS = {
  aggressive: { points: 1.6, income: 0.6, diversity: 0.5, road: 0, army: 0, settleMax: 3, settleGate: 0.5 },
  balanced: { points: 1.0, income: 1.0, diversity: 1.0, road: 0.8, army: 0.8, settleMax: 4, settleGate: 0.5 },
  // After the expansion phase cautious stops expanding (settleGate ~ 0) and
  // grinds longest-road + army instead of more settlements.
  cautious: { points: 0.9, income: 1.3, diversity: 1.4, road: 1.2, army: 1.3, settleMax: 5, settleGate: 0.15 },
};
// Any build beats hoarding cards (hoarding risks the 7-card discard), so the
// build bar is low; trades/buys only fire when clearly favorable (higher bar).
const BUILD_THRESHOLD = 1;

// How "hot" each tile number is for production (3-9 the most, 2/12 the least).
const NUM_W = { 2: 0.2, 3: 1, 4: 1, 5: 1, 6: 1, 8: 1, 9: 1, 10: 0.5, 11: 0.5, 12: 0.2 };
const DESERT = 'DESERT';

export function newBot(name, personality = 'balanced', level = 'medium') {
  if (!PERSONALITIES[personality]) personality = 'balanced';
  if (!LEVELS.includes(level)) level = 'medium';
  return { name: String(name || 'Bot'), personality, level };
}

// ---- small shared helpers ---------------------------------------------------
function hasAll(res, cost) {
  for (const k of Object.keys(cost)) if ((res[k] || 0) < cost[k]) return false;
  return true;
}

// Hex income weight for production.
function hexWeight(h) {
  if (h.resource === DESERT || !h.number) return 0;
  return NUM_W[h.number] != null ? NUM_W[h.number] : 0.3;
}

// { quality, distinct } of the production a vertex controls.
function vertexIncome(game, v) {
  const s = game.state;
  let quality = 0;
  const set = new Set();
  for (const hi of s.vertices[v].hexes) {
    const h = s.hexes[hi];
    quality += hexWeight(h);
    if (h.resource !== DESERT) set.add(h.resource);
  }
  return { quality, distinct: set.size };
}

function vertexPorts(game, v) {
  const s = game.state;
  const ports = [];
  for (const hi of s.vertices[v].hexes) for (const pt of s.hexes[hi].ports) ports.push(pt);
  return ports;
}

function controlsPort(game, p, pred) {
  const s = game.state;
  for (const h of s.hexes) {
    if (!h.ports.some(pred)) continue;
    const onIt = s.hexVertices[h.index].some((v) => p.settlements.includes(v) || p.cities.includes(v));
    if (onIt) return true;
  }
  return false;
}

// Buying one more of resource B makes some build affordable? (Lookahead.)
// Returns the best unlocked kind (by UNLOCK_BONUS) or null.
const UNLOCK_BONUS = { city: 14, knight: 12, settlement: 12, road: 4 };
function unlocksBuild(game, p, B) {
  const have = p.resources;
  const haveB = have[B] || 0;
  let best = null;
  for (const kind of Object.keys(BUILD_COSTS)) {
    const cost = BUILD_COSTS[kind];
    const need = cost[B];
    if (!need || haveB >= need) continue; // already have enough (or no need)
    if (haveB + 1 < need) continue; // one unit doesn't fill the gap
    let ok = true;
    for (const k of Object.keys(cost)) if (k !== B && (have[k] || 0) < cost[k]) { ok = false; break; }
    if (ok && (UNLOCK_BONUS[kind] || 0) > (UNLOCK_BONUS[best] || 0)) best = kind;
  }
  return best;
}

function costOf(action) {
  if (action.type === 'build') {
    const c = BUILD_COSTS[action.kind] || {};
    return Object.values(c).reduce((n, v) => n + v, 0);
  }
  return Object.values(action.offer || {}).reduce((n, v) => n + v, 0);
}

// ---- per-kind values ---------------------------------------------------------
function settlementValue(bot, game, p, v) {
  const T = TARGETS[bot.personality];
  const s = game.state;
  const info = vertexIncome(game, v);
  let val = 8 * T.points;
  val += info.quality * 2 * T.income;
  val += info.distinct * 2.5 * T.diversity;
  const own = new Set(p.settlements.concat(p.cities));
  const adj = s.vertexAdj[v] || [];
  val += adj.filter((u) => own.has(u)).length * 2 * T.road; // extend toward a chain
  val += adj.filter((u) => {
    return !s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u));
  }).length * 1 * T.road; // open neighbors = future freedom
  if (bot.level === 'hard') {
    // Port awareness: a build on a port hex buys cheaper trades.
    for (const pt of vertexPorts(game, v)) val += pt.kind === 'any' ? 5 : 3;
  }
  // Deadlock-avoidance phase gate: expand first, then convert/switch strategy.
  const have = p.settlements.length;
  return have < T.settleMax ? val * 1.25 : val * T.settleGate;
}

function cityValue(bot, game, p, v) {
  const T = TARGETS[bot.personality];
  let val = 10 * T.points; // +1 VP plus doubled production at the vertex
  val += vertexIncome(game, v).quality * 1.5 * T.income;
  if (bot.level === 'hard') {
    for (const pt of vertexPorts(game, v)) val += pt.kind === 'any' ? 4 : 2;
  }
  // Don't convert income diversifiers before the expansion phase is done.
  return p.settlements.length < T.settleMax ? val * 0.45 : val;
}

function roadValue(bot, game, p, e) {
  const T = TARGETS[bot.personality];
  // Simulate adding the edge (restored before return).
  let after = 0, before = 0;
  p.roads.push(e);
  after = game._longestRoadLength(p);
  p.roads.pop();
  before = game._longestRoadLength(p);
  let val = (after - before) * 4 * T.road;
  if (after >= 5) val += 20 * T.road; // longest-road bonus in reach
  else if (after === 4) val += 6 * T.road; // one from it
  return val;
}

// Effective army: knights played (p.army) plus knight cards still held in the
// dev-card hand (the engine scores the largest-army bonus this way).
function effArmyOf(p) {
  return p.army + (p.devCards || []).filter((c) => c === 'knight').length;
}

function knightValue(bot, game, p) {
  const T = TARGETS[bot.personality];
  const s = game.state;
  const myArmy = effArmyOf(p);
  let base;
  if (myArmy === 2) {
    const top = Math.max(...s.players.map(effArmyOf));
    base = top <= 2 ? 22 : 12; // reaching 3 = largest-army bonus
  } else if (myArmy >= 3) base = 4; // safety, no extra VP
  else base = 12; // investment: defense now, largest-army later
  return base * T.army;
}

function buyValue(game, p, offer, demand) {
  const A = Object.keys(offer)[0];
  const B = Object.keys(demand)[0];
  const haveA = p.resources[A] || 0;
  const haveB = p.resources[B] || 0;
  const unlock = unlocksBuild(game, p, B);
  // If the buy completes a build, its value IS that build's value; otherwise
  // plain scarcity. (Stacking both double-counts the usefulness of B.)
  let val = unlock ? UNLOCK_BONUS[unlock] : Math.max(0, 3 - haveB) * 3;
  val -= Math.max(0, 2 - haveA) * 2; // don't drain a resource we still need
  return val;
}

// ---- synthesized player-to-player trades (not in legalActions) --------------
// The engine's playerTrade has no ratio rule and no accept step: a 1-for-1 swap
// is always worth more than the 2:1 bank. Offer only true surplus for a
// resource we have zero of: more than the cost of ANY single build, so we
// never trade away a resource an affordable build needs. Legality is
// pre-validated (both sides hold enough).
const MAX_NEED = {};
for (const k of RESOURCES) {
  MAX_NEED[k] = Math.max(...Object.values(BUILD_COSTS).map((c) => c[k] || 0));
}

function playerTrades(bot, game, p) {
  if (bot.level === 'easy') return [];
  const s = game.state;
  const out = [];
  for (const q of s.players) {
    if (q.id === p.id) continue;
    for (const B of RESOURCES) {
      const haveB = p.resources[B] || 0;
      if (haveB !== 0) continue; // only when truly missing it
      if (!(q.resources[B] > 0)) continue; // they don't have it
      for (const A of RESOURCES) {
        if (A === B) continue;
        if ((p.resources[A] || 0) <= MAX_NEED[A]) continue; // offer only surplus
        out.push({
          action: { type: 'trade', with: q.id, offer: { [A]: 1 }, demand: { [B]: 1 } },
          value: 14 + (unlocksBuild(game, p, B) ? 8 : 0),
        });
      }
    }
  }
  return out;
}

// Port-aware bank trades a bot can do better than the base ratio. With the
// default 4:1 base rate these matter at every level above easy — a bot with
// no port access would otherwise be starved of any cheap trade.
function portTrades(bot, game, p) {
  if (bot.level === 'easy') return [];
  const s = game.state;
  const ratio = s.mods.tradeRatio;
  const out = [];
  for (const A of RESOURCES) {
    if ((p.resources[A] || 0) < 2) continue;
    if (controlsPort(game, p, (pt) => pt.kind === 'ratio' && pt.resource === A) && 2 < ratio) {
      for (const B of RESOURCES) {
        if (B !== A) out.push({
          action: { type: 'buy', offer: { [A]: 2 }, demand: { [B]: 1 } },
          value: buyValue(game, p, { [A]: 2 }, { [B]: 1 }) + 4,
        });
      }
    }
    if ((p.resources[A] || 0) >= 3 && controlsPort(game, p, (pt) => pt.kind === 'any') && 3 < ratio) {
      for (const B of RESOURCES) {
        if (B !== A) out.push({
          action: { type: 'buy', offer: { [A]: 3 }, demand: { [B]: 1 } },
          value: buyValue(game, p, { [A]: 3 }, { [B]: 1 }) + 2,
        });
      }
    }
  }
  return out;
}

// ---- dev cards ----------------------------------------------------------------
// Value of PLAYING a held dev card (the engine enforces one per turn, after
// the robber is resolved; determinism comes from value + pickBest tie-breaks).
function devPlayValue(bot, game, p, action) {
  const T = TARGETS[bot.personality];
  const s = game.state;
  switch (action.card) {
    case 'knight': {
      let v = knightValue(bot, game, p); // army only
      if (action.hex != null) {
        // Optional robber move: sit on opponents' buildings, avoid our own
        // (same instincts as pickRobberHex, per chosen hex).
        const h = s.hexes[action.hex];
        let mine = 0, theirs = 0;
        for (const vid of s.hexVertices[action.hex]) {
          for (const q of s.players) {
            const n = (q.settlements.includes(vid) ? 1 : 0) + (q.cities.includes(vid) ? 2 : 0);
            if (!n) continue;
            if (q.id === p.id) mine += n;
            else theirs += n;
          }
        }
        v += (theirs * 3 * (0.5 + hexWeight(h)) - mine * 3) * T.army;
        if (theirs === 0 && mine === 0) v -= 2; // no one to steal from: park only
      }
      return v;
    }
    case 'roadBuilder':
      return roadValue(bot, game, p, action.cell) + 2; // free road beats a bought one
    case 'yearOfPlenty': {
      const B = action.resource;
      const have = (p.resources[B] || 0) + 2;
      let v = 0;
      for (const kind of Object.keys(BUILD_COSTS)) {
        const cost = BUILD_COSTS[kind];
        if (!cost[B]) continue;
        if (have >= cost[B] && hasAll({ ...p.resources, [B]: have }, cost))
          v = Math.max(v, (UNLOCK_BONUS[kind] || 0) + 4);
      }
      return Math.max(v, Math.max(0, 3 - (p.resources[B] || 0)) * 2.5);
    }
    case 'vp':
      // +1 hidden VP — cheaper than a city's +1 VP; top priority when it can
      // finish the game.
      return 7 * T.points + (s.mods.targetScore - game.score(p.id) <= 3 ? 5 : 0);
    default:
      return 0;
  }
}
// Value of BUYING a card from the bank (top of a 25-card shuffled deck — the
// exact card is unknown; base value + situational uplifts). A VP card is the
// cheapest +1 on the board (3 resources for a hidden point), so this must
// clear the trade bar (10) mid-game: otherwise strategic bots never buy
// cards and the easy bot's random card play wins them.
function devBuyValue(bot, game, p) {
  const T = TARGETS[bot.personality];
  const s = game.state;
  const nearWin = s.mods.targetScore - game.score(p.id) <= 4;
  // Knights are dead weight for personalities that never score army
  // (aggressive: T.army = 0) — only buy when a VP card could actually win.
  if (T.army === 0 && !nearWin) return 3;
  let v = 6; // a card is worth its 3-resource cost plus hidden VP potential
  if (T.army > 0 && effArmyOf(p) < 3) v += 5 * T.army; // a knight is likely + useful
  if (nearWin) v += 4; // a VP card could win
  return v;
}

// ---- robber placement --------------------------------------------------------
// The engine's robber steals one card from a random building on the hex, so:
// sit on opponents' buildings (weighted by tile hotness), avoid our own.
function pickRobberHex(bot, game) {
  const s = game.state;
  const p = s.players[s.turn];
  if (bot.level === 'easy') return s.robberHex; // no-op park
  const leader = s.players.reduce((a, b) => (game.score(b.id) > game.score(a.id) ? b : a));
  let best = s.robberHex, bestV = -Infinity;
  for (let hi = 0; hi < s.hexes.length; hi++) {
    const h = s.hexes[hi];
    const verts = s.hexVertices[hi];
    let mine = 0, theirs = 0, leaderB = 0;
    for (const vid of verts) {
      for (const q of s.players) {
        const n = (q.settlements.includes(vid) ? 1 : 0) + (q.cities.includes(vid) ? 2 : 0);
        if (!n) continue;
        if (q.id === p.id) mine += n;
        else { theirs += n; if (q.id === leader.id) leaderB += n; }
      }
    }
    let v = theirs * 6 * (0.5 + hexWeight(h));
    if (mine > 0) v -= mine * 4;
    if (bot.personality === 'aggressive' && leaderB > 0) v += leaderB * 3; // hit the threat
    if (bot.personality === 'cautious' && theirs > 0) v += 1; // stop income, stay safe
    if (v > bestV) { bestV = v; best = hi; }
  }
  return best;
}

// ---- opening placement heuristic ---------------------------------------------
// Deterministic (no rng): settle where the best-probability-number hexes pay
// (plus income diversity and open neighbors for future expansion); put roads
// on the hottest hexes touching your own settlements. All three personalities
// share it; ties keep the lowest-index option, so the choice is stable.
export function choosePlacement(bot, game) {
  const s = game.state;
  if (!s.placement) return { type: 'pass' }; // defensive
  const p = s.players[s.turn];
  const legal = game.legalActions(p.id).filter((a) => a.ok);
  if (!legal.length) return { type: 'pass' }; // defensive
  let best = legal[0];
  let bestV = -Infinity;
  for (const a of legal) {
    let v;
    if (a.type === 'placeSettlement') {
      const info = vertexIncome(game, a.cell);
      v = info.quality + info.distinct * 0.5;
      const adj = s.vertexAdj[a.cell] || [];
      v += adj.filter((u) =>
        !s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u))
      ).length * 0.3;
    } else {
      const h = s.hexes[s.edges[a.cell].hex];
      v = h && h.number != null && NUM_W[h.number] != null ? NUM_W[h.number] : 0.3;
      v += roadValue(bot, game, p, a.cell) * 0.5; // chain-building still helps
    }
    if (v > bestV) {
      bestV = v;
      best = a;
    }
  }
  return { type: best.type, cell: best.cell };
}

// ---- main entry: one action ---------------------------------------------------
// Trade/buy bar: a swap only fires when clearly favorable; lower it near the
// win line so a bot that has "nothing great" still keeps moving toward the
// finish instead of stalling.
function tradeThreshold(bot, game, p) {
  // Aggressive grabs income (buys that fill gaps) to keep affording builds.
  if (bot.personality === 'aggressive') return 5;
  // Others: trades only when clearly favorable; lower the bar near the win.
  return game.score(p.id) >= game.state.mods.targetScore - 2 ? 5 : 10;
}

function pickBest(cands, hard) {
  let best = null;
  for (const c of cands) {
    if (!best) { best = c; continue; }
    const d = c.value - best.value;
    const better = hard
      ? d > 0 || (d === 0 && costOf(c.action) < costOf(best.action)) // greedy value-per-cost
      : d > 0;
    if (better) best = c;
  }
  return best;
}

// Cap on resource transactions (buy + trade) a bot makes in one turn. On a
// walled-in board (no legal build) an uncapped bot spins on buys/trades
// forever and never ends its turn, so the engine's anti-stall counter (which
// advances per turn) can't trip and the game runs to the action cap. Capping
// forces the bot to pass, ending the turn. Builds and dev-card plays are
// board progress and are NOT counted against the cap.
const TX_CAP = 5;
function capTx(bot, game, act) {
  if (act.type !== 'buy' && act.type !== 'trade') return act;
  const s = game.state;
  if (s.turnCount !== bot._turnCount) { bot._turnCount = s.turnCount; bot._tx = 0; }
  if (bot._tx >= TX_CAP) return { type: 'pass' };
  bot._tx++;
  return act;
}

export function chooseBotAction(bot, game) {
  const s = game.state;
  if (s.winner) return { type: 'pass' }; // defensive: nothing to do
  const p = s.players[s.turn]; // the server only calls us on the bot's turn
  if (s.placement) return choosePlacement(bot, game); // opening step first
  if (!s.rolled) return { type: 'roll' };
  if (s.robberPending) return { type: 'moveRobber', hex: pickRobberHex(bot, game) };

  // easy: frequently pick a random legal build/buy/dev-card instead of best.
  const legal = game.legalActions(p.id).filter(
    (a) => a.type === 'build' || a.type === 'buy' || a.type === 'playDevCard'
  );
  if (bot.level === 'easy' && legal.length && game.rng() < 0.4) {
    return capTx(bot, game, legal[Math.floor(game.rng() * legal.length)]);
  }

  // Candidates: builds + dev-card plays from the engine's legal list, plus
  // synthesized port trades (medium+) and player trades (medium+). Dev-card
  // BUYS go in trans (they spend resources, so the trade bar applies); dev-card
  // PLAYS cost nothing (the card is already held), so they use the low build
  // bar — otherwise strategic bots hoard hands full of cards they never play.
  const builds = [];
  const trans = [];
  const devPlays = [];
  for (const a of legal) {
    if (a.type === 'build') {
      let val;
      if (a.kind === 'settlement') val = settlementValue(bot, game, p, a.cell);
      else if (a.kind === 'city') val = cityValue(bot, game, p, a.cell);
      else if (a.kind === 'road') val = roadValue(bot, game, p, a.cell);
      else val = knightValue(bot, game, p);
      builds.push({ action: a, value: val });
    } else if (a.type === 'playDevCard') {
      devPlays.push({ action: a, value: devPlayValue(bot, game, p, a) });
    } else if (a.demand && a.demand.DEV) {
      trans.push({ action: a, value: devBuyValue(bot, game, p) });
    } else {
      trans.push({ action: a, value: buyValue(game, p, a.offer, a.demand) });
    }
  }
  for (const t of portTrades(bot, game, p)) trans.push(t);
  const pt = playerTrades(bot, game, p);
  if (pt.length) {
    pt.sort((a, b) => b.value - a.value);
    trans.push(pt[0]); // at most one player trade per decision
  }

  const hard = bot.level === 'hard';
  const bestBuild = pickBest(builds, hard);
  const bestTrade = pickBest(trans, hard);
  const bestDev = pickBest(devPlays, hard);
  const bOk = bestBuild && bestBuild.value >= BUILD_THRESHOLD;
  const tOk = bestTrade && bestTrade.value >= tradeThreshold(bot, game, p);
  const dOk = bestDev && bestDev.value >= BUILD_THRESHOLD;
  const finals = [];
  if (bOk) finals.push(bestBuild);
  if (tOk) finals.push(bestTrade);
  if (dOk) finals.push(bestDev);
  if (!finals.length) return { type: 'pass' };
  return capTx(bot, game, pickBest(finals, hard).action);
}

// ---- convenience: drive a whole turn ------------------------------------------
export function runBotTurn(bot, game, cap = 40) {
  let buys = 0;
  for (let i = 0; i < cap; i++) {
    if (game.state.winner) return game.state;
    let act = chooseBotAction(bot, game);
    if (act.type === 'buy' && ++buys > 3) act = { type: 'pass' }; // safety: no buy loops
    game.applyAction(act);
    if (act.type === 'pass') break; // turn ended
  }
  const s = game.state;
  if (!s.winner && s.rolled) game.applyAction({ type: 'pass' }); // safety: end the turn
  return s;
}
