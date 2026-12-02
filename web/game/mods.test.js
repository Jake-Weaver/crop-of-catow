// Crop of Catow — mods self-test. Node-runnable: `node web/game/mods.test.js`.
// Uses only node:assert. Exits non-zero on any failure; prints a short PASS summary.

import assert from 'node:assert';
import {
  DEFAULT_MODS,
  PRESETS,
  listPresets,
  getMods,
  mergeMods,
} from './mods.js';

let passed = 0;
const names = [];
function test(name, fn) {
  fn();
  passed++;
  names.push(name);
}

// 1. listPresets surfaces every preset, including the new fastGame + hardcore.
test('listPresets surfaces all presets (incl. fastGame, hardcore)', () => {
  const list = listPresets();
  for (const p of ['peanutBoom', 'hardMode', 'quickGame', 'fastGame', 'hardcore']) {
    assert.ok(list.includes(p), 'missing preset ' + p);
  }
  assert.deepStrictEqual(list.slice().sort(), Object.keys(PRESETS).slice().sort());
});

// 2. Existing presets keep their exact fields (other modules depend on them).
test('existing presets unchanged', () => {
  assert.deepStrictEqual(getMods('peanutBoom').extraPeanuts, true);
  assert.strictEqual(getMods('peanutBoom').startResources.PEANUTS, 4);
  assert.strictEqual(getMods('hardMode').targetScore, 12);
  assert.strictEqual(getMods('hardMode').tradeRatio, 3);
  assert.strictEqual(getMods('quickGame').targetScore, 6);
});

// 3. fastGame: lower target + cheap 1:1 bank trades; everything else default.
test('fastGame preset fields', () => {
  const m = getMods('fastGame');
  assert.strictEqual(m.targetScore, 7, 'fastGame targetScore');
  assert.strictEqual(m.tradeRatio, 1, 'fastGame 1:1 trades');
  assert.strictEqual(m.extraPeanuts, false, 'fastGame has no extra peanuts');
  assert.strictEqual(m.robberLuck, 0, 'fastGame keeps classic robber');
  assert.deepStrictEqual(m.startResources, DEFAULT_MODS.startResources, 'fastGame default start hand');
});

// 4. hardcore: high target, punishing trades, frequent robber, peanut start.
test('hardcore preset fields', () => {
  const m = getMods('hardcore');
  assert.strictEqual(m.targetScore, 12, 'hardcore targetScore');
  assert.strictEqual(m.tradeRatio, 4, 'hardcore 4:1 trades');
  assert.strictEqual(m.robberLuck, 0.5, 'hardcore robberLuck');
  assert.strictEqual(m.extraPeanuts, true, 'hardcore extraPeanuts');
});

// 5. getMods returns fresh copies (mutating one must not poison PRESETS).
test('getMods returns isolated copies', () => {
  const a = getMods('hardcore');
  a.targetScore = 999;
  a.robberLuck = 0;
  assert.strictEqual(PRESETS.hardcore.targetScore, 12, 'PRESETS not mutated');
  assert.strictEqual(PRESETS.hardcore.robberLuck, 0.5, 'PRESETS not mutated');
  assert.deepStrictEqual(getMods('hardcore'), PRESETS.hardcore, 'fresh copy equals the preset');
});

// 6. Partial objects still merge over defaults (mergeMods contract intact).
test('mergeMods partial still works alongside new presets', () => {
  const m = mergeMods({ targetScore: 3 });
  assert.strictEqual(m.targetScore, 3);
  assert.strictEqual(m.tradeRatio, DEFAULT_MODS.tradeRatio, 'unspecified fields default');
  assert.strictEqual(getMods(undefined).targetScore, DEFAULT_MODS.targetScore, 'undefined -> defaults');
});

// ---- summary ----------------------------------------------------------------
console.log('PASS — ' + passed + ' mods tests:');
for (const n of names) console.log('  ✓ ' + n);
