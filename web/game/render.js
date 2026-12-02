// Crop of Catow — visual layer (stage 3, polished).
//
// Renders engine state as self-contained SVG (no external assets):
//   renderBoard(container, state, view?)  — the whole board (hexes, tokens,
//   ports, roads, settlements/cities, robber, hover highlights, click targets)
//   renderReserves(el, player)            — per-player resource-reserve strip
//   spinDice(el, [a,b]) / setDice(el)     — the dice with a short tumble spin
//
// Resource icons are inline SVG (see GLYPHS) so the game is fully offline.

import { RESOURCES, DESERT } from './maps.js';

// ---- brand palette (warm browns/creams + accents) ---------------------------
export const BRAND = {
  cream: '#f7ecd9',
  panel: '#fff9ee',
  ink: '#4a2f1d',
  tan: '#d99e3f',
  accent: '#b5533c',
  green: '#6a8f4f',
};

export const RESOURCE_META = [
  { key: 'SHEEP', label: 'Sheep' },
  { key: 'BRICK', label: 'Brick' },
  { key: 'WOOD', label: 'Wood' },
  { key: 'PEANUTS', label: 'Peanuts' },
  { key: 'ORE', label: 'Ore' },
];

const HEX_FILL = {
  SHEEP: '#aecb72',
  BRICK: '#cd7148',
  WOOD: '#b07a42',
  PEANUTS: '#e8bc4f',
  ORE: '#a7adb4',
  [DESERT]: '#ead8ab',
};
const HEX_STROKE = {
  SHEEP: '#7c9448',
  BRICK: '#9c4a30',
  WOOD: '#7a4f26',
  PEANUTS: '#b8892e',
  ORE: '#7d848c',
  [DESERT]: '#c9b077',
};

// ---- resource glyphs (24x24 design box, reused on board + reserves) ---------
const GLYPHS = {
  SHEEP: `
    <ellipse cx="11" cy="12.5" rx="8" ry="5.5" fill="#f8f4e6" stroke="#6b5b45" stroke-width="1.4"/>
    <circle cx="18.5" cy="9" r="3" fill="#7a6a55" stroke="#57493a" stroke-width="1"/>
    <rect x="6.5" y="17.5" width="2.2" height="4.5" rx="1.1" fill="#6b5b45"/>
    <rect x="13" y="17.5" width="2.2" height="4.5" rx="1.1" fill="#6b5b45"/>`,
  BRICK: `
    <g stroke="#7e3524" stroke-width="1.2">
      <rect x="3.5" y="5.5" width="8" height="5" rx="1" fill="#b5533c"/>
      <rect x="12.5" y="5.5" width="8" height="5" rx="1" fill="#c96f4a"/>
      <rect x="3.5" y="12.5" width="8" height="5" rx="1" fill="#c96f4a"/>
      <rect x="12.5" y="12.5" width="8" height="5" rx="1" fill="#b5533c"/>
    </g>`,
  WOOD: `
    <g stroke="#5f3d1c" stroke-width="1.2">
      <rect x="2.5" y="6.5" width="19" height="5" rx="2.5" fill="#9c6b2f"/>
      <rect x="2.5" y="13" width="19" height="5" rx="2.5" fill="#8a5a2b"/>
      <circle cx="20" cy="9" r="1.8" fill="#d9b078"/>
      <circle cx="4" cy="15.5" r="1.8" fill="#d9b078"/>
    </g>`,
  PEANUTS: `
    <path d="M12 2 C15 2 17.5 4.5 17.5 7.5 C17.5 10 15.5 11.5 12 12
             C15.5 12.5 17.5 14 17.5 16.5 C17.5 19.5 15 22 12 22
             C9 22 6.5 19.5 6.5 16.5 C6.5 14 8.5 12.5 12 12
             C8.5 11.5 6.5 10 6.5 7.5 C6.5 4.5 9 2 12 2 Z"
          fill="#e2a94e" stroke="#9c6b21" stroke-width="1.4"/>
    <path d="M9.5 7 l3 2 M14.5 7 l-3 2 M9.5 17 l3 -2 M14.5 17 l-3 -2"
          stroke="#b07f2e" stroke-width="1.1" fill="none"/>`,
  ORE: `
    <g stroke="#5f666e" stroke-width="1.2">
      <polygon points="7,17 11,8.5 15,17" fill="#9aa0a6"/>
      <polygon points="12.5,18.5 16.5,11.5 20,18" fill="#b6bcc4"/>
      <circle cx="6.5" cy="19" r="2" fill="#7d848c"/>
    </g>`,
  [DESERT]: `
    <path d="M3 19 Q9 9 14 17.5 T21 18" fill="none" stroke="#c9a05a" stroke-width="2"/>
    <path d="M10 19 Q14 14 17 18" fill="none" stroke="#b88f4a" stroke-width="1.6"/>`,
};

