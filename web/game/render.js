// Crop of Catow — visual layer (stage 3, polished).
//
// Renders engine state as self-contained SVG (no external assets):
//   renderBoard(container, state, view?)  — the whole board (hexes, tokens,
//   ports, roads, settlements/cities, robber, hover highlights, click targets)
//   renderReserves(el, player)            — per-player resource-reserve strip
//   spinDice(el, [a,b]) / setDice(el)     — the dice with a short tumble spin
//
// Resource icons are inline SVG (see GLYPHS) so the game is fully offline.

import { DESERT, mulberry32 } from './maps.js';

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

// Escape untrusted strings (player names) before they land in markup.
export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

// Per-hex looks: a soft vertical gradient (light top-left -> dark bottom-right)
// plus a stroke. pasture = light green, forest = deep green, hills = brown/tan,
// mountains = grey, fields = golden, desert = sand.
const HEX_LOOK = {
  SHEEP: { light: '#d5e594', dark: '#a4c45f', stroke: '#7c9448' },
  WOOD: { light: '#7ba153', dark: '#4e7237', stroke: '#3c5a29' },
  BRICK: { light: '#d29b6e', dark: '#a76d41', stroke: '#8a4f2c' },
  PEANUTS: { light: '#f3d477', dark: '#d9a648', stroke: '#b8862e' },
  ORE: { light: '#c3c9d1', dark: '#8d95a0', stroke: '#6a727c' },
  [DESERT]: { light: '#f2e2b6', dark: '#dbc387', stroke: '#c9b077' },
};

