// Crop of Catow — bots self-test. Node-runnable: `node web/game/bots.test.js`.
// Uses only node:assert. Exits non-zero on any failure; prints a PASS summary.

import assert from 'node:assert';
import { Game } from './engine.js';
import {
  newBot,
  chooseBotAction,
  runBotTurn,
  PERSONALITIES,
  listPersonalities,
  LEVELS,
} from './bots.js';

let passed = 0;
const names = [];
function test(name, fn) {
  fn();
  passed++;
  names.push(name);
}

const COLORS = ['#111', '#222', '#333', '#444'];

// cfgs: [{ name, personality, level }] -> engine player defs, each with its bot.
function players(cfgs) {
  return cfgs.map((c, i) => ({
    id: 'p' + (i + 1),
    name: c.name || 'B' + i,
    color: COLORS[i % COLORS.length],
    bot: newBot(c.name || 'B' + i, c.personality, c.level),
  }));
}

// Drive a full bot-vs-bot game with chooseBotAction (one action per call,
// like the stage-4 server loop). `log` (optional) collects the action JSONs.
function playFull(seed, cfgs, mods, maxActions = 20000, log = null) {
  const ps = players(cfgs);
  const g = new Game({ players: ps, seed, archetype: 'standard', mods: mods || {} }).start();
  const s = g.state;
  let n = 0;
  while (!s.winner && n < maxActions) {
    const act = chooseBotAction(ps[s.turn].bot, g);
    if (log) log.push(JSON.stringify(act));
    g.applyAction(act);
    n++;
  }
  return { g, s, actions: n, log };
}

// 1. Exports: personalities + levels are as specified; newBot validates.
test('exports: personalities, levels, newBot', () => {
  assert.deepStrictEqual(listPersonalities().slice().sort(), ['aggressive', 'balanced', 'cautious']);
  assert.deepStrictEqual(LEVELS, ['easy', 'medium', 'hard']);
  for (const k of listPersonalities()) assert.ok(PERSONALITIES[k], 'PERSONALITIES[' + k + ']');
  const b = newBot('Test', 'aggressive', 'hard');
  assert.strictEqual(b.name, 'Test');
  assert.strictEqual(b.personality, 'aggressive');
  assert.strictEqual(b.level, 'hard');
  // Unknown inputs fall back to safe defaults (never throw).
  const b2 = newBot('X', 'nope', 'ultra');
  assert.strictEqual(b2.personality, 'balanced');
  assert.strictEqual(b2.level, 'medium');
});

// 2. Mixed 3-bot game finishes with a winner and sane final scores.
test('3-bot game (aggressive/hard, balanced/medium, cautious/easy) finishes', () => {
  const r = playFull(2026, [
    { name: 'Agg', personality: 'aggressive', level: 'hard' },
    { name: 'Bal', personality: 'balanced', level: 'medium' },
    { name: 'Cau', personality: 'cautious', level: 'easy' },
  ], { targetScore: 6 });
  assert.ok(r.s.winner, 'game produced a winner (after ' + r.actions + ' actions)');
  assert.ok(r.actions < 20000, 'terminated within the action cap');
  assert.ok(['p1', 'p2', 'p3'].includes(r.s.winner), 'winner is a real player id');
  for (const p of r.s.players) {
    const sc = r.g.score(p.id);
    assert.ok(Number.isFinite(sc) && sc >= 1, 'score sane for ' + p.id + ' (got ' + sc + ')');
    for (const k of Object.keys(p.resources)) assert.ok(p.resources[k] >= 0, 'no negative cards');
    const total = Object.values(p.resources).reduce((n, v) => n + v, 0);
    assert.ok(total <= 7, 'reserve cap holds for ' + p.id);
  }
  assert.ok(r.g.score(r.s.winner) >= 6, 'winner reached the target score');
});

// 3. A hard bot outperforms / at least competes with an easy bot (loose:
// average final score over several seeded 2-player matches). Target 6: with
// the dev-card deck gone the 8-point endgame grinds forever in 2-player
// games (a VP-less player can stall at 6/6), while 6-point games finish in
// well under the action cap.
test('hard outperforms easy (avg score over 6 seeds)', () => {
  const seeds = [11, 22, 33, 44, 55, 66];
  let hSum = 0, eSum = 0;
  for (const seed of seeds) {
    const r = playFull(seed, [
      { name: 'H', personality: 'balanced', level: 'hard' },
      { name: 'E', personality: 'balanced', level: 'easy' },
    ], { targetScore: 6 });
    assert.ok(r.s.winner, 'seed ' + seed + ' finished');
    hSum += r.g.score('p1');
    eSum += r.g.score('p2');
  }
  const hAvg = hSum / seeds.length;
  const eAvg = eSum / seeds.length;
  assert.ok(hAvg >= eAvg, 'hard avg score ' + hAvg + ' >= easy avg score ' + eAvg);
});

