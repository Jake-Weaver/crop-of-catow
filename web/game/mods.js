// Crop of Catow — mod configuration + named presets.
// Vanilla ESM, no DOM/browser globals. Pure data + helpers; deterministic.

// Default mod set. Field meanings:
//   tradeRatio    (2)      bank "named resource" trade cost: pay tradeRatio of one
//                          resource for 1 of another (classic default 2:1).
//   extraPeanuts  (false)  when true, every player starts with +3 PEANUTS.
//   robberLuck    (0)      0..1 chance that rolling a NON-7 still triggers a robber
//                          steal. 0 = classic (robber only on a 7).
//   startResources ({...}) the free starting hand each player receives.
//   targetScore   (10)     points needed to win.
export const DEFAULT_MODS = {
  tradeRatio: 2,
  extraPeanuts: false,
  robberLuck: 0,
  startResources: { SHEEP: 1, BRICK: 1, WOOD: 1, PEANUTS: 1, ORE: 1 },
  targetScore: 10,
};

// Named presets. Each is a full mod object (spread over DEFAULT_MODS).
export const PRESETS = {
  peanutBoom: { ...DEFAULT_MODS, extraPeanuts: true, startResources: { ...DEFAULT_MODS.startResources, PEANUTS: 4 } },
  hardMode: { ...DEFAULT_MODS, targetScore: 12, tradeRatio: 3 },
  quickGame: { ...DEFAULT_MODS, targetScore: 6 },
};

// listPresets() -> names of the available presets.
export function listPresets() {
  return Object.keys(PRESETS);
}

// getMods(name) -> a mod object. Accepts a preset name, a partial object, or
// undefined/null (-> defaults). Merges over DEFAULT_MODS so callers can pass a
// partial and get a complete, valid config.
export function getMods(name) {
  if (name && typeof name === 'object' && !Array.isArray(name)) {
    return mergeMods(name);
  }
  if (typeof name === 'string' && PRESETS[name]) {
    return { ...PRESETS[name] };
  }
  return { ...DEFAULT_MODS };
}

// Merge a partial mod object over DEFAULT_MODS (deep for startResources).
export function mergeMods(partial = {}) {
  const m = { ...DEFAULT_MODS, ...partial };
  m.startResources = { ...DEFAULT_MODS.startResources, ...(partial.startResources || {}) };
  // Clamp / sanity: tradeRatio >= 1, targetScore >= 1, robberLuck in [0,1].
  if (!Number.isFinite(m.tradeRatio) || m.tradeRatio < 1) m.tradeRatio = DEFAULT_MODS.tradeRatio;
  if (!Number.isFinite(m.targetScore) || m.targetScore < 1) m.targetScore = DEFAULT_MODS.targetScore;
  if (!Number.isFinite(m.robberLuck)) m.robberLuck = 0;
  m.robberLuck = Math.min(1, Math.max(0, m.robberLuck));
  return m;
}
