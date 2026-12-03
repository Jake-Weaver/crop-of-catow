// Crop of Catow — seeded procedural board generation.
// Vanilla ESM, no DOM/browser globals, deterministic (all randomness from injected RNG).
// Runs in both the browser and Node (the authoritative websocket backend imports it).

// Resource set. PEANUTS replaces wheat. (Hard IP rule: fully original — no third-party trademarked board-game names.)
export const RESOURCES = ['SHEEP', 'BRICK', 'WOOD', 'PEANUTS', 'ORE'];
export const DESERT = 'DESERT';

// Classic weighted die distribution for the numbered hexes. NOTE: this multiset
// sums to 27, while a 19-hex board has at most 18 numbered hexes, so a board only
// ever draws a subset of this bag. We always guarantee at least one 7 (the robber
// start) regardless of the subset drawn. See generateBoard.
export const NUMBER_BAG_SPEC = {
  2: 1, 3: 2, 4: 3, 5: 4, 6: 4, 7: 4, 8: 3, 9: 2, 10: 1, 11: 2, 12: 1,
};

// Map archetypes. `random` is the DEFAULT (first): the 19-hex multiset
// (4 pasture, 3 hills, 4 forest, 4 fields, 3 mountains, 1 desert) is shuffled
// onto the 19 positions with a random (seeded) desert location, so every
// game gets a different board. The other archetypes keep their fixed tile
// layouts; ports are now generated the same way for ALL maps (see below).
export const ARCHETYPES = ['random', 'standard', 'long-coast', 'desert-heavy', 'river', 'dense'];

// --- Seeded PRNG (mulberry32) ------------------------------------------------
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    t ^= t >>> 14;
    return (t >>> 0) / 4294967296;
  };
}

// Deterministic Fisher–Yates shuffle (returns a new array).
export function shuffle(arr, rng) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

// --- Base 19-hex layout (3-4-5-4-3 rows, axial {r,q}) ------------------------
// Axial coordinates: q is the "row" (-2..2 → rows of 3,4,5,4,3), r the offset.
// A cell is valid when |q|<=2, |r|<=2, |q+r|<=2 (a hexagon of radius 2).
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, -1], [-1, 1]];

export function baseCells() {
  const cells = [];
  for (let q = -2; q <= 2; q++) {
    for (let r = -2; r <= 2; r++) {
      if (Math.abs(q) <= 2 && Math.abs(r) <= 2 && Math.abs(q + r) <= 2) {
        cells.push({ r, q });
      }
    }
  }
  return cells; // 19 cells
}

function cellKey(r, q) {
  return r + ',' + q;
}

function isCoastline(cells) {
  const set = new Set(cells.map((c) => cellKey(c.r, c.q)));
  return cells
    .map((c, i) => {
      let n = 0;
      for (const [dr, dq] of DIRS) {
        if (set.has(cellKey(c.r + dr, c.q + dq))) n++;
      }
      return { i, coast: n < 6, neighborCount: n };
    });
}

// --- Resource + number assignment -------------------------------------------
// Per-archetype resource weighting (new archetypes only; every other archetype
// keeps the classic default bag below, so their boards are unchanged).
//   river — a fertile river valley: more WOOD (river forest) + PEANUTS (rich
//           soil), less BRICK/ORE.
//   dense — a resource-dense island: heavier ORE + PEANUTS, no desert hex.
const RESOURCE_WEIGHTS = {
  // random (default) — the full 19-hex multiset: 4 pasture (SHEEP),
  // 3 hills (BRICK), 4 forest (WOOD), 4 fields (PEANUTS), 3 mountains (ORE)
  // + 1 desert, shuffled onto the 19 positions (exactly these counts).
  random: { SHEEP: 4, BRICK: 3, WOOD: 4, PEANUTS: 4, ORE: 3 }, // 18
  river: { SHEEP: 4, WOOD: 5, BRICK: 2, PEANUTS: 5, ORE: 2 }, // 18
  dense: { SHEEP: 3, BRICK: 4, WOOD: 4, PEANUTS: 4, ORE: 4 }, // 19
};

