// Crop of Catow — engine self-test. Node-runnable: `node web/game/engine.test.js`.
// Uses only node:assert. Exits non-zero on any failure; prints a short PASS summary.

import assert from 'node:assert';
import {
  generateBoard,
  ARCHETYPES,
  NUMBER_BAG_SPEC,
} from './maps.js';
import { Game, LOG_CAP, DEV_CARDS, DEV_COST } from './engine.js';
import { listPresets } from './mods.js';
import { newBot, choosePlacement } from './bots.js';

let passed = 0;
const names = [];
function test(name, fn) {
  fn();
  passed++;
  names.push(name);
}

const P3 = [
  { id: 'a', name: 'A', color: '#111' },
  { id: 'b', name: 'B', color: '#222' },
  { id: 'c', name: 'C', color: '#333' },
];

// A deterministic RNG that yields a 7 (3 + 4) TWICE in a row (the first roll
// of the game is re-rolled if it is a 7, so a 7-pending test needs two 7s),
// then anything. 0.4 -> die 3, 0.55 -> die 4. start() shuffles the 25-card
// dev deck first (24 RNG values), so the dice values are padded.
function rngThatRollsSeven() {
  const seq = [...Array(24).fill(0.5), 0.4, 0.55, 0.4, 0.55];
  let i = 0;
  return () => (i < seq.length ? seq[i++] : 0.1);
}

// Drive the opening placement phase to completion (or to the roads phase),
// always taking the first legal candidate in stable order.
function drivePlacement(g, untilPiece) {
  const s = g.state;
  let guard = 0;
  while (s.placement && guard++ < 100) {
    if (untilPiece === 'road' && s.placement.piece === 'road') return;
    const cur = s.players[s.turn].id;
    const act = g.legalActions(cur).filter((a) => a.ok)[0];
    if (!act) throw new Error('no legal placement for ' + cur);
    g.applyAction(act);
  }
}

// 1. Determinism: same (seed, archetype) -> identical boards.
test('determinism: same seed+archetype -> deep-equal board', () => {
  for (const arch of ARCHETYPES) {
    const a = JSON.stringify(generateBoard(1234, arch));
    const b = JSON.stringify(generateBoard(1234, arch));
    assert.strictEqual(a, b, 'board not deterministic for ' + arch);
    const board = generateBoard(1234, arch);
    assert.strictEqual(board.hexes.length, 19);
    // at least one 7 (robber start), and the robber hex is a 7
    assert.ok(board.hexes.some((h) => h.number === 7), 'no 7 on board');
    assert.strictEqual(board.hexes[board.robberHex].number, 7);
  }
  // different seeds differ
  assert.notStrictEqual(
    JSON.stringify(generateBoard(1, 'standard')),
    JSON.stringify(generateBoard(2, 'standard'))
  );
});

// 2. Archetype profiles (desert + port counts). Ports are now the universal
// 7 for every archetype (one 2:1 per resource + two generic 3:1s).
test('archetype profiles', () => {
  const std = generateBoard(7, 'standard');
  const long = generateBoard(7, 'long-coast');
  const desert = generateBoard(7, 'desert-heavy');
  const deserts = (b) => b.hexes.filter((h) => h.resource === 'DESERT').length;
  const ports = (b) => b.hexes.filter((h) => h.ports.length).length;
  assert.strictEqual(deserts(std), 1);
  assert.strictEqual(ports(std), 7, 'standard has the universal 7 ports');
  assert.strictEqual(ports(long), 7, 'long-coast has the universal 7 ports');
  assert.ok(deserts(desert) >= 2 && deserts(desert) <= 3, 'desert-heavy desert count');
  assert.strictEqual(ports(desert), 7, 'desert-heavy has the universal 7 ports');
});

// 2b. New archetypes (river, dense): valid 19-hex boards with a subset of the
// standard number distribution (each count within the bag spec, at least one
// 7 on the robber hex), valid ports, and deterministic across two runs.
test('new archetypes: river + dense are valid and deterministic', () => {
  for (const arch of ['river', 'dense']) {
    const a = JSON.stringify(generateBoard(99, arch));
    const b = JSON.stringify(generateBoard(99, arch));
    assert.strictEqual(a, b, arch + ' not deterministic on seed');
    const board = generateBoard(99, arch);
    assert.strictEqual(board.hexes.length, 19, arch + ' hex count');
    assert.ok(board.hexes.some((h) => h.number === 7), arch + ' has no 7');
    assert.strictEqual(board.hexes[board.robberHex].number, 7, arch + ' robber hex is not a 7');
    // Number distribution: a subset of the standard bag, every count within spec.
    const counts = {};
    for (const h of board.hexes) if (h.number > 0) counts[h.number] = (counts[h.number] || 0) + 1;
    for (const n of Object.keys(NUMBER_BAG_SPEC)) {
      assert.ok((counts[n] || 0) <= NUMBER_BAG_SPEC[n], arch + ' has more ' + n + 's than the bag allows');
    }
    // Ports: the universal 7 (dedicated test below) — every ported hex has
    // exactly one port entry and the ports list matches.
    const portHexes = board.hexes.filter((h) => h.ports.length);
    for (const h of portHexes) assert.strictEqual(h.ports.length, 1, arch + ' hex with >1 port');
    assert.strictEqual(board.ports.length, portHexes.length, arch + ' ports list mismatch');
    assert.strictEqual(portHexes.length, 7, arch + ' has exactly 7 ports');
  }
});

// 2c. Archetype flavors (river: one desert; dense: no desert, weighted
// 4 ore / 4 peanuts). Port counts follow the universal 7-port rule.
test('new archetype profiles (river, dense)', () => {
  const deserts = (b) => b.hexes.filter((h) => h.resource === 'DESERT').length;
  const river = generateBoard(99, 'river');
  const dense = generateBoard(99, 'dense');
  assert.strictEqual(deserts(river), 1, 'river keeps the classic single desert');
  assert.strictEqual(deserts(dense), 0, 'dense island has no desert');
  assert.strictEqual(dense.hexes.filter((h) => h.resource === 'ORE').length, 4, 'dense has the weighted 4 ore');
  assert.strictEqual(dense.hexes.filter((h) => h.resource === 'PEANUTS').length, 4, 'dense has the weighted 4 peanuts');
});