// A small standalone <svg> icon for one resource (reserve strips, panels).
export function resourceIcon(res, px = 20) {
  return (
    `<svg viewBox="0 0 24 24" width="${px}" height="${px}" class="res-icon" aria-label="${res}">` +
    (GLYPHS[res] || '') +
    '</svg>'
  );
}

function boardGlyph(res, cx, cy, scale) {
  // scale: board-units per 24px of glyph
  const s = scale || 0.06;
  return (
    `<g transform="translate(${cx - 12 * s} ${cy - 12 * s}) scale(${s})" class="glyph" aria-hidden="true">${GLYPHS[res] || ''}</g>`
  );
}

// ---- board geometry helpers (mirror maps.js: hex size 1, pointy-top) -------
const SQRT3 = Math.sqrt(3);
function hexCenter(r, q) {
  return { x: SQRT3 * (q + r / 2), y: 1.5 * r };
}
function hexCorners(r, q) {
  const c = hexCenter(r, q);
  const pts = [];
  for (let k = 0; k < 6; k++) {
    const a = ((30 + 60 * k) * Math.PI) / 180;
    pts.push({ x: c.x + Math.cos(a), y: c.y + Math.sin(a) });
  }
  return pts;
}

// ---- board rendering ---------------------------------------------------------
// view: { onVertex(id)?, onEdge(id)?, onHex(index)?, legalVertices:Set, legalEdges:Set,
//         legalHexes:Set, haloColor?, turnId? }
//
// Per-container memory of where the robber sat on the last render — when it
// has moved, the new spot gets a short drop-in + expanding-ring flourish.
const prevRobberPos = new WeakMap();