// ---- resource glyphs (24x24 design box, reused on board + reserves) ---------
// Original vector icons — one per resource, also shipped as a <symbol> sprite
// (see spriteDefs) for the board and rendered standalone via resourceIcon().
// Board icons are bottom-weighted (art in roughly the lower 70% of the box) so
// they tuck neatly under the centered number chip; the desert cactus is the
// only full-height icon (deserts have no chip, it sits dead center).
const GLYPHS = {
  SHEEP: `
    <g stroke="#6b5b45" stroke-width="1.3">
      <path d="M5.5 14.5 C4.6 12.5 6.2 10.8 8.2 11 C8.6 8.9 11.2 8 13 9.2
               C15.2 8.3 17.4 9.5 17.2 11.6 C19 12.6 19 15.4 17.4 16
               C17 17.8 14.3 18.6 12.1 17.9 C10.3 18.8 7.4 17.9 6.9 16
               C6 15.8 5.3 15.2 5.5 14.5 Z" fill="#f7f2e3"/>
      <circle cx="18.8" cy="10.8" r="2.3" fill="#8a6f52" stroke="#5f4a35"/>
    </g>
    <rect x="7.4" y="17.5" width="2" height="4.5" rx="1" fill="#6b5b45"/>
    <rect x="13.6" y="17.5" width="2" height="4.5" rx="1" fill="#6b5b45"/>`,
  BRICK: `
    <g stroke="#7e3524" stroke-width="1.1">
      <rect x="3.4" y="14.5" width="8.6" height="5.8" rx="1.2" fill="#b5533c"/>
      <rect x="12.4" y="14.5" width="8.6" height="5.8" rx="1.2" fill="#c96f4a"/>
      <rect x="8" y="8" width="8.6" height="5.8" rx="1.2" fill="#c96f4a"/>
    </g>
    <path d="M5.6 17.4 h4 M14.6 17.4 h4 M10.2 10.9 h4" stroke="#8a3a28" stroke-width="1" fill="none"/>`,
  WOOD: `
    <g stroke="#5f3d1c" stroke-width="1.1">
      <rect x="3" y="9" width="18" height="5.4" rx="2.7" fill="#9c6b2f"/>
      <rect x="3" y="15.6" width="18" height="5.4" rx="2.7" fill="#8a5a2b"/>
    </g>
    <circle cx="18.4" cy="11.7" r="2" fill="#e0b87f"/><circle cx="18.4" cy="11.7" r="0.85" fill="#9c6b2f"/>
    <circle cx="5.6" cy="18.3" r="2" fill="#e0b87f"/><circle cx="5.6" cy="18.3" r="0.85" fill="#8a5a2b"/>`,
  PEANUTS: `
    <path d="M12 7.4 C15.2 7.4 17 9.4 17 11.8 C17 13.7 15.6 15 13.6 15.5
             C15.6 16 17 17.4 17 19.3 C17 21.4 14.9 22.8 12 22.8
             C9.1 22.8 7 21.4 7 19.3 C7 17.4 8.4 16 10.4 15.5
             C8.4 15 7 13.7 7 11.8 C7 9.4 8.8 7.4 12 7.4 Z"
          fill="#e8b04f" stroke="#9c6b21" stroke-width="1.4"/>
    <path d="M8.6 10.8 Q12 9.6 15.4 10.8 M8.6 20 Q12 21.2 15.4 20"
          stroke="#c88f35" stroke-width="1" fill="none"/>
    <ellipse cx="13.4" cy="11.8" rx="1.8" ry="2" fill="#f6d9a0"/>
    <ellipse cx="10.6" cy="19.2" rx="2" ry="2.3" fill="#f6d9a0"/>`,
  ORE: `
    <g stroke="#4e555e" stroke-width="1">
      <polygon points="4.8,20.5 8.6,9.5 12.6,20.5" fill="#8d959e"/>
      <polygon points="10.8,20.5 14.6,11.5 19.2,20.5" fill="#b6bdc6"/>
      <polygon points="13.8,14 16.8,7.5 19.8,14.5" fill="#9aa2ab"/>
    </g>
    <path d="M3.4 21 H20.6" stroke="#4e555e" stroke-width="1.4"/>`,
  [DESERT]: `
    <g stroke="#3e7a45" stroke-width="1">
      <rect x="9.2" y="4.4" width="5.6" height="16.8" rx="2.8" fill="#5f9e5c"/>
      <path d="M9.2 14.6 H7.4 C5.8 14.6 4.6 13.4 4.6 11.8 V9.6 C4.6 8.7 5.4 8 6.3 8
               C7.2 8 7.9 8.8 7.9 9.7 V11 C7.9 12.4 8.3 13.2 9.2 13.2 Z" fill="#5f9e5c"/>
      <path d="M14.8 11.4 H16.6 C18.2 11.4 19.4 10.2 19.4 8.6 V6.4 C19.4 5.5 18.6 4.8 17.7 4.8
               C16.8 4.8 16.1 5.6 16.1 6.5 V7.8 C16.1 9.2 15.7 10 14.8 10 Z" fill="#5f9e5c"/>
    </g>
    <ellipse cx="12" cy="21.4" rx="5.2" ry="1.5" fill="#e6d29b" stroke="#c9b077" stroke-width="1"/>`,
};

// A small standalone <svg> icon for one resource (reserve strips, panels).
export function resourceIcon(res, px = 20) {
  return (
    `<svg viewBox="0 0 24 24" width="${px}" height="${px}" class="res-icon" aria-label="${res}">` +
    (GLYPHS[res] || '') +
    '</svg>'
  );
}

function boardGlyph(res, cx, cy, scale, prefix) {
  // scale: board-units per 24px of glyph; rendered via the <symbol> sprite in <defs>
  const s = scale || 0.05;
  return (
    `<use href="#${prefix}-g-${res}" x="${(cx - 12 * s).toFixed(3)}" y="${(cy - 12 * s).toFixed(3)}" ` +
    `width="${(24 * s).toFixed(3)}" height="${(24 * s).toFixed(3)}" class="glyph" aria-hidden="true"/>`
  );
}