// 2d. Universal 7-port rule (every archetype, every seed): exactly 7 ports =
// one 2:1 port per resource (all five, each exactly once) + two generic 3:1s,
// all on coastal slots, deterministic per seed.
test('every board: 7 ports (five 2:1s + two 3:1s) on coastal slots', () => {
  const RES5 = ['SHEEP', 'BRICK', 'WOOD', 'PEANUTS', 'ORE'];
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, -1], [-1, 1]];
  for (const arch of ARCHETYPES) {
    for (const seed of [3, 1234]) {
      const b = generateBoard(seed, arch);
      const portHexes = b.hexes.filter((h) => h.ports.length);
      assert.strictEqual(portHexes.length, 7, arch + ': exactly 7 ports');
      assert.strictEqual(b.ports.length, 7, arch + ': ports list has 7');
      const ratio = {};
      let any = 0;
      for (const h of portHexes) {
        assert.strictEqual(h.ports.length, 1, arch + ': one port per hex');
        for (const pt of h.ports) {
          if (pt.kind === 'any') any++;
          else ratio[pt.resource] = (ratio[pt.resource] || 0) + 1;
        }
        // coastal = fewer than 6 of the 19 board cells as neighbors
        const nb = b.hexes.filter(
          (o) => o.index !== h.index && DIRS.some(([dr, dq]) => o.r + dr === h.r && o.q + dq === h.q)
        ).length;
        assert.ok(nb < 6, arch + ': a port sits on a coastal slot');
      }
      assert.strictEqual(any, 2, arch + ': two generic 3:1 ports');
      for (const r of RES5)
        assert.strictEqual(ratio[r], 1, arch + ': 2:1 port for ' + r + ' exactly once');
      assert.strictEqual(
        JSON.stringify(b),
        JSON.stringify(generateBoard(seed, arch)),
        arch + ' deterministic per seed'
      );
    }
  }
  // Different seeds scatter the ports.
  assert.notStrictEqual(
    JSON.stringify(generateBoard(3, 'random').ports),
    JSON.stringify(generateBoard(4, 'random').ports),
    'different seeds -> different port placement'
  );
});

// 2e. The `random` archetype (default): the full 19-hex multiset shuffled onto
// the 19 positions, exactly one desert on a random (seeded) spot; number
// tokens come from the same per-game random bag. Deterministic per seed.
test('random archetype: full multiset, one desert, seeded determinism', () => {
  const count = (b, res) => b.hexes.filter((h) => h.resource === res).length;
  const b = generateBoard(1234, 'random');
  assert.strictEqual(count(b, 'SHEEP'), 4, '4 pasture');
  assert.strictEqual(count(b, 'BRICK'), 3, '3 hills');
  assert.strictEqual(count(b, 'WOOD'), 4, '4 forest');
  assert.strictEqual(count(b, 'PEANUTS'), 4, '4 fields');
  assert.strictEqual(count(b, 'ORE'), 3, '3 mountains');
  assert.strictEqual(count(b, 'DESERT'), 1, 'exactly one desert');
  assert.strictEqual(JSON.stringify(b), JSON.stringify(generateBoard(1234, 'random')), 'deterministic per seed');
  assert.notStrictEqual(
    JSON.stringify(generateBoard(1234, 'random')),
    JSON.stringify(generateBoard(1235, 'random')),
    'different seeds give different layouts'
  );
  assert.strictEqual(ARCHETYPES[0], 'random', 'random is the default (first) archetype');
});

// 3. 3-player game: opening placement, then roll/build/trade deductions.
test('3-player: placement then roll/build/trade deductions', () => {
  const g = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  const s = g.state;
  // Official 7-card opening hand (2 wood, 2 brick, 2 sheep, 1 peanut), no ore.
  // Nothing is built yet — placement is still pending.
  for (const p of s.players) {
    assert.strictEqual(p.resources.SHEEP, 2);
    assert.strictEqual(p.resources.BRICK, 2);
    assert.strictEqual(p.resources.WOOD, 2);
    assert.strictEqual(p.resources.PEANUTS, 1);
    assert.ok((p.resources.ORE || 0) === 0, 'no ore in the opening hand');
    assert.strictEqual(p.settlements.length, 0, 'no buildings before placement');
    assert.strictEqual(p.roads.length, 0, 'no roads before placement');
  }
  // Finish the opening placement (2 settlements + 2 roads each, turn order).
  drivePlacement(g);
  assert.strictEqual(s.placement, null, 'placement finished');
  for (const p of s.players) {
    assert.strictEqual(p.settlements.length, 2, 'two opening settlements');
    assert.strictEqual(p.roads.length, 2, 'two opening roads');
  }
  // Roll for player a (turn 0), resolve robber if needed, then build a
  // settlement. Post-draft rule: the corner must touch one of a's roads —
  // right after the draft a's roads sit on its own two settlements, so keep
  // extending roads until a free, non-adjacent corner with a road exists.
  g.applyAction({ type: 'roll' });
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  const a = s.players[0];
  const openCorner = () =>
    s.vertices.findIndex((vt) => {
      const w = vt.id;
      const here = s.players.reduce(
        (n, q) => n + (q.settlements.includes(w) ? 1 : 0) + (q.cities.includes(w) ? 1 : 0),
        0
      );
      const near = (s.vertexAdj[w] || []).some(
        (x) => s.players.some((q) => q.settlements.includes(x) || q.cities.includes(x))
      );
      return here === 0 && !near; // corners hold one building at most
    });
  let settle = null;
  for (let i = 0; i < 24 && !settle; i++) {
    a.resources = { SHEEP: 1, ORE: 2, WOOD: 2, PEANUTS: 1 }; // covers both costs
    settle = g.legalActions('a').find((x) => x.type === 'build' && x.kind === 'settlement');
    if (settle) break;
    const ext = g.legalActions('a').find((x) => x.type === 'build' && x.kind === 'road');
    if (ext) {
      g.applyAction({ type: 'build', kind: 'road', cell: ext.cell });
      continue;
    }
    // a's road network is saturated around the clustered draft settlements:
    // attach a test-only road to a free, distant corner (the applier checks
    // the corner has an own road, not road connectivity), which opens it.
    const open = openCorner();
    assert.ok(open >= 0, 'a free, distant corner exists');
    const e0 = s.edges.findIndex(
      (ed, e) =>
        (ed.a === open || ed.b === open) && !s.players.some((q) => q.roads.includes(e))
    );
    assert.ok(e0 >= 0, 'a free edge touches the open corner');
    a.roads.push(e0);
  }
  assert.ok(settle, 'a legal settlement exists (free, distance >= 2, own road on the corner)');
  const before = Object.values(a.resources).reduce((n, v) => n + v, 0);
  g.applyAction({ type: 'build', kind: 'settlement', cell: settle.cell });
  assert.strictEqual(Object.values(a.resources).reduce((n, v) => n + v, 0), before - 4, 'settlement cost');
  assert.ok(a.settlements.includes(settle.cell), 'settlement placed');

  // Road cost = {ORE,WOOD}.
  a.resources = { ORE: 1, WOOD: 1 };
  const road = g.legalActions('a').find((x) => x.type === 'build' && x.kind === 'road');
  assert.ok(road, 'a legal road exists');
  g.applyAction({ type: 'build', kind: 'road', cell: road.cell });
  assert.strictEqual(a.resources.ORE, 0);
  assert.strictEqual(a.resources.WOOD, 0);

  // Bank trade: base rate is now 4:1 (tradeRatio default 4, no port needed).
  a.resources = { SHEEP: 4 };
  g.applyAction({ type: 'buy', offer: { SHEEP: 4 }, demand: { WOOD: 1 } });
  assert.strictEqual(a.resources.SHEEP, 0);
  assert.strictEqual(a.resources.WOOD, 1);
});