export function renderBoard(container, state, view = {}) {
  const s = state;
  const v0 = s.vertices;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const v of v0) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }
  const pad = 1.5;
  const vb = `${minX - pad} ${minY - pad} ${maxX - minX + 2 * pad} ${maxY - minY + 2 * pad}`;

  const boardCx = (minX + maxX) / 2;
  const boardCy = (minY + maxY) / 2;

  const legalV = view.legalVertices || new Set();
  const legalE = view.legalEdges || new Set();
  const legalH = view.legalHexes || new Set();
  const halo = view.haloColor || BRAND.tan;

  const prev = prevRobberPos.get(container);
  const robberMoved = !!prev && prev.hex != null && prev.hex !== s.robberHex;
  prevRobberPos.set(container, { hex: s.robberHex });

  const parts = [];
  parts.push(`<svg class="catow-board" viewBox="${vb}" role="img" aria-label="Catow board">`);

  // --- hexes ---
  for (const h of s.hexes) {
    const pts = hexCorners(h.r, h.q).map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join(' ');
    const c = hexCenter(h.r, h.q);
    const isDesert = !h.resource || h.resource === DESERT;
    const fill = HEX_FILL[h.resource] || HEX_FILL[DESERT];
    const stroke = HEX_STROKE[h.resource] || HEX_STROKE[DESERT];
    const isRobber = s.robberHex === h.index;
    const clickable = !!view.onHex;
    let label = `${h.resource || 'desert'}` + (h.number ? ` (rolls ${h.number})` : '');
    for (const pt of h.ports) {
      label += `; ${pt.kind === 'any' ? '3:1 any' : `2:1 ${pt.resource.toLowerCase()}`} port`;
    }
    parts.push(
      `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="0.06" ` +
      `class="hex ${isRobber ? 'hex-robber' : ''} ${clickable ? 'hex-click' : ''}" data-hex="${h.index}">` +
      `<title>${label}</title></polygon>`
    );
    // resource glyph (deserts get the dune mark too, a touch smaller)
    const gy = c.y + (h.number ? 0.27 : 0.05);
    parts.push(boardGlyph(isDesert ? DESERT : h.resource, c.x, gy, isDesert ? 0.055 : 0.06));
    // number token
    if (h.number) {
      const hot = h.number === 6 || h.number === 8;
      parts.push(
        `<circle cx="${c.x}" cy="${c.y - 0.55}" r="0.42" fill="${hot ? '#f3e2c9' : '#fff9ee'}" ` +
        `stroke="${hot ? '#c0392b' : '#8a6a45'}" stroke-width="0.06"/>` +
        `<text x="${c.x}" y="${c.y - 0.55}" class="numtok ${hot ? 'numtok-hot' : ''}">${h.number}</text>`
      );
    }
    // port marker: on the corner edge farthest from the board center
    if (h.ports.length) {
      const corners = hexCorners(h.r, h.q);
      let best = null, bestD = -1;
      for (let k = 0; k < 6; k++) {
        const a = corners[k], b = corners[(k + 1) % 6];
        const mx = (a.x + b.x) / 2 - boardCx, my = (a.y + b.y) / 2 - boardCy;
        const d = mx * mx + my * my;
        if (d > bestD) { bestD = d; best = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
      }
      const n = Math.sqrt(bestD) || 1;
      const px = best.x + ((best.x - boardCx) / n) * 0.28;
      const py = best.y + ((best.y - boardCy) / n) * 0.28;
      for (const pt of h.ports) {
        const any = pt.kind === 'any';
        parts.push(
          `<circle cx="${px}" cy="${py}" r="0.3" fill="${any ? BRAND.tan : '#c9a05a'}" ` +
          `stroke="#fff9ee" stroke-width="0.07"><title>${any ? '3:1 any-resource port' : `2:1 ${pt.resource.toLowerCase()} port`}</title></circle>` +
          `<text x="${px}" y="${py + 0.09}" class="port-label">${any ? '3:1' : '2:1'}</text>`
        );
      }
    }
    // robber (with a move flourish when it just changed hexes)
    if (isRobber) {
      parts.push(
        `<g class="robber ${robberMoved ? 'robber-moved' : ''}" transform="translate(${c.x + 0.55} ${c.y + 0.5})">` +
        (robberMoved ? `<circle r="0.52" class="robber-ring"/>` : '') +
        `<g class="robber-core">` +
        `<circle r="0.34" fill="#2f2a26" stroke="#f7ecd9" stroke-width="0.05"/>` +
        `<circle cy="-0.06" r="0.11" fill="#f7ecd9"/><path d="M-0.16 0.2 L0 -0.04 L0.16 0.2 Z" fill="#f7ecd9"/>` +
        `</g><title>Robber (blocked tile)</title></g>`
      );
    }
  }

  // --- roads (cream underlay first, then colored) ---
  const byPlayerRoads = s.players.map((p) => p.roads.map((e) => ({ e, color: p.color, pid: p.id })));
  for (const layer of byPlayerRoads) {
    for (const { e } of layer) {
      const ed = s.edges[e];
      const a = v0[ed.a], b = v0[ed.b];
      parts.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" class="road-under" data-edge="${e}"/>`);
    }
  }
  for (const layer of byPlayerRoads) {
    for (const { e, color, pid } of layer) {
      const ed = s.edges[e];
      const a = v0[ed.a], b = v0[ed.b];
      parts.push(
        `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${color}" ` +
        `stroke-width="0.13" stroke-linecap="round" class="road${pid === view.turnId ? ' turn-glow' : ''}" data-edge="${e}"/>`
      );
      if (legalE.has(e)) {
        parts.push(
          `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" class="edge-halo" data-edge="${e}">` +
          `<title>Build road here</title></line>`
        );
      }
    }
  }

  // --- buildings (the current turn's buildings glow softly) ---
  for (const p of s.players) {
    const glow = p.id === view.turnId ? ' turn-glow' : '';
    for (const v of p.cities) {
      const vt = v0[v];
      parts.push(
        `<g transform="translate(${vt.x} ${vt.y})" class="city${glow}" data-v="${v}">` +
        `<rect x="-0.34" y="-0.34" width="0.68" height="0.68" rx="0.14" fill="${p.color}" stroke="#fff9ee" stroke-width="0.05"/>` +
        `<rect x="-0.16" y="-0.16" width="0.32" height="0.32" rx="0.06" fill="none" stroke="#fff9ee" stroke-width="0.05"/>` +
        `<title>${p.name} — city</title></g>`
      );
    }
    for (const v of p.settlements) {
      const vt = v0[v];
      parts.push(
        `<g transform="translate(${vt.x} ${vt.y})" class="settle${glow}" data-v="${v}">` +
        `<path d="M-0.27 0.3 L-0.27 -0.04 L0 -0.3 L0.27 -0.04 L0.27 0.3 Z" ` +
        `fill="${p.color}" stroke="#fff9ee" stroke-width="0.05"><title>${p.name} — settlement</title></path></g>`
      );
    }
  }

  // --- highlight halos for legal spots (on top) ---
  for (const v of legalV) {
    const vt = v0[v];
    if (!vt) continue;
    parts.push(`<circle cx="${vt.x}" cy="${vt.y}" r="0.44" class="halo" data-v="${v}" style="--halo:${halo}"><title>Build here</title></circle>`);
  }

  // --- invisible click targets (vertices, edges) on top of everything ---
  if (view.onVertex) {
    for (const vt of v0) {
      parts.push(`<circle cx="${vt.x}" cy="${vt.y}" r="0.52" class="hit" data-v="${vt.id}"/>`);
    }
  }
  if (view.onEdge) {
    for (let e = 0; e < s.edges.length; e++) {
      const ed = s.edges[e];
      const a = v0[ed.a], b = v0[ed.b];
      parts.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" class="hit hit-line" data-edge="${e}"/>`);
    }
  }
  if (legalH.size) {
    parts.push(`<g class="robber-mode">`);
    for (const hi of legalH) parts.push(`<polygon points="${hexCorners(s.hexes[hi].r, s.hexes[hi].q).map((p) => `${p.x},${p.y}`).join(' ')}" class="hex-legal" data-hex="${hi}"/>`);
    parts.push(`</g>`);
  }

  parts.push('</svg>');
  container.innerHTML = parts.join('');
  container.style.aspectRatio = `${maxX - minX + 2 * pad} / ${maxY - minY + 2 * pad}`;

  // wire clicks
  const svg = container.firstChild;
  if (view.onHex) {
    svg.querySelectorAll('[data-hex]').forEach((el) =>
      el.addEventListener('click', () => view.onHex(Number(el.dataset.hex)))
    );
  }
  if (view.onVertex) {
    svg.querySelectorAll('.hit[data-v]').forEach((el) =>
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        view.onVertex(Number(el.dataset.v));
      })
    );
  }
  if (view.onEdge) {
    svg.querySelectorAll('.hit-line').forEach((el) =>
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        view.onEdge(Number(el.dataset.edge));
      })
    );
  }
}

