// Crop of Catow — engine self-test. Node-runnable: `node web/game/engine.test.js`.
// Uses only node:assert. Exits non-zero on any failure; prints a short PASS summary.

import assert from 'node:assert';
import {
  generateBoard,
  ARCHETYPES,
  NUMBER_BAG_SPEC,
} from './maps.js';
import { Game } from './engine.js';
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
// then anything. 0.4 -> die 3, 0.55 -> die 4.
function rngThatRollsSeven() {
  const seq = [0.4, 0.55, 0.4, 0.55];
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

// 2. Archetype profiles (desert + port counts).
test('archetype profiles', () => {
  const std = generateBoard(7, 'standard');
  const long = generateBoard(7, 'long-coast');
  const desert = generateBoard(7, 'desert-heavy');
  const deserts = (b) => b.hexes.filter((h) => h.resource === 'DESERT').length;
  const ports = (b) => b.hexes.filter((h) => h.ports.length).length;
  assert.strictEqual(deserts(std), 1);
  assert.strictEqual(ports(std), 4);
  assert.strictEqual(ports(long), 5);
  assert.ok(deserts(desert) >= 2 && deserts(desert) <= 3, 'desert-heavy desert count');
  assert.strictEqual(ports(desert), 3);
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
    // Ports: every ported hex has exactly one port entry; count matches the profile.
    const portHexes = board.hexes.filter((h) => h.ports.length);
    for (const h of portHexes) assert.strictEqual(h.ports.length, 1, arch + ' hex with >1 port');
    assert.strictEqual(board.ports.length, portHexes.length, arch + ' ports list mismatch');
  }
});

// 2c. New archetype profiles (desert + port counts + flavors).
test('new archetype profiles (river, dense)', () => {
  const anyPorts = (b) => b.hexes.filter((h) => h.ports.some((p) => p.kind === 'any')).length;
  const deserts = (b) => b.hexes.filter((h) => h.resource === 'DESERT').length;
  const portCount = (b) => b.hexes.filter((h) => h.ports.length).length;
  const river = generateBoard(99, 'river');
  const dense = generateBoard(99, 'dense');
  assert.strictEqual(deserts(river), 1, 'river keeps the classic single desert');
  assert.strictEqual(portCount(river), 6, 'river has 6 ports');
  assert.strictEqual(anyPorts(river), 3, 'river has three 3:1-any ports');
  // Cluster flavor: two of river's 3:1-any ports sit on spatially adjacent hexes.
  const anyHexes = river.hexes.filter((h) => h.ports.some((p) => p.kind === 'any')).map((h) => h.index);
  const cellAt = (i) => river.hexes[i];
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, -1], [-1, 1]];
  const adjacent = (i, j) =>
    DIRS.some(([dr, dq]) => cellAt(i).r + dr === cellAt(j).r && cellAt(i).q + dq === cellAt(j).q);
  assert.ok(
    anyHexes.some((i) => anyHexes.some((j) => i !== j && adjacent(i, j))),
    'river any-ports are clustered (at least two adjacent)'
  );
  assert.strictEqual(deserts(dense), 0, 'dense island has no desert');
  assert.strictEqual(portCount(dense), 5, 'dense island has 5 ports');
  const ore = dense.hexes.filter((h) => h.resource === 'ORE').length;
  const peanuts = dense.hexes.filter((h) => h.resource === 'PEANUTS').length;
  assert.strictEqual(ore, 4, 'dense has the weighted 4 ore');
  assert.strictEqual(peanuts, 4, 'dense has the weighted 4 peanuts');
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
  // Roll for player a (turn 0), resolve robber if needed, then build a settlement.
  g.applyAction({ type: 'roll' });
  if (s.robberPending) g.applyAction({ type: 'moveRobber', hex: s.robberHex });
  const a = s.players[0];
  a.resources = { SHEEP: 1, ORE: 1, WOOD: 1, PEANUTS: 1 };
  const settle = g.legalActions('a').find((x) => x.type === 'build' && x.kind === 'settlement');
  assert.ok(settle, 'a legal settlement exists');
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

  // Bank trade: 2:1 (tradeRatio default 2). Give A two sheep, trade for 1 wood.
  a.resources = { SHEEP: 2 };
  g.applyAction({ type: 'buy', offer: { SHEEP: 2 }, demand: { WOOD: 1 } });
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
  let i = 0;
  const rng = () => (i < 4 ? [0.4, 0.55, 0.1, 0.1][i++] : 0.1); // 7, then 1+1
  const g = new Game({ players: P3, seed: 1, rng }).start();
  const roll = g.rollDice('a');
  assert.strictEqual(roll, 2, 're-roll decides (2)');
  assert.strictEqual(g.state.robberPending, false, 'no robber pending');
  assert.strictEqual(g.state.stats.rolls[2], 1, 'stats count the effective roll');
  // A later-roll 7 (turn 2 onward) takes the normal path — no re-roll.
  let j = 0;
  const seq2 = [0.4, 0.55, 0.1, 0.1, 0.4, 0.55]; // 7->re-roll 2, then 7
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
  // Out-of-range and interior corners (touching 3+ hexes) are illegal.
  assert.throws(() => g.placeSettlement('a', 9999), /illegal settlement spot/);
  const interior = s.vertices.findIndex((v) => v.hexes.length > 2);
  assert.ok(interior >= 0, 'the standard board has interior corners');
  assert.throws(() => g.placeSettlement('a', interior), /illegal settlement spot/);
  // A legal corner: a places their first settlement.
  const v = g.legalActions('a').filter((x) => x.type === 'placeSettlement' && x.ok)[0].cell;
  g.applyAction({ type: 'placeSettlement', cell: v });
  assert.deepStrictEqual(s.players[0].settlements, [v], 'a placed their settlement');
  // Corners adjacent (via an edge) to an occupied one are closed to everyone.
  const near = (s.vertexAdj[v] || []).filter((u) => g._placementSettlementLegal(u));
  assert.strictEqual(near.length, 0, 'all corners adjacent to v are closed');
  const b = s.players[1].id;
  const c = s.players[2].id;
  // A corner holds up to TWO settlements: b (next in turn order) may share v,
  // but once it is full the third player is rejected.
  assert.strictEqual(g._placementSettlementLegal(v), true, 'a corner admits a second occupant');
  g.applyAction({ type: 'placeSettlement', cell: v }); // b shares the corner
  assert.throws(() => g.placeSettlement('c', v), /illegal settlement spot/);
  // c places somewhere else; on a's SECOND settlement turn, a's own corner
  // is still closed to a.
  g.applyAction({ type: 'placeSettlement', cell: g.legalActions(c).filter((x) => x.ok)[0].cell });
  assert.strictEqual(s.turn, 0, 'a\'s second settlement placement');
  assert.throws(() => g.placeSettlement('a', v), /your building/);
});