// 4. A 7-roll triggers the robber (robberPending). The first roll of the game
// is re-rolled if it is a 7, so both the roll and the re-roll must be 7.
test('7-roll triggers the robber', () => {
  const g = new Game({ players: P3, seed: 1, rng: rngThatRollsSeven() }).start();
  drivePlacement(g); // placement doesn't consume the game rng
  const roll = g.rollDice('a');
  assert.strictEqual(roll, 7, 'dice rolled 7 (re-roll also 7)');
  assert.strictEqual(g.state.robberPending, true, 'robber pending after 7');
  g.applyAction({ type: 'moveRobber', hex: 0 });
  assert.strictEqual(g.state.robberPending, false);
  assert.strictEqual(g.state.robberHex, 0);
});

// 4b. First-roll-7 re-roll: the first roll of the game re-rolls a 7; the
// re-roll decides (here it is a 2, so production, no robber).
test('first-roll-7 is re-rolled', () => {
  // 24 RNG values go to the dev-deck shuffle in start() before the dice.
  const seq = [...Array(24).fill(0.5), 0.4, 0.55, 0.1, 0.1]; // 7, then 1+1
  let i = 0;
  const rng = () => (i < seq.length ? seq[i++] : 0.1);
  const g = new Game({ players: P3, seed: 1, rng }).start();
  const roll = g.rollDice('a');
  assert.strictEqual(roll, 2, 're-roll decides (2)');
  assert.strictEqual(g.state.robberPending, false, 'no robber pending');
  assert.strictEqual(g.state.stats.rolls[2], 1, 'stats count the effective roll');
  // A later-roll 7 (turn 2 onward) takes the normal path — no re-roll.
  let j = 0;
  const seq2 = [...Array(24).fill(0.5), 0.4, 0.55, 0.1, 0.1, 0.4, 0.55]; // 7->re-roll 2, then 7
  const rng2 = () => (j < seq2.length ? seq2[j++] : 0.1);
  const g2 = new Game({ players: P3, seed: 2, rng: rng2 }).start();
  drivePlacement(g2);
  assert.strictEqual(g2.rollDice('a'), 2, 'first roll re-rolled to 2');
  g2.applyAction({ type: 'pass' });
  assert.strictEqual(g2.rollDice('b'), 7, 'later roll is a plain 7');
  assert.strictEqual(g2.state.robberPending, true, 'later 7 moves the robber');
});

// 5. Reserve cap is enforced (8 cards -> 7 after a roll).
test('reserve cap enforced', () => {
  const g = new Game({ players: P3, seed: 5, archetype: 'standard' }).start();
  drivePlacement(g);
  const a = g.state.players[0];
  a.resources = { SHEEP: 3, WOOD: 3, ORE: 2 }; // 8 cards
  g.applyAction({ type: 'roll' }); // production + cap
  if (g.state.robberPending) g.applyAction({ type: 'moveRobber', hex: g.state.robberHex });
  const total = Object.values(a.resources).reduce((n, v) => n + v, 0);
  assert.ok(total <= 7, 'capped to <= 7 (got ' + total + ')');
});

// 6. score / checkWin fires at targetScore.
test('checkWin fires at targetScore', () => {
  const g = new Game({ players: P3, seed: 9, archetype: 'standard' }).start();
  const s = g.state;
  // Put player a at exactly targetScore via cities (2 pts each, default target 10).
  const verts = s.vertices.slice(0, 5).map((v) => v.id);
  s.players[0].settlements = [];
  s.players[0].cities = verts; // 5 cities = 10 points
  const win = g.checkWin();
  assert.strictEqual(win, 'a', 'player a wins at targetScore');
  assert.strictEqual(s.winner, 'a');
});

// Anti-stall endgame: `stallTurns` consecutive turns with no build / dev-card
// progress end the game (deadlock escape for walled-in boards). The highest
// score wins; a tie keeps the game going. (mods.stallTurns: 0 = off.)
test('anti-stall endgame: N no-progress turns end the game, highest score wins', () => {
  const g = new Game({
    players: P3,
    seed: 9,
    archetype: 'standard',
    mods: { stallTurns: 3 },
  }).start();
  const s = g.state;
  drivePlacement(g);
  // 3 straight roll+pass turns with no build/dev progress.
  for (let i = 0; i < 3; i++) {
    g.applyAction({ type: 'roll' });
    g.applyAction({ type: 'pass' });
  }
  assert.strictEqual(s.stall, 3, 'stall counter tracks no-progress turns');
  assert.strictEqual(s.winner, null, 'scores tie (each player 1 settlement) -> keep playing');
  // A progress turn resets the counter (a build/devCard action sets this).
  s.turnProgress = true;
  g.applyAction({ type: 'roll' });
  g.applyAction({ type: 'pass' });
  assert.strictEqual(s.stall, 0, 'progress resets the stall counter');
  // Give a a lead, then let 3 more no-progress passes trip the limit.
  s.players[0].cities.push(s.vertices[0].id); // +2 VP -> a leads 3 vs 1
  for (let i = 0; i < 3; i++) {
    g.applyAction({ type: 'roll' });
    g.applyAction({ type: 'pass' });
  }
  assert.strictEqual(s.winner, 'a', 'highest score wins the stalled game');
  assert.strictEqual(s.stats.standings[0].id, 'a', 'standings still recorded');
});

// 7. Full bot-vs-bot game terminates with a winner. (Stage 2 replaces this
// driver with the real bot personalities; here we just need to prove the
// engine loop + checkWin finish a real game. The seed is fixed so the result
// is deterministic.)
test('bot-vs-bot game terminates with a winner', () => {
  const players = P3.concat([{ id: 'd', name: 'D', color: '#444' }]);
  const g = new Game({
    players,
    seed: 5,
    archetype: 'standard',
    mods: { targetScore: 6 }, // quick game so it finishes fast
  }).start();
  const s = g.state;
  // Opening placement: the bot heuristic (it favors income-rich corners, so
  // someone ends up on ore — a flat first-legal placement can dead-end the
  // game on the settlement/city costs).
  const place = (la) => {
    const cur = s.players[s.turn];
    const act = choosePlacement(newBot(cur.name, 'balanced', 'medium'), g);
    return act.type !== 'pass' ? act : la.filter((x) => x.ok)[0];
  };
  // Competent driver: expand (up to 4 settlements so each player diversifies
  // resource income), then convert to cities/knights, trade to fill gaps.
  const pick = (la) =>
    la.find((x) => x.type === 'roll') ||
    la.find((x) => x.type === 'moveRobber') ||
    la.find((x) => x.type === 'build' && x.kind === 'settlement' && s.players[s.turn].settlements.length < 4) ||
    la.find((x) => x.type === 'build' && x.kind === 'city') ||
    la.find((x) => x.type === 'build' && x.kind === 'knight') ||
    la.find((x) => x.type === 'build' && x.kind === 'settlement') ||
    la.find((x) => x.type === 'build' && x.kind === 'road') ||
    la.find((x) => x.type === 'playDevCard' && x.card === 'vp') ||
    la.find((x) => x.type === 'playDevCard' && x.card === 'knight' && x.hex == null) ||
    la.find((x) => x.type === 'playDevCard' && x.card === 'roadBuilder') ||
    la.find((x) => x.type === 'playDevCard' && x.card === 'yearOfPlenty' && x.resource === 'ORE') ||
    la.find((x) => x.type === 'buy') ||
    { type: 'pass' };
  let actions = 0;
  const MAX = 5000;
  while (!s.winner && actions < MAX) {
    const la = g.legalActions(s.players[s.turn].id);
    g.applyAction(s.placement ? place(la) : pick(la));
    actions++;
  }
  assert.ok(s.winner, 'game produced a winner (after ' + actions + ' actions)');
  assert.ok(actions < MAX, 'terminated within the action cap');
});