function resourceBag(count, weights) {
  // Enough of each resource for `count` non-desert hexes, classic-ish weighting.
  const base = weights
    ? Object.keys(weights).map((res) => [res, weights[res]])
    : [
        ['SHEEP', 4], ['WOOD', 4], ['BRICK', 3], ['PEANUTS', 3], ['ORE', 4],
      ];
  let bag = [];
  for (const [res, n] of base) for (let k = 0; k < n; k++) bag.push(res);
  // If we need more than 18 (never happens), top up round-robin.
  while (bag.length < count) {
    for (const res of RESOURCES) {
      if (bag.length >= count) break;
      bag.push(res);
    }
  }
  return bag.slice(0, count);
}

function numberBag() {
  const bag = [];
  for (const n of Object.keys(NUMBER_BAG_SPEC)) {
    for (let k = 0; k < NUMBER_BAG_SPEC[n]; k++) bag.push(Number(n));
  }
  return bag; // 27 entries
}

// --- Port definitions --------------------------------------------------------
// A port entry on a hex:
//   { kind:'any',    resource:'ANY', ratio:3 }  — 3:1 trade of any resource
//   { kind:'ratio',  resource:RES,  ratio:2 }  — 2:1 trade of that resource
export function portAny() {
  return { kind: 'any', resource: 'ANY', ratio: 3 };
}
export function portRatio(res) {
  return { kind: 'ratio', resource: res, ratio: 2 };
}

// --- Public API --------------------------------------------------------------
// generateBoard(seed, archetype) -> { hexes, ports, robberHex }
//   hexes:  [{ index, r, q, resource, number, ports: [] }]  (19)
//   ports:  [ port hex index ]
//   robberHex: index of the 7 hex where the robber starts (a non-desert hex)
export function generateBoard(seed, archetype = 'standard') {
  const rng = mulberry32(seed);
  const cells = baseCells();
  const coast = isCoastline(cells);

  const desertCount =
    archetype === 'desert-heavy' ? (2 + Math.floor(rng() * 2)) // 2 or 3
    : archetype === 'dense'
      ? 0 // dense island: every hex is a resource hex
      : 1;

  // Choose which hexes are desert. `random` puts the desert on any (seeded)
  // position; the other archetypes prefer interior hexes so the coastline
  // stays usable for ports. Deterministic given the RNG stream.
  const interior = cells
    .map((c, i) => i)
    .filter((i) => !coast[i].coast);
  const desertPool =
    archetype === 'random'
      ? shuffle(cells.map((_, i) => i), rng) // any position, fully randomized
      : interior.length >= desertCount
        ? shuffle(interior, rng)
        : shuffle(cells.map((_, i) => i), rng);
  const desertIdx = new Set(desertPool.slice(0, desertCount));

  // Robber start: a deterministic non-desert hex. Prefer the board center (index 8).
  let robberHex = 8;
  // If the center happens to be desert, pick the first non-desert hex.
  if (desertIdx.has(8)) {
    for (let i = 0; i < cells.length; i++) {
      if (!desertIdx.has(i)) {
        robberHex = i;
        break;
      }
    }
  }

  const nonDesert = cells.map((_, i) => i).filter((i) => !desertIdx.has(i));

  // Resources for non-desert hexes (new archetypes may use their own weighting).
  const resBag = shuffle(resourceBag(nonDesert.length, RESOURCE_WEIGHTS[archetype]), rng);
  // Numbers: guarantee the robber hex is a 7; fill the rest from the bag.
  // New archetypes keep a STRICTLY valid distribution: the robber's 7 is
  // reserved, so one 7 is removed from the draw bag and every number on the
  // board stays within NUMBER_BAG_SPEC. (Existing archetypes keep their
  // original behavior — they may draw up to 4 extra 7s from the bag.)
  const shuffledNumbers = shuffle(numberBag(), rng);
  let numBag = shuffledNumbers;
  if (archetype === 'river' || archetype === 'dense') {
    const sevenIdx = shuffledNumbers.indexOf(7);
    if (sevenIdx >= 0) numBag = shuffledNumbers.filter((_, i) => i !== sevenIdx);
  }

  const hexes = cells.map((c, i) => ({
    index: i,
    r: c.r,
    q: c.q,
    resource: desertIdx.has(i) ? DESERT : null, // filled below
    number: 0,
    ports: [],
  }));

  // Assign resources to non-desert hexes in board order.
  let ri = 0;
  for (const i of nonDesert) {
    hexes[i].resource = resBag[ri++];
  }
  // numbers
  hexes[robberHex].number = 7;
  let ni = 0;
  for (const i of nonDesert) {
    if (i === robberHex) continue;
    hexes[i].number = numBag[ni++];
  }

  // --- Ports (every archetype) ---
  // Exactly 7 ports on every board: one 2:1 port per resource (all five —
  // each resource's logo on its port, assigned randomly) + 2 generic 3:1
  // ports. Positions are chosen randomly (seeded) from the map's coastal
  // slots (the 12 coastline hexes), so any port hex may even be a desert.
  const coastIdx = cells.map((_, i) => i).filter((i) => coast[i].coast);
  const portHexes = shuffle(coastIdx, rng).slice(0, 7);
  const portHexSet = new Set(portHexes);
  const portObjs = shuffle(
    [...RESOURCES.map((res) => portRatio(res)), portAny(), portAny()],
    rng
  );
  portHexes.forEach((hi, k) => hexes[hi].ports.push(portObjs[k]));

  const ports = portHexSet;
  return { hexes, ports: [...portHexSet], robberHex };
}