// Per-board <defs>: one linearGradient per resource + one <symbol> per resource
// icon (the sprite every hex's <use> points at) + the water gradient.
function boardDefs(prefix) {
  let d = '';
  for (const res of Object.keys(HEX_LOOK)) {
    const m = HEX_LOOK[res];
    d +=
      `<linearGradient id="${prefix}-fill-${res}" x1="0" y1="0" x2="0.35" y2="1">` +
      `<stop offset="0" stop-color="${m.light}"/><stop offset="1" stop-color="${m.dark}"/>` +
      `</linearGradient>`;
    d += `<symbol id="${prefix}-g-${res}" viewBox="0 0 24 24">${GLYPHS[res]}</symbol>`;
  }
  d +=
    `<linearGradient id="${prefix}-water" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="#7fb2bd"/><stop offset="1" stop-color="#4e8599"/>` +
    `</linearGradient>`;
  return d;
}

// Subtle per-hex texture: 3 tiny deterministic marks in the upper half of the
// hex (the lower half holds the icon + the robber), seeded by hex index so the
// board looks identical on every re-render.
function texMarks(res, index, cx, cy) {
  const rng = mulberry32((index + 7) * 0x9e3779b9);
  let out = '';
  for (let k = 0; k < 3; k++) {
    const a = ((180 + rng() * 180) * Math.PI) / 180; // upper half of the hex
    const rr = 0.42 + rng() * 0.28;
    const x = +(cx + Math.cos(a) * rr).toFixed(3);
    const y = +(cy + Math.sin(a) * rr).toFixed(3);
    switch (res) {
      case 'SHEEP': // grass tufts
        out += `<path d="M${x - 0.12} ${y + 0.1} l0.06 -0.2 M${x} ${y + 0.12} l0.04 -0.24 M${x + 0.1} ${y + 0.1} l0.05 -0.18" ` +
          `stroke="#6a8a3e" stroke-width="0.05" fill="none" opacity="0.5" stroke-linecap="round"/>`;
        break;
      case 'WOOD': // little pines
        out += `<path d="M${x} ${y - 0.16} L${x + 0.12} ${y + 0.1} L${x - 0.12} ${y + 0.1} Z" fill="#39521f" opacity="0.5"/>` +
          `<rect x="${x - 0.03}" y="${y + 0.1}" width="0.06" height="0.08" fill="#5a3a1c" opacity="0.5"/>`;
        break;
      case 'BRICK': // hill zigzags
        out += `<path d="M${x - 0.16} ${y + 0.06} L${x - 0.05} ${y - 0.09} L${x + 0.05} ${y + 0.04} L${x + 0.16} ${y - 0.09}" ` +
          `stroke="#7c4526" stroke-width="0.05" fill="none" opacity="0.45" stroke-linecap="round"/>`;
        break;
      case 'PEANUTS': // field rows
        out += `<path d="M${x - 0.14} ${y - 0.05} h0.28 M${x - 0.14} ${y + 0.08} h0.28" ` +
          `stroke="#b07f2e" stroke-width="0.06" fill="none" opacity="0.5" stroke-linecap="round"/>`;
        break;
      case 'ORE': // rock sparkles
        out += `<path d="M${x} ${y - 0.11} L${x + 0.04} ${y - 0.04} L${x + 0.11} ${y} L${x + 0.04} ${y + 0.04} ` +
          `L${x} ${y + 0.11} L${x - 0.04} ${y + 0.04} L${x - 0.11} ${y} L${x - 0.04} ${y - 0.04} Z" ` +
          `fill="#5a626c" opacity="0.5"/>`;
        break;
      default: // sand dots
        out += `<circle cx="${x}" cy="${y}" r="0.035" fill="#b89a5e" opacity="0.6"/>` +
          `<circle cx="${x + 0.12}" cy="${y + 0.07}" r="0.025" fill="#b89a5e" opacity="0.5"/>`;
    }
  }
  return out;
}