// 8. Presets are listed and apply.
test('presets', () => {
  assert.ok(listPresets().includes('peanutBoom'));
  assert.ok(listPresets().includes('hardMode'));
  assert.ok(listPresets().includes('quickGame'));
});

// 9. Opening placement: settlement legality rules.
test('opening placement: settlement rules', () => {
  const g = new Game({ players: P3, seed: 42 }).start();
  const s = g.state;
  // Out-of-range corners are illegal. Interior (3-hex) corners are legal
  // opening spots (per the distance rule — they just need all edge-adjacent
  // corners empty), matching the post-draft build rule.
  assert.throws(() => g.placeSettlement('a', 9999), /illegal settlement spot/);
  const interior = s.vertices.findIndex((v) => v.hexes.length > 2);
  assert.ok(interior >= 0, 'the standard board has interior corners');
  assert.strictEqual(g._placementSettlementLegal(interior), true, 'interior (3-hex) corners are legal opening spots');
  // A legal corner: a places their first settlement.
  const v = g.legalActions('a').filter((x) => x.type === 'placeSettlement' && x.ok)[0].cell;
  g.applyAction({ type: 'placeSettlement', cell: v });
  assert.deepStrictEqual(s.players[0].settlements, [v], 'a placed their settlement');
  // Corners adjacent (via an edge) to an occupied one are closed to everyone.
  const near = (s.vertexAdj[v] || []).filter((u) => g._placementSettlementLegal(u));
  assert.strictEqual(near.length, 0, 'all corners adjacent to v are closed');
  const b = s.players[1].id;
  const c = s.players[2].id;
  // A corner holds at most ONE building: b (next in turn order) may NOT
  // share v (with the road rule a shared corner would be road-dead).
  assert.strictEqual(g._placementSettlementLegal(v), false, 'a corner takes no second building');
  assert.throws(() => g.placeSettlement('b', v), /illegal settlement spot/);
  g.applyAction({ type: 'placeSettlement', cell: g.legalActions(b).filter((x) => x.type === 'placeSettlement' && x.ok)[0].cell });
  // c places somewhere else; the draft order is settle -> road, so next up
  // is the round-1 road round; only THEN comes a's SECOND settlement turn,
  // where a's own corner is still closed to a.
  g.applyAction({ type: 'placeSettlement', cell: g.legalActions(c).filter((x) => x.ok)[0].cell });
  for (const pid of ['a', b, c]) {
    g.applyAction(g.legalActions(pid).filter((x) => x.type === 'placeRoad' && x.ok)[0]);
  }
  assert.strictEqual(s.turn, 0, 'a\'s second settlement placement');
  assert.strictEqual(s.placement.piece, 'settlement');
  assert.throws(() => g.placeSettlement('a', v), /your building/);
});

// 10. Opening placement: the draft road rule — each road is placed
// IMMEDIATELY after the settlement it goes on (settle, road, settle, road),
// so a round-r road must touch the settlement placed in round r (the most
// recent one); a player can never put both roads on the same settlement.
test('opening placement: draft road rules (each road follows its settlement)', () => {
  const g = new Game({ players: P3, seed: 42 }).start();
  const s = g.state;
  drivePlacement(g, 'road'); // round-1 settlements placed; roads begin with a
  assert.strictEqual(s.placement.piece, 'road');
  assert.strictEqual(s.placement.round, 1);
  assert.strictEqual(s.turn, 0);
  const a = s.players[0];
  assert.strictEqual(a.settlements.length, 1, 'road round 1 follows settlement round 1');
  const first = a.settlements[0];
  // Round 1: every legal candidate touches a's settlement (the one just placed).
  const mine = g.legalActions('a').filter((x) => x.type === 'placeRoad');
  assert.ok(mine.length, 'a has legal opening roads');
  for (const x of mine) {
    const ed = s.edges[x.cell];
    assert.ok(ed.a === first || ed.b === first, 'road #1 touches the settlement just placed');
  }
  // An edge on ANOTHER player's settlement is NOT a candidate.
  const b = s.players[1].id;
  const bSettle = s.players[1].settlements[0];
  let eOnOther = null;
  for (let e = 0; e < s.edges.length; e++) {
    const ed = s.edges[e];
    if (
      (ed.a === bSettle || ed.b === bSettle) &&
      !s.players.some((q) => q.roads.includes(e)) &&
      !a.settlements.includes(ed.a) && !a.settlements.includes(ed.b)
    ) {
      eOnOther = e;
      break;
    }
  }
  if (eOnOther != null)
    assert.ok(
      !mine.some((x) => x.cell === eOnOther),
      'an edge on another player\'s settlement is not a candidate'
    );
  // Place road #1: the edge is now occupied — no other player may take it.
  const e = mine[0].cell;
  g.applyAction({ type: 'placeRoad', cell: e });
  assert.deepStrictEqual(a.roads, [e], 'a placed road #1');
  assert.ok(
    !g.legalActions(b).some((x) => x.type === 'placeRoad' && x.cell === e),
    'b cannot take an occupied edge (it is not a candidate)'
  );
  // b and c finish road round 1, then everyone places their SECOND
  // settlement; back to a for road round 2: candidates touch a's SECOND
  // (just placed) settlement only — never the first.
  for (const pid of [b, s.players[2].id]) {
    const act = g.legalActions(pid).filter((x) => x.type === 'placeRoad')[0];
    assert.ok(act, pid + ' has a legal opening road');
    g.applyAction(act);
  }
  for (const pid of ['a', b, s.players[2].id]) {
    const act = g.legalActions(pid).filter((x) => x.type === 'placeSettlement')[0];
    assert.ok(act, pid + ' has a legal second settlement');
    g.applyAction(act);
  }
  assert.strictEqual(s.turn, 0, 'back to a (road round 2)');
  assert.strictEqual(s.placement.piece, 'road');
  assert.strictEqual(s.placement.round, 2);
  const second = a.settlements[1];
  const mine2 = g.legalActions('a').filter((x) => x.type === 'placeRoad');
  assert.ok(mine2.length, 'a has legal round-2 roads');
  for (const x of mine2) {
    const ed = s.edges[x.cell];
    assert.ok(ed.a === second || ed.b === second, 'road #2 touches the second settlement only');
  }
  // A round-2 road on the FIRST settlement is rejected by the draft rule.
  let eOnFirst = null;
  for (let ee = 0; ee < s.edges.length; ee++) {
    const ed = s.edges[ee];
    if (
      (ed.a === first || ed.b === first) &&
      !s.players.some((q) => q.roads.includes(ee)) &&
      !a.settlements.includes(ed.a) && !a.settlements.includes(ed.b)
    ) {
      eOnFirst = ee;
      break;
    }
  }
  if (eOnFirst != null)
    assert.throws(() => g.placeRoad('a', eOnFirst), /draft rule/);
  assert.throws(() => g.placeRoad('a', e), /already own that edge/);
});