// --- Board geometry: vertices + edges (derived, RNG-independent) -------------
// Vertices and edges are derived purely from the fixed 19-hex layout, so they
// are identical for every game. The engine stores them once on the state and
// references them by integer id (plain arrays → JSON-serializable).
const SQRT3 = Math.sqrt(3);

function hexCenter(r, q) {
  // pointy-top axial -> pixel (size = 1, corner radius = 1)
  return { x: SQRT3 * (q + r / 2), y: 1.5 * r };
}

export function deriveGeometry(hexes) {
  const vertices = []; // { id, x, y, hexes:[] }
  const edges = []; // { a, b, hex }

  const cornerPos = (r, q, k) => {
    const c = hexCenter(r, q);
    const a = ((30 + 60 * k) * Math.PI) / 180;
    return { x: c.x + Math.cos(a), y: c.y + Math.sin(a) };
  };
  const vKey = (p) => p.x.toFixed(3) + '|' + p.y.toFixed(3);

  // Assign a stable id to each unique corner (dedupe shared corners).
  const vertexIds = new Map(); // "x|y" -> vertex id
  const getVertexId = (p) => {
    const key = vKey(p);
    if (!vertexIds.has(key)) {
      const vid = vertices.length;
      vertexIds.set(key, vid);
      vertices.push({ id: vid, x: Number(p.x.toFixed(3)), y: Number(p.y.toFixed(3)), hexes: [] });
    }
    return vertexIds.get(key);
  };

  // Per-hex corner ids, then edges between consecutive corners.
  const seenEdges = new Set();
  hexes.forEach((h) => {
    const ids = [];
    for (let k = 0; k < 6; k++) {
      const vid = getVertexId(cornerPos(h.r, h.q, k));
      ids.push(vid);
      const v = vertices[vid];
      if (!v.hexes.includes(h.index)) v.hexes.push(h.index);
    }
    for (let k = 0; k < 6; k++) {
      const a = ids[k];
      const b = ids[(k + 1) % 6];
      const ek = a < b ? a + '-' + b : b + '-' + a;
      if (!seenEdges.has(ek)) {
        seenEdges.add(ek);
        edges.push({ a, b, hex: h.index });
      }
    }
  });

  return { vertices, edges };
}

// Vertex adjacency (two vertices are adjacent when an edge connects them).
export function vertexAdjacency(edges) {
  const adj = new Map();
  for (const e of edges) {
    if (!adj.has(e.a)) adj.set(e.a, []);
    if (!adj.has(e.b)) adj.set(e.b, []);
    adj.get(e.a).push(e.b);
    adj.get(e.b).push(e.a);
  }
  return adj;
}