// Gentle waves in the water margin (fixed corner/mid-edge spots).
function waves(x0, y0, w, h, cx, cy) {
  const wave = (x, y) =>
    `<path d="M${(x - 0.55).toFixed(2)} ${y.toFixed(2)} q0.28 -0.22 0.55 0 q0.28 0.22 0.55 0" ` +
    `fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="0.07" stroke-linecap="round"/>`;
  return [
    [x0 + 0.8, y0 + 0.7], [x0 + w - 0.8, y0 + 0.7],
    [x0 + 0.8, y0 + h - 0.7], [x0 + w - 0.8, y0 + h - 0.7],
    [cx, y0 + 0.7], [cx, y0 + h - 0.7],
    [x0 + 0.7, cy], [x0 + w - 0.7, cy],
  ].map(([x, y]) => wave(x, y)).join('');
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
  const pad = 1.9; // water margin around the hex island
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

  // per-container id prefix so gradient/symbol ids don't clash between the
  // live board and the setup-screen preview
  const prefix = 'cg-' + (container.id || 'b');

  const parts = [];
  parts.push(`<svg class="catow-board" viewBox="${vb}" role="img" aria-label="Catow board"><defs>${boardDefs(prefix)}</defs>`);

  // --- water + deck (a rounded "board mat" under the hex island) ---
  const x0 = minX - pad, y0 = minY - pad, bw = maxX - minX + 2 * pad, bh = maxY - minY + 2 * pad;
  parts.push(
    `<rect x="${x0}" y="${y0}" width="${bw}" height="${bh}" rx="1.05" fill="#f3e3c8" stroke="#d8bd8d" stroke-width="0.14"/>` +
    `<rect x="${x0 + 0.24}" y="${y0 + 0.24}" width="${bw - 0.48}" height="${bh - 0.48}" rx="0.8" ` +
    `fill="url(#${prefix}-water)"/>` +
    waves(x0, y0, bw, bh, boardCx, boardCy)
  );

  // per-hex clip paths (texture marks + icons stay inside their tile)
  let clips = '';
  for (const h of s.hexes) {
    const cp = hexCorners(h.r, h.q).map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join(' ');
    clips += `<clipPath id="${prefix}-c${h.index}"><polygon points="${cp}"/></clipPath>`;
  }
  parts.push(`<defs>${clips}</defs>`);

  // --- hexes ---
  for (const h of s.hexes) {
    const pts = hexCorners(h.r, h.q).map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join(' ');
    const c = hexCenter(h.r, h.q);
    const isDesert = !h.resource || h.resource === DESERT;
    const look = HEX_LOOK[h.resource] || HEX_LOOK[DESERT];
    const isRobber = s.robberHex === h.index;
    const clickable = !!view.onHex;
    let label = `${h.resource || 'desert'}` + (h.number ? ` (rolls ${h.number})` : '');
    for (const pt of h.ports) {
      label += `; ${pt.kind === 'any' ? '3:1 any' : `2:1 ${pt.resource.toLowerCase()}`} port`;
    }
    parts.push(
      `<polygon points="${pts}" fill="url(#${prefix}-fill-${isDesert ? DESERT : h.resource})" stroke="${look.stroke}" stroke-width="0.07" ` +
      `class="hex ${isRobber ? 'hex-robber' : ''} ${clickable ? 'hex-click' : ''}" data-hex="${h.index}">` +
      `<title>${label}</title></polygon>`
    );
    // number token: round ivory chip, dead-center in the hex
    // (6 and 8 get red numerals + a red ring, like the classic game)
    if (h.number) {
      const hot = h.number === 6 || h.number === 8;
      parts.push(
        `<circle cx="${c.x}" cy="${c.y}" r="0.42" fill="${hot ? '#f6e7cf' : '#fffdf4'}" ` +
        `stroke="${hot ? '#c0392b' : '#8a6a45'}" stroke-width="0.06"/>` +
        `<text x="${c.x}" y="${c.y}" class="numtok ${hot ? 'numtok-hot' : ''}">${h.number}</text>`
      );
    }
    // texture + resource icon, clipped to the tile so nothing bleeds past its
    // edges (icon sits below the chip on numbered hexes, centered on deserts)
    const gy = h.number ? c.y + 0.57 : c.y;
    parts.push(
      `<g clip-path="url(#${prefix}-c${h.index})">` +
      texMarks(isDesert ? DESERT : h.resource, h.index, c.x, c.y) +
      boardGlyph(isDesert ? DESERT : h.resource, c.x, gy, h.number ? 0.034 : 0.055, prefix) +
      `</g>`
    );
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
        // 2:1 ports carry the resource's own icon inside the circle; the 3:1
        // "any" ports get a neutral diamond. The ratio label sits BELOW the
        // circle (class port-label-out) so it doesn't fight the icon.
        const inner = any
          ? `<circle cx="${px}" cy="${py}" r="0.3" fill="${BRAND.panel}" stroke="${BRAND.tan}" stroke-width="0.07"/>` +
            `<path d="M${px} ${py - 0.16} L${px + 0.16} ${py} L${px} ${py + 0.16} L${px - 0.16} ${py} Z" ` +
            `fill="${BRAND.tan}" stroke="#fff9ee" stroke-width="0.04"/>`
          : `<circle cx="${px}" cy="${py}" r="0.3" fill="#c9a05a" stroke="#fff9ee" stroke-width="0.07"/>` +
            boardGlyph(pt.resource, px, py, 0.016, prefix);
        parts.push(
          `<g class="port">${inner}` +
          `<title>${any ? '3:1 any-resource port' : `2:1 ${pt.resource.toLowerCase()} port`}</title>` +
          `<text x="${px}" y="${py + 0.52}" class="port-label-out">${any ? '3:1' : '2:1'}</text></g>`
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
        `<title>${esc(p.name)} — city</title></g>`
      );
    }
    for (const v of p.settlements) {
      const vt = v0[v];
      parts.push(
        `<g transform="translate(${vt.x} ${vt.y})" class="settle${glow}" data-v="${v}">` +
        `<path d="M-0.27 0.3 L-0.27 -0.04 L0 -0.3 L0.27 -0.04 L0.27 0.3 Z" ` +
        `fill="${p.color}" stroke="#fff9ee" stroke-width="0.05"><title>${esc(p.name)} — settlement</title></path></g>`
      );
    }
  }

  // --- highlight halos for legal spots (on top) ---
  for (const v of legalV) {
    const vt = v0[v];
    if (!vt) continue;
    parts.push(`<circle cx="${vt.x}" cy="${vt.y}" r="0.44" class="halo" data-v="${v}" style="--halo:${halo}"><title>Build here</title></circle>`);
  }
  // legal road edges get their own halo whether or not a road is already there
  for (const e of legalE) {
    const ed = s.edges[e];
    if (!ed) continue;
    const a = v0[ed.a], b = v0[ed.b];
    if (!a || !b) continue;
    parts.push(
      `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" class="edge-halo" data-edge="${e}" style="--halo:${halo}">` +
      `<title>Build road here</title></line>`
    );
  }

  // --- invisible click targets (vertices, edges) on top of everything ---
  // Hit priority: road hit-lines run straight through the center of every
  // vertex circle, so whichever is drawn LAST wins the overlap. During the
  // SETTLEMENT piece of the draft, vertices must win (a click in the middle
  // of a corner's circle places the settlement); for road pieces and normal
  // play, edges win (a click near a vertex builds the road).
  const vertexHits = [];
  if (view.onVertex)
    for (const vt of v0)
      vertexHits.push(`<circle cx="${vt.x}" cy="${vt.y}" r="0.52" class="hit" data-v="${vt.id}"/>`);
  const edgeHits = [];
  if (view.onEdge)
    for (let e = 0; e < s.edges.length; e++) {
      const ed = s.edges[e];
      const a = v0[ed.a], b = v0[ed.b];
      edgeHits.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" class="hit hit-line" data-edge="${e}"/>`);
    }
  const settlePiece = s.placement && s.placement.piece === 'settlement';
  if (settlePiece) parts.push(...edgeHits, ...vertexHits);
  else parts.push(...vertexHits, ...edgeHits);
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