// Roads can never sit on another player's building (the bug where bots left
// roads ending on an opponent's settlement). A real game can't reach that
// state — corners hold one building at most and settlements sit two roads
// apart — so the test manufactures it by pushing an opponent's settlement
// next to the edge, then checks the engine's hard invariant holds in every
// phase.
test('roads can never sit on another player\'s settlement/city', () => {
  // Post-draft: build + roadBuilder + legalActions all reject it.
  const g = new Game({ players: P3, seed: 42 }).start();
  const s = g.state;
  drivePlacement(g);
  g.applyAction({ type: 'roll' });
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  const a = s.players[0], b = s.players[1];
  let e = -1, X = -1;
  for (let i = 0; i < s.edges.length; i++) {
    const ed = s.edges[i];
    if (s.players.some((q) => q.roads.includes(i))) continue;
    const own = a.settlements.includes(ed.a) ? ed.a : a.settlements.includes(ed.b) ? ed.b : null;
    if (own == null) continue;
    const other = own === ed.a ? ed.b : ed.a;
    if (s.players.some((q) => q.settlements.includes(other) || q.cities.includes(other)))
      continue;
    e = i; X = other;
    break;
  }
  assert.ok(e >= 0, 'a free edge touches a\'s settlement and a free corner');
  b.settlements.push(X); // the buggy state: an opponent's building on the corner
  a.resources = { ORE: 1, WOOD: 1 };
  assert.ok(
    !g.legalActions('a').some((x) => x.type === 'build' && x.kind === 'road' && x.cell === e),
    'legalActions omits the blocked edge'
  );
  assert.throws(
    () => g.applyAction({ type: 'build', kind: 'road', cell: e }),
    /cannot sit on another player/,
    'post-draft road build is rejected'
  );
  a.devCards = ['roadBuilder'];
  assert.throws(
    () => g.playDevCard('a', 'roadBuilder', { cell: e }),
    /illegal edge/,
    'the road-builder card is rejected on the blocked edge'
  );
  // ...and a settlement cannot take the corner either (one building per corner).
  a.resources = { SHEEP: 1, ORE: 1, WOOD: 1, PEANUTS: 1 }; // full settlement cost
  assert.throws(
    () => g.applyAction({ type: 'build', kind: 'settlement', cell: X }),
    /already has a building/,
    'a corner with an existing building takes no more'
  );

  // Draft: placeRoad + legalActions reject it; a second building on an
  // occupied corner is rejected by settlement placement (a shared corner
  // would be road-dead under the road rule and could deadlock a draft road).
  const g2 = new Game({ players: P3, seed: 42 }).start();
  const s2 = g2.state;
  const aSettle = a2settle(g2); // a placed; now b's turn
  assert.throws(
    () => g2.placeSettlement('b', aSettle),
    /illegal settlement spot/,
    'no second building on an occupied corner'
  );
  drivePlacement(g2, 'road'); // road round 1 begins with a
  const a2 = s2.players[0], b2 = s2.players[1];
  const V = a2.settlements[0];
  let e2 = -1, X2 = -1;
  for (let i = 0; i < s2.edges.length; i++) {
    const ed = s2.edges[i];
    if (ed.a !== V && ed.b !== V) continue;
    if (s2.players.some((q) => q.roads.includes(i))) continue;
    const other = ed.a === V ? ed.b : ed.a;
    if (s2.players.some((q) => q.settlements.includes(other) || q.cities.includes(other)))
      continue;
    e2 = i; X2 = other;
    break;
  }
  assert.ok(e2 >= 0, 'a free draft edge touches a\'s settlement and a free corner');
  b2.settlements.push(X2);
  assert.ok(
    !g2.legalActions('a').some((x) => x.type === 'placeRoad' && x.cell === e2),
    'draft legalActions omits the blocked edge'
  );
  assert.throws(
    () => g2.placeRoad('a', e2),
    /draft rule/,
    'the draft applier rejects the blocked edge'
  );
});

// Mirror of the 12-03 road rule: a settlement/city cannot be built on a corner
// that already holds an OPPONENT'S road. Without this, a road placed on an
// empty corner could later be "orphaned" onto a foreign building when someone
// builds there — the road-ownership fix closed that one direction only (road on
// settlement), leaving the reverse (settlement on opponent's road) to produce
// the same "a road stuck to someone else's building" visual.
test('a settlement cannot be built on another player\'s road corner', () => {
  const g = new Game({ players: P3, seed: 42 }).start();
  const s = g.state;
  drivePlacement(g);
  g.applyAction({ type: 'roll' });
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  const a = s.players[0], b = s.players[1];
  // Get a legal settlement corner for a (extend a road if none exists yet).
  const settleCand = () => g.legalActions('a').filter((x) => x.type === 'build' && x.kind === 'settlement');
  a.resources = { SHEEP: 1, ORE: 2, WOOD: 2, PEANUTS: 1 };
  let v = -1;
  for (let i = 0; i < 30 && v < 0; i++) {
    const c = settleCand();
    if (c.length) { v = c[0].cell; break; }
    const ext = g.legalActions('a').find((x) => x.type === 'build' && x.kind === 'road');
    if (ext) { g.applyAction({ type: 'build', kind: 'road', cell: ext.cell }); continue; }
    // road network saturated: attach a test-only road to a free, distant port corner.
    const open = s.vertices.findIndex((wt) => {
      const w = wt.id;
      const here = s.players.reduce((n, q) => n + (q.settlements.includes(w) ? 1 : 0) + (q.cities.includes(w) ? 1 : 0), 0);
      const near = (s.vertexAdj[w] || []).some((u) => s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u)));
      return here === 0 && !near && s.vertices[w].hexes.some((hi) => s.hexes[hi].ports.length);
    });
    assert.ok(open >= 0, 'a free, distant corner exists');
    const e0 = s.edges.findIndex((ed, e) => (ed.a === open || ed.b === open) && !s.players.some((q) => q.roads.includes(e)));
    a.roads.push(e0);
    v = open;
    break;
  }
  assert.ok(v >= 0, 'a legal settlement corner was found');
  // Manufacture the buggy state: an opponent (b) road now sits on that corner.
  let eOpp = -1;
  for (let i = 0; i < s.edges.length; i++) {
    const ed = s.edges[i];
    if ((ed.a === v || ed.b === v) && !s.players.some((q) => q.roads.includes(i))) { eOpp = i; break; }
  }
  assert.ok(eOpp >= 0, 'a free edge touches the corner');
  b.roads.push(eOpp);
  assert.ok(
    !g.legalActions('a').some((x) => x.type === 'build' && x.kind === 'settlement' && x.cell === v),
    'legalActions omits the corner once an opponent road sits on it'
  );
  a.resources = { SHEEP: 1, ORE: 1, WOOD: 1, PEANUTS: 1 }; // full settlement cost
  assert.throws(
    () => g.applyAction({ type: 'build', kind: 'settlement', cell: v }),
    /cannot sit on another player/,
    'post-draft settlement build on an opponent\'s road is rejected'
  );
});