// 10. Opening placement: road legality rules.
test('opening placement: road rules', () => {
  const g = new Game({ players: P3, seed: 42 }).start();
  const s = g.state;
  drivePlacement(g, 'road'); // all 4 settlements placed; roads begin with a
  assert.strictEqual(s.placement.piece, 'road');
  assert.strictEqual(s.turn, 0);
  // A road must free-touch one of the placer's own settlements.
  const a = s.players[0];
  const mine = g.legalActions('a').filter((x) => x.type === 'placeRoad' && x.ok);
  assert.ok(mine.length, 'a has legal opening roads');
  for (const x of mine) {
    const ed = s.edges[x.cell];
    assert.ok(
      a.settlements.includes(ed.a) || a.settlements.includes(ed.b),
      'legal road touches a\'s own settlement'
    );
  }
  // A road not touching a's settlements is illegal.
  const notMine = g.legalActions('a').find((x) => x.type === 'placeRoad' && !x.ok);
  assert.ok(notMine, 'illegal road candidates exist');
  assert.throws(() => g.placeRoad('a', notMine.cell), /free-touch/);
  // Place one: the edge is now occupied — no other player may take it either.
  const e = mine[0].cell;
  g.applyAction({ type: 'placeRoad', cell: e });
  assert.deepStrictEqual(a.roads, [e], 'a placed their road');
  const b = s.players[1].id;
  const forB = g.legalActions(b).find((x) => x.type === 'placeRoad' && x.cell === e);
  assert.ok(forB && forB.ok === false, 'b cannot take an occupied edge');
  // b and c finish round 1 of roads; when a's turn comes around again, the
  // edge a already owns is still unavailable.
  const c = s.players[2].id;
  for (const pid of [b, c]) {
    const act = g.legalActions(pid).filter((x) => x.type === 'placeRoad' && x.ok)[0];
    assert.ok(act, pid + ' has a legal opening road');
    g.applyAction(act);
  }
  assert.strictEqual(s.turn, 0, 'back to a (round 2)');
  assert.throws(() => g.placeRoad('a', e), /already own that edge/);
});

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
      'a:settlement2', 'b:settlement2', 'c:settlement2',
      'a:road1', 'b:road1', 'c:road1',
      'a:road2', 'b:road2', 'c:road2',
    ],
    'settlements then roads, same turn order every round'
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
  s.players[0].resources = { SHEEP: 2 };
  g.applyAction({ type: 'buy', offer: { SHEEP: 2 }, demand: { WOOD: 1 } });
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

// ---- summary ----------------------------------------------------------------
console.log('PASS — ' + passed + ' tests:');
for (const n of names) console.log('  ✓ ' + n);