// ---- dev cards -----------------------------------------------------------------
// The four dev-card types (engine DEV_CARDS) with UI copy.
export const DEV_CARD_META = {
  knight: { label: 'Knight', desc: 'Army +1, may move the robber' },
  roadBuilder: { label: 'Road builder', desc: 'Place a free road' },
  yearOfPlenty: { label: 'Year of Plenty', desc: '+2 of any resource' },
  vp: { label: 'Victory point', desc: '+1 hidden point' },
};

// Small standalone <svg> icons for the dev-card chips (no sprite needed —
// the hand strips render outside the board SVG).
export function devCardIcon(card, px = 18) {
  const box = `<svg viewBox="0 0 24 24" width="${px}" height="${px}" aria-hidden="true">`;
  switch (card) {
    case 'knight':
      return (
        box +
        `<path d="M12 2 L20 6 V12 C20 17 16 20.5 12 22 C8 20.5 4 17 4 12 V6 Z" ` +
        `fill="#4a5568" stroke="#fff9ee" stroke-width="1.4"/><path d="M12 6 V18 M8 9 H16" stroke="#f7ecd9" stroke-width="1.6"/></svg>`
      );
    case 'roadBuilder':
      return (
        box +
        `<rect x="4" y="4" width="16" height="16" rx="2" fill="#5b6068" stroke="#f7ecd9" stroke-width="1.2"/>` +
        `<path d="M12 5 V19" stroke="#f7ecd9" stroke-width="1.6" stroke-dasharray="2.6 2.2" fill="none"/></svg>`
      );
    case 'yearOfPlenty':
      return box + GLYPHS.PEANUTS + '<text x="17.5" y="6.5" font-size="6" font-weight="700" fill="#7a4b1d">+2</text></svg>';
    case 'vp':
      return (
        box +
        `<path d="M12 3 L14.6 9.4 L21 9.8 L15.9 14 L17.5 20.4 L12 16.8 L6.5 20.4 L8.1 14 L3 9.8 L9.4 9.4 Z" ` +
        `fill="#e8b04f" stroke="#9c6b21" stroke-width="1.3"/></svg>`
      );
    default:
      return box + '</svg>';
  }
}