function a2settle(g) {
  // a places its first settlement (turn 0 of the fresh game) and returns the
  // corner — captured before the draft drive so the "occupied corner" check
  // below has a target.
  const act = g.legalActions('a').filter((x) => x.type === 'placeSettlement')[0];
  g.applyAction(act);
  return g.state.players[0].settlements[0];
}

// 11. Opening placement: turn-order sequencing and phase end.
test('opening placement: turn order + phase end', () => {
  const g = new Game({ players: P3, seed: 42 }).start();
  const s = g.state;
  assert.deepStrictEqual(s.placement, { piece: 'settlement', round: 1, step: 0 });
  const seen = [];
  while (s.placement) {
    const pl = s.placement;
    seen.push(s.players[s.turn].id + ':' + pl.piece + pl.round);
    g.applyAction(g.legalActions(s.players[s.turn].id).filter((a) => a.ok)[0]);
  }
  assert.deepStrictEqual(
    seen,
    [
      'a:settlement1', 'b:settlement1', 'c:settlement1',
      'a:road1', 'b:road1', 'c:road1',
      'a:settlement2', 'b:settlement2', 'c:settlement2',
      'a:road2', 'b:road2', 'c:road2',
    ],
    'settle, road, settle, road — same turn order every round'
  );
  assert.strictEqual(s.turn, 0, 'normal turns begin with the first player');
  for (const p of s.players) {
    assert.strictEqual(p.settlements.length, 2);
    assert.strictEqual(p.roads.length, 2);
  }
  // Non-placement actions were rejected all the way through: now they're fine,
  // and placement actions are rejected.
  assert.ok(g.legalActions('a').some((x) => x.type === 'roll'));
  assert.throws(() => g.applyAction({ type: 'placeSettlement', cell: 0 }), /already over/);
  assert.throws(() => g.applyAction({ type: 'placeRoad', cell: 0 }), /already over/);
});

// 12. Stats: roll counts, per-player resources received, final standings.
test('stats: rolls, resReceived, standings', () => {
  const g = new Game({ players: P3, seed: 42 }).start();
  const s = g.state;
  // The opening hand is tracked as "received".
  assert.strictEqual(s.stats.resReceived.a.WOOD, 2);
  assert.strictEqual(s.stats.resReceived.a.SHEEP, 2);
  assert.strictEqual(s.stats.resReceived.a.PEANUTS, 1);
  drivePlacement(g);
  g.applyAction({ type: 'roll' });
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  const eff = s.lastRoll[0] + s.lastRoll[1];
  assert.strictEqual(s.stats.rolls[eff], 1, 'roll counted');
  assert.strictEqual(s.stats.rollHistory[0], eff, 'roll history records it');
  // Production + trade gains are tracked too.
  const woodBefore = s.stats.resReceived.a.WOOD;
  s.players[0].resources = { SHEEP: 4 };
  g.applyAction({ type: 'buy', offer: { SHEEP: 4 }, demand: { WOOD: 1 } });
  assert.strictEqual(s.stats.resReceived.a.WOOD, woodBefore + 1, 'trade gain tracked');
  // A winner sets final standings (all players, sorted by score desc).
  s.players[0].settlements = [];
  s.players[0].cities = s.vertices.slice(0, 5).map((v) => v.id); // 10 pts
  assert.strictEqual(g.checkWin(), 'a', 'a wins');
  const st = s.stats.standings;
  assert.ok(Array.isArray(st) && st.length === 3, 'standings cover everyone');
  assert.strictEqual(st[0].id, 'a', 'winner ranked first');
  for (let i = 1; i < st.length; i++)
    assert.ok(st[i - 1].score >= st[i].score, 'standings sorted by score desc');
  for (const row of st)
    assert.ok(row.rank && row.id && row.name != null && row.score != null, 'standings row shape');
});

// 13. Timers: the state carries the (clamped) timer config for re-joiners.
test('timers: state carries clamped timer config', () => {
  const g = new Game({
    players: P3,
    seed: 42,
    timers: { turn: 9999, placement: -5 }, // out of range -> clamped
  }).start();
  assert.strictEqual(g.state.timers.turn, 600, 'turn limit clamped to the max');
  assert.strictEqual(g.state.timers.placement, 0, 'negative placement limit clamped to 0');
  const def = new Game({ players: P3, seed: 42 }).start();
  assert.deepStrictEqual(def.state.timers, { turn: 0, placement: 120 }, 'default timers');
});

// 14. Post-draft settlement rules: a corner needs (1) room, (2) at least one
// of the placer's OWN roads on it, (3) no settlement/city on an edge-adjacent
// corner; and a corner ON a port hex is a perfectly legal spot.
test('post-draft settlement: own-road + distance rules, port corners buildable', () => {
  const g = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  const s = g.state;
  drivePlacement(g);
  g.applyAction({ type: 'roll' });
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  const a = s.players[0];
  const onPort = (v) => s.vertices[v].hexes.some((hi) => s.hexes[hi].ports.length);
  const settleCandidates = () =>
    g.legalActions('a').filter((x) => x.type === 'build' && x.kind === 'settlement');
  // Right after the draft a's roads touch its own settlements, so every
  // corner next to them is blocked by the distance rule — extend roads until
  // a legal corner exists, preferring one on a port hex.
  const openOnPort = () =>
    s.vertices.findIndex((vt) => {
      const w = vt.id;
      if (!onPort(w)) return false;
      const here = s.players.reduce(
        (n, q) => n + (q.settlements.includes(w) ? 1 : 0) + (q.cities.includes(w) ? 1 : 0),
        0
      );
      const near = (s.vertexAdj[w] || []).some(
        (x) => s.players.some((q) => q.settlements.includes(x) || q.cities.includes(x))
      );
      return here === 0 && !near; // corners hold one building at most
    });
  let target = null;
  let builtOnPort = false;
  for (let i = 0; i < 30; i++) {
    a.resources = { SHEEP: 1, ORE: 2, WOOD: 2, PEANUTS: 1 }; // covers both costs
    const cands = settleCandidates();
    const portCand = cands.find((x) => onPort(x.cell));
    if (portCand) {
      target = portCand.cell;
      builtOnPort = true;
      break;
    }
    const ext = g.legalActions('a').find((x) => x.type === 'build' && x.kind === 'road');
    if (ext) {
      g.applyAction({ type: 'build', kind: 'road', cell: ext.cell });
      continue;
    }
    if (i === 29) {
      target = cands[0] && cands[0].cell;
      break;
    }
    // a's road network is saturated around the clustered draft settlements:
    // attach a test-only road to a free, distant corner ON A PORT HEX (the
    // applier checks the corner has an own road, not road connectivity).
    const open = openOnPort();
    assert.ok(open >= 0, 'a free, distant corner on a port hex exists');
    const e0 = s.edges.findIndex(
      (ed, e) =>
        (ed.a === open || ed.b === open) && !s.players.some((q) => q.roads.includes(e))
    );
    assert.ok(e0 >= 0, 'a free edge touches the port corner');
    a.roads.push(e0);
    target = open;
    builtOnPort = true;
    break;
  }
  assert.ok(target != null, 'a legal post-draft settlement corner exists');
  assert.ok(builtOnPort, 'a legal settlement corner on a port hex is reachable');
  const v = target;
  assert.ok(g._vertexHasRoad(a, v), 'the corner touches one of a\'s roads');
  const before = Object.values(a.resources).reduce((n, x) => n + x, 0);
  g.applyAction({ type: 'build', kind: 'settlement', cell: v });
  assert.ok(a.settlements.includes(v), 'settlement built on the port corner');
  assert.strictEqual(Object.values(a.resources).reduce((n, x) => n + x, 0), before - 4, 'settlement cost');
  assert.ok(
    s.log[s.log.length - 1].events.some((ev) => ev.startsWith('A built a settlement')),
    'the build is in the log events'
  );
  // Distance rule: an adjacent (with room) corner is now too close.
  a.resources = { SHEEP: 1, ORE: 1, WOOD: 1, PEANUTS: 1 };
  const u = (s.vertexAdj[v] || []).find(
    (x) =>
      s.players.reduce(
        (n, q) => n + (q.settlements.includes(x) ? 1 : 0) + (q.cities.includes(x) ? 1 : 0),
        0
      ) === 0
  );
  assert.ok(u != null, 'v has an adjacent corner with room');
  assert.throws(
    () => g.applyAction({ type: 'build', kind: 'settlement', cell: u }),
    /too close/,
    'a corner edge-adjacent to the new settlement is blocked'
  );
  // Own-road rule: a free, distant corner with NO a road is not a candidate
  // and is rejected by the applier.
  const noRoad = s.vertices
    .filter((vt) => {
      const w = vt.id;
      const here = s.players.reduce(
        (n, q) => n + (q.settlements.includes(w) ? 1 : 0) + (q.cities.includes(w) ? 1 : 0),
        0
      );
      const near = (s.vertexAdj[w] || []).some(
        (x) => s.players.some((q) => q.settlements.includes(x) || q.cities.includes(x))
      );
      return here === 0 && !near && !g._vertexHasRoad(a, w);
    })
    .map((vt) => vt.id)[0];
  assert.ok(noRoad != null, 'a free, distant corner without an a road exists');
  assert.ok(!settleCandidates().some((x) => x.cell === noRoad), 'not a settlement candidate');
  assert.throws(
    () => g.applyAction({ type: 'build', kind: 'settlement', cell: noRoad }),
    /roads on that corner/,
    'building without an own road on the corner is rejected'
  );
});

