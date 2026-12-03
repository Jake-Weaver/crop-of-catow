// Crop of Catow — mod configuration + named presets.
// Vanilla ESM, no DOM/browser globals. Pure data + helpers; deterministic.

// Default mod set. Field meanings:
//   tradeRatio    (4)      bank "named resource" trade cost when the player
//                          controls NO port: pay tradeRatio of one resource
//                          for 1 of another (4:1). Better rates come from
//                          ports a settlement/city of the player sits ON:
//                          a controlled 2:1 port of resource A = 2 of A for 1,
//                          a controlled generic 3:1 port = 3 of any for 1.
//   extraPeanuts  (false)  when true, every player starts with +3 PEANUTS.
//   robberLuck    (0)      0..1 chance that rolling a NON-7 still triggers a robber
//                          steal. 0 = classic (robber only on a 7).
//   startResources ({...}) the free starting hand each player receives.
//                          Default is the official 7-card start (2 wood, 2 brick,
//                          2 sheep, 1 grain/peanut, no ore); mods can change it.
//   targetScore   (10)     points needed to win.
export const DEFAULT_MODS = {
  tradeRatio: 4,
  extraPeanuts: false,
  robberLuck: 0,
  startResources: { SHEEP: 2, BRICK: 2, WOOD: 2, PEANUTS: 1, ORE: 0 },
  targetScore: 10,
};

// Turn / placement timers (seconds, 0 = off, max 600).
//   turn      — countdown on a HUMAN's normal turn (expiry auto-plays a
//               minimal safe turn: roll, move the robber if a 7, then pass).
//   placement — countdown on a HUMAN's opening placement step (expiry
//               auto-places the best legal option). Bots never time out.
export const DEFAULT_TIMERS = { turn: 0, placement: 120 };
export const MAX_TIMER_SECONDS = 600;

// Clamp a partial timer config onto the defaults (integers, 0..600).
export function clampTimers(timers = {}) {
  const pick = (v, def) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.round(Math.min(MAX_TIMER_SECONDS, Math.max(0, n)));
  };
  return {
    turn: pick(timers.turn, DEFAULT_TIMERS.turn),
    placement: pick(timers.placement, DEFAULT_TIMERS.placement),
  };
}

// Named presets. Each is a full mod object (spread over DEFAULT_MODS).
export const PRESETS = {
  peanutBoom: { ...DEFAULT_MODS, extraPeanuts: true, startResources: { ...DEFAULT_MODS.startResources, PEANUTS: 4 } },
  hardMode: { ...DEFAULT_MODS, targetScore: 12, tradeRatio: 3 },
  quickGame: { ...DEFAULT_MODS, targetScore: 6 },
  // fastGame: a snappier game than quickGame — win at 7 with cheap 1:1 bank
  // trades so the economy never stalls on trading.
  fastGame: { ...DEFAULT_MODS, targetScore: 7, tradeRatio: 1 },
  // hardcore: win at 12, punishing 4:1 trades, a random robber steal on 50%
  // of non-7 rolls, and a +3-peanut start as the only consolation.
  hardcore: { ...DEFAULT_MODS, targetScore: 12, tradeRatio: 4, robberLuck: 0.5, extraPeanuts: true },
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