// The player's hidden dev-card hand, grouped by type: one chip per type held,
// with a count when you hold more than one. Clicks are wired by ui.js
// (chips are <button class="dev-chip" data-devcard="...">).
export function renderDevHand(el, player) {
  const cards = player.devCards || [];
  if (!cards.length) {
    el.innerHTML =
      '<p class="mod-note dev-empty">No dev cards yet — buy one for 1 sheep + 1 ore + 1 peanut.</p>';
    return;
  }
  const counts = {};
  for (const c of cards) counts[c] = (counts[c] || 0) + 1;
  el.innerHTML = Object.keys(DEV_CARD_META)
    .filter((c) => counts[c])
    .map((c) => {
      const m = DEV_CARD_META[c];
      return (
        `<button class="dev-chip" data-devcard="${c}" type="button" title="${m.desc}">` +
        devCardIcon(c, 18) +
        `<span>${m.label}</span>` +
        (counts[c] > 1 ? `<b>×${counts[c]}</b>` : '') +
        `</button>`
      );
    })
    .join('');
}

// ---- score (pure function of state — used by the win screen) -------------------
// Matches the engine: settlements(1) + cities(2) + hidden VP cards(1 each),
// +2 longest road, +2 largest army when this player holds the max.
export function playerScore(state, player) {
  let sc = player.settlements.length + player.cities.length * 2 + (player.vpCards || 0);
  if (state.longestRoad.player === player.id) sc += 2;
  if (state.largestArmy.player === player.id) sc += 2;
  return sc;
}