// 15. Dev cards: the seeded 25-card deck, the bank buy, and every play type.
test('dev cards: seeded deck, buy, knight, road builder, year of plenty, VP', () => {
  const g = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  const s = g.state;
  // Deck: 10 knights + 5 of each of the other three, shuffled per game seed.
  assert.strictEqual(s.devDeck.length, 25, '25-card dev deck');
  const tally = {};
  for (const c of s.devDeck) tally[c] = (tally[c] || 0) + 1;
  assert.deepStrictEqual(tally, { knight: 10, roadBuilder: 5, yearOfPlenty: 5, vp: 5 });
  for (const c of DEV_CARDS) assert.ok(tally[c], 'deck holds every dev card type');
  assert.deepStrictEqual(
    new Game({ players: P3, seed: 42, archetype: 'standard' }).start().state.devDeck,
    s.devDeck,
    'deck order is deterministic per seed'
  );
  assert.notDeepStrictEqual(
    new Game({ players: P3, seed: 43, archetype: 'standard' }).start().state.devDeck,
    s.devDeck,
    'a different seed gives a different order'
  );
  drivePlacement(g);
  const a = s.players[0];
  // No buying before the roll.
  assert.throws(() => g.buyDevCard('a'), /must roll before trading/);
  g.applyAction({ type: 'roll' });
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  // Buy: 1 sheep + 1 ore + 1 peanut -> the top of the deck into the hidden hand.
  a.resources = { SHEEP: 1, ORE: 1, PEANUTS: 1 };
  const top = s.devDeck[0];
  g.applyAction({ type: 'buy', offer: { ...DEV_COST }, demand: { DEV: 1 } });
  assert.deepStrictEqual(a.devCards, [top], 'the drawn card enters the hidden hand');
  assert.strictEqual(s.devDeck.length, 24, 'the deck shrank by one');
  // Knight: army +1, the optional robber move (+ steal) is logged, no discard.
  a.devCards = ['knight'];
  const hex = (s.robberHex + 1) % s.hexes.length;
  g.applyAction({ type: 'playDevCard', card: 'knight', hex });
  assert.strictEqual(a.army, 1, 'the knight was built into the army');
  assert.deepStrictEqual(a.devCards, [], 'the card left the hand');
  assert.strictEqual(s.robberHex, hex, 'the robber moved with the knight');
  assert.deepStrictEqual(
    s.log[s.log.length - 1].robber,
    { hex, movedBy: 'a' },
    'the knight robber move is in the log'
  );
  assert.throws(
    () => g.applyAction({ type: 'playDevCard', card: 'knight' }),
    /one dev card per turn/,
    'a second dev play on the same turn is rejected'
  );
  // roadBuilder: a free road on an unowned edge free-touching an own building.
  const g3 = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  drivePlacement(g3);
  g3.applyAction({ type: 'roll' });
  if (g3.state.robberPending) g3.applyAction({ type: 'moveRobber', hex: g3.state.robberHex });
  const a3 = g3.state.players[0];
  a3.devCards = ['roadBuilder'];
  const rb = g3.legalActions('a').find((x) => x.type === 'playDevCard' && x.card === 'roadBuilder');
  assert.ok(rb, 'a road-builder candidate exists (an edge on an own settlement)');
  g3.applyAction({ type: 'playDevCard', card: 'roadBuilder', cell: rb.cell });
  assert.ok(a3.roads.includes(rb.cell), 'the free road was built');
  // yearOfPlenty: +2 of the named resource.
  const g4 = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  drivePlacement(g4);
  g4.applyAction({ type: 'roll' });
  if (g4.state.robberPending) g4.applyAction({ type: 'moveRobber', hex: g4.state.robberHex });
  const a4 = g4.state.players[0];
  a4.resources = { WOOD: 1 };
  a4.devCards = ['yearOfPlenty'];
  const yop = g4.legalActions('a').find(
    (x) => x.type === 'playDevCard' && x.card === 'yearOfPlenty' && x.resource === 'WOOD'
  );
  assert.ok(yop, 'a year-of-plenty candidate exists per resource');
  g4.applyAction({ type: 'playDevCard', card: 'yearOfPlenty', resource: 'WOOD' });
  assert.strictEqual(a4.resources.WOOD, 3, '+2 of the named resource');
  // vp: +1 hidden VP in the score; knights still HELD count for largest army.
  const g5 = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  drivePlacement(g5);
  g5.applyAction({ type: 'roll' });
  if (g5.state.robberPending) g5.applyAction({ type: 'moveRobber', hex: g5.state.robberHex });
  const a5 = g5.state.players[0];
  a5.devCards = ['knight', 'knight', 'knight', 'vp']; // 3 held + 0 built
  g5._recomputeBonuses(); // the direct state edit above skipped the recalc
  const vpScoreBase = g5.score('a');
  g5.applyAction({ type: 'playDevCard', card: 'vp' });
  assert.strictEqual(a5.vpCards, 1, 'the VP card adds a hidden VP');
  assert.strictEqual(g5.score('a'), vpScoreBase + 1, 'the VP card is in the score');
  assert.deepStrictEqual(
    g5.state.largestArmy,
    { player: 'a', size: 3 },
    'the 3 held knights count toward the largest army'
  );
});