// ---- reserves ------------------------------------------------------------------
export function renderReserves(el, player) {
  const items = RESOURCE_META.map((m) => {
    const n = player.resources[m.key] || 0;
    return (
      `<span class="res-tile ${n === 0 ? 'res-empty' : ''}" title="${m.label}">` +
      resourceIcon(m.key, 20) +
      `<b>${n}</b></span>`
    );
  });
  const knights = player.army || 0;
  const shield =
    `<span class="res-tile ${knights === 0 ? 'res-empty' : ''}" title="Knights (army)">` +
    `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 2 L20 6 V12 C20 17 16 20.5 12 22 C8 20.5 4 17 4 12 V6 Z" ` +
    `fill="#4a5568" stroke="#fff9ee" stroke-width="1.4"/><path d="M12 6 V18 M8 9 H16" stroke="#f7ecd9" stroke-width="1.6"/></svg>` +
    `<b>${knights}</b></span>`;
  el.innerHTML = items.join('') + shield;
}

// ---- dice --------------------------------------------------------------------
const PIPS = {
  1: [4], 2: [0, 8], 3: [0, 4, 8], 4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8],
};
function dieHTML(value, rolling) {
  let cells = '';
  for (let i = 0; i < 9; i++) {
    const row = Math.floor(i / 3) + 1, col = (i % 3) + 1;
    const on = value && PIPS[value].includes(i);
    cells += `<i class="pip ${on ? 'pip-on' : ''}" style="grid-row:${row};grid-column:${col}"></i>`;
  }
  return `<div class="die ${rolling ? 'die-rolling' : ''}" role="img" aria-label="die">${cells}</div>`;
}

// Tumble: a few quick random faces, then the real roll settles.
const ROLL_TICKS = 6;
const ROLL_TICK_MS = 85;
let diceSpinTimer = null;

export function spinDice(el, roll) {
  if (diceSpinTimer) { clearTimeout(diceSpinTimer); diceSpinTimer = null; }
  let ticks = 0;
  const step = () => {
    ticks += 1;
    if (ticks <= ROLL_TICKS) {
      el.innerHTML =
        dieHTML(1 + Math.floor(Math.random() * 6), true) +
        dieHTML(1 + Math.floor(Math.random() * 6), true);
      diceSpinTimer = setTimeout(step, ROLL_TICK_MS);
    } else {
      diceSpinTimer = null;
      setDice(el, roll);
    }
  };
  step();
}

export function setDice(el, roll) {
  if (diceSpinTimer) { clearTimeout(diceSpinTimer); diceSpinTimer = null; }
  el.innerHTML = roll
    ? dieHTML(roll[0], false) + dieHTML(roll[1], false)
    : '<span class="dice-idle" aria-label="no rolls yet">—</span>';
}

// ---- score (pure function of state — used by the win screen) -------------------
export function playerScore(state, player) {
  let sc = player.settlements.length + player.cities.length * 2;
  if (state.longestRoad.player === player.id) sc += 2;
  if (state.largestArmy.player === player.id) sc += 2;
  return sc;
}