// 4. Determinism: same seed + same bot config -> identical action sequence and
// final state. (Different seed -> different sequence.)
test('determinism: same seed+config -> identical actions and final state', () => {
  const cfg = [
    { name: 'Agg', personality: 'aggressive', level: 'hard' },
    { name: 'Bal', personality: 'balanced', level: 'medium' },
    { name: 'Cau', personality: 'cautious', level: 'easy' },
  ];
  const a = playFull(99, cfg, { targetScore: 6 }, 20000, []);
  const b = playFull(99, cfg, { targetScore: 6 }, 20000, []);
  assert.ok(a.s.winner && b.s.winner, 'both deterministic runs finished');
  assert.strictEqual(a.actions, b.actions, 'same number of actions');
  assert.deepStrictEqual(a.log, b.log, 'identical action sequences');
  assert.strictEqual(JSON.stringify(a.s), JSON.stringify(b.s), 'identical final states');
  const c = playFull(98, cfg, { targetScore: 6 }, 20000, []);
  assert.notDeepStrictEqual(a.log, c.log, 'different seed -> different sequence');
});

// 5. runBotTurn convenience: whole turns driven by the loop still finish a game.
test('runBotTurn: 2-bot game to a winner', () => {
  const ps = players([
    { name: 'H', personality: 'aggressive', level: 'hard' },
    { name: 'C', personality: 'cautious', level: 'medium' },
  ]);
  const g = new Game({ players: ps, seed: 7, archetype: 'standard', mods: { targetScore: 6 } }).start();
  const s = g.state;
  let turns = 0;
  while (!s.winner && turns < 2000) {
    runBotTurn(ps[s.turn].bot, g);
    turns++;
  }
  assert.ok(s.winner, 'game produced a winner via runBotTurn (' + turns + ' turns)');
  assert.ok(turns < 2000, 'finished within the turn cap');
});

// 6. Robber handling: a forced 7-roll is always resolved by moveRobber, and a
// bot turn never throws when the robber is pending.
test('robber pending -> moveRobber, then the turn continues', () => {
  // Force a 7 on the first roll (dice 3 + 4) and a 7 on the first-roll re-roll
  // (official rule: a 7 on the very first roll is re-rolled). The first 24
  // values are eaten by the per-game dev-deck shuffle (start() shuffles the
  // 25-card deck from the game rng before any dice roll).
  const seq = [...Array(24).fill(0.5), 0.4, 0.55, 0.4, 0.55];
  let i = 0;
  const rng = () => (i < seq.length ? seq[i++] : 0.1);
  const ps = players([
    { name: 'H', personality: 'balanced', level: 'hard' },
    { name: 'E', personality: 'balanced', level: 'hard' },
  ]);
  const g = new Game({ players: ps, seed: 1, rng }).start();
  const s = g.state;
  // Finish the opening placement first (placement is rng-free); afterwards the
  // bot's first turn action is the roll.
  while (s.placement) g.applyAction(chooseBotAction(ps[s.turn].bot, g));
  const act = chooseBotAction(ps[0].bot, g);
  assert.deepStrictEqual(act, { type: 'roll' }, 'first action of a turn is roll');
  g.applyAction(act);
  assert.strictEqual(s.robberPending, true, '7-roll left the robber pending');
  const act2 = chooseBotAction(ps[0].bot, g);
  assert.strictEqual(act2.type, 'moveRobber', 'robber pending -> moveRobber');
  assert.ok(Number.isInteger(act2.hex) && act2.hex >= 0 && act2.hex < s.hexes.length, 'valid hex');
  g.applyAction(act2);
  assert.strictEqual(s.robberPending, false, 'robber resolved');
});

// ---- summary ----------------------------------------------------------------
console.log('PASS — ' + passed + ' bot tests:');
for (const n of names) console.log('  ✓ ' + n);