// 16. Per-roll game log: entry shape, gains, robber, events, and the 100 cap.
test('game log: per-roll entries, capped at LOG_CAP', () => {
  const g = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  const s = g.state;
  drivePlacement(g);
  assert.deepStrictEqual(s.log, [], 'no log entries before the first roll');
  g.applyAction({ type: 'roll' });
  const isSeven = s.lastRoll[0] + s.lastRoll[1] === 7;
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  const e0 = s.log[0];
  assert.strictEqual(e0.n, 1, 'first entry is roll #1');
  assert.deepStrictEqual(e0.roll, s.lastRoll, 'the entry keeps the effective dice');
  if (isSeven) assert.deepStrictEqual(e0.robber, { hex: s.robberHex, movedBy: 'a' }, 'the robber move is logged');
  else assert.strictEqual(e0.robber, null, 'no robber move on a non-7 roll');
  assert.ok('gain' in e0 && typeof e0.gain === 'object', 'entry.gain is a plain object');
  // A build on this turn lands in entry.events.
  const a = s.players[0];
  a.resources = { ORE: 1, WOOD: 1 };
  const road = g.legalActions('a').find((x) => x.type === 'build' && x.kind === 'road');
  g.applyAction({ type: 'build', kind: 'road', cell: road.cell });
  assert.ok(
    e0.events.some((ev) => ev.startsWith('A built a road')),
    'the build is in the log events'
  );
  // Cap: roll+pass LOG_CAP+10 turns -> the log holds only the last LOG_CAP.
  for (let i = 0; i < LOG_CAP + 10; i++) {
    if (!s.rolled) {
      g.applyAction({ type: 'roll' });
      if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
    }
    g.applyAction({ type: 'pass' });
  }
  assert.strictEqual(s.log.length, LOG_CAP, 'the log is capped at LOG_CAP');
  for (const e of s.log) {
    assert.strictEqual(typeof e.n, 'number', 'entry.n');
    assert.strictEqual(e.roll.length, 2, 'entry.roll');
    assert.ok('gain' in e && 'robber' in e, 'entry.gain / entry.robber');
    assert.ok(Array.isArray(e.events), 'entry.events');
  }
  assert.ok(
    s.log.some((e) =>
      Object.values(e.gain).some((byRes) => Object.values(byRes).some((v) => v > 0))
    ),
    'some logged roll produced resources into entry.gain'
  );
  const seven = s.log.find((e) => e.roll[0] + e.roll[1] === 7);
  assert.ok(seven, 'a 7 appears in 110 logged rolls');
  assert.ok(seven.robber && seven.robber.movedBy, 'a 7-roll entry records the robber move');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.log)), s.log, 'the log is plain JSON');
});

// 17. Trading rule: the base bank trade is 4:1 (no port needed); 3:1 needs a
// settlement/city ON a generic 3:1 port; 2:1 needs one on the 2:1 port of
// the OFFERED resource.
test('bank trades: base 4:1, port-gated 3:1 and 2:1', () => {
  const g = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  const s = g.state;
  drivePlacement(g);
  g.applyAction({ type: 'roll' });
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  const a = s.players[0];
  // Base: 4:1 works with no ports controlled at all.
  a.resources = { SHEEP: 4 };
  g.applyAction({ type: 'buy', offer: { SHEEP: 4 }, demand: { WOOD: 1 } });
  assert.strictEqual(a.resources.WOOD, 1, '4:1 is the base rate');
  // Without a controlled port, 3:1 and 2:1 are rejected. (Strip a's
  // buildings so it definitely controls no port, then restore them.)
  const savedSettle = a.settlements.slice();
  const savedCities = a.cities.slice();
  a.settlements = [];
  a.cities = [];
  a.resources = { SHEEP: 3 };
  assert.throws(
    () => g.applyAction({ type: 'buy', offer: { SHEEP: 3 }, demand: { WOOD: 1 } }),
    /invalid bank trade ratio/,
    '3:1 needs a controlled generic port'
  );
  a.resources = { SHEEP: 2 };
  assert.throws(
    () => g.applyAction({ type: 'buy', offer: { SHEEP: 2 }, demand: { WOOD: 1 } }),
    /invalid bank trade ratio/,
    '2:1 needs a controlled 2:1 port'
  );
  // A settlement ON a generic 3:1 port opens 3:1 (any resource).
  const anyHex = s.hexes.find((h) => h.ports.some((pt) => pt.kind === 'any')).index;
  const vAny = s.hexVertices[anyHex][0];
  a.settlements = [vAny];
  a.cities = [];
  a.resources = { BRICK: 3 };
  g.applyAction({ type: 'buy', offer: { BRICK: 3 }, demand: { ORE: 1 } });
  assert.strictEqual(a.resources.ORE, 1, '3:1 via a controlled generic port');
  // A settlement ON the SHEEP 2:1 port opens 2:1 for SHEEP only.
  const sheepHex = s.hexes.find(
    (h) => h.ports.some((pt) => pt.kind === 'ratio' && pt.resource === 'SHEEP')
  ).index;
  const oreHex = s.hexes.find(
    (h) => h.ports.some((pt) => pt.kind === 'ratio' && pt.resource === 'ORE')
  ).index;
  const vSheep = s.hexVertices[sheepHex].find((v) => !s.hexVertices[oreHex].includes(v));
  assert.ok(vSheep != null, 'a corner on the SHEEP port hex clear of the ORE port hex');
  a.settlements = [vSheep];
  a.resources = { SHEEP: 2 };
  g.applyAction({ type: 'buy', offer: { SHEEP: 2 }, demand: { WOOD: 1 } });
  assert.strictEqual(a.resources.WOOD, 1, '2:1 via a controlled 2:1 port of the offered resource');
  a.resources = { ORE: 2 };
  assert.throws(
    () => g.applyAction({ type: 'buy', offer: { ORE: 2 }, demand: { WOOD: 1 } }),
    /invalid bank trade ratio/,
    '2:1 does not apply to a resource with no controlled 2:1 port'
  );
  // legalActions exposes the available rates as separate candidates.
  a.resources = { SHEEP: 4 };
  const rates = [
    ...new Set(
      g
        .legalActions('a')
        .filter((x) => x.type === 'buy' && x.offer && x.offer.SHEEP && (!x.demand || !x.demand.DEV))
        .map((x) => x.offer.SHEEP)
    ),
  ];
  assert.ok(rates.includes(2) && rates.includes(4), '2:1 and 4:1 SHEEP offers are candidates');
  a.settlements = savedSettle;
  a.cities = savedCities;
});

// ---- summary ----------------------------------------------------------------
console.log('PASS — ' + passed + ' tests:');
for (const n of names) console.log('  ✓ ' + n);
