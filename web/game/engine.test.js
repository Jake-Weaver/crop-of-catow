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

// A deterministic RNG that yields a forced 7 (two dice = 3 + 4), then anything.
function rngThatRollsSeven() {
  let i = 0;
  return () => (i++ < 2 ? [0.4, 0.55][i - 1] : 0.1);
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

// 3. 3-player game: rolls, builds, trades with correct resource deductions.
test('3-player: roll/build/trade deductions', () => {
  const g = new Game({ players: P3, seed: 42, archetype: 'standard' }).start();
  const s = g.state;
  // Starting hand applied.
  for (const p of s.players) {
    assert.strictEqual(p.resources.SHEEP, 1);
    assert.strictEqual(p.resources.PEANUTS, 1);
    assert.strictEqual(p.settlements.length, 1, 'opening settlement');
    assert.strictEqual(p.roads.length, 1, 'opening road');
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

// 4. A 7-roll triggers the robber (robberPending).
test('7-roll triggers the robber', () => {
  const g = new Game({ players: P3, seed: 1, rng: rngThatRollsSeven() }).start();
  const roll = g.rollDice('a');
  assert.strictEqual(roll, 7, 'dice rolled 7');
  assert.strictEqual(g.state.robberPending, true, 'robber pending after 7');
  g.applyAction({ type: 'moveRobber', hex: 0 });
  assert.strictEqual(g.state.robberPending, false);
  assert.strictEqual(g.state.robberHex, 0);
});

// 5. Reserve cap is enforced (8 cards -> 7 after a roll).
test('reserve cap enforced', () => {
  const g = new Game({ players: P3, seed: 5, archetype: 'standard' }).start();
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
    g.applyAction(pick(g.legalActions(s.players[s.turn].id)));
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

// ---- summary ----------------------------------------------------------------
console.log('PASS — ' + passed + ' tests:');
for (const n of names) console.log('  ✓ ' + n);
