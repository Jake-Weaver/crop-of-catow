// Crop of Catow — controller (stage 3).
//
// Wires setup (players + bots + map + mods), the local game loop via a
// *session* (session.js — stage 4 swaps in a netSession), the action bar,
// and the win screen. The UI only talks to `session` + engine state (no
// direct Game access), so a networked session is a drop-in.

import { Game, BUILD_COSTS } from './engine.js';
import { ARCHETYPES } from './maps.js';
import {
  getMods, mergeMods, DEFAULT_MODS, PRESETS, listPresets,
  DEFAULT_TIMERS, clampTimers,
} from './mods.js';
import { listPersonalities, PERSONALITIES, LEVELS } from './bots.js';
import { localSession } from './session.js';
import { netSession } from './net.js';
import {
  renderBoard, renderReserves, spinDice, setDice, playerScore,
  RESOURCE_META, resourceIcon,
} from './render.js';
import { initGate, HOST_UNLOCK } from './gate.js';

// ---- config ------------------------------------------------------------------
const PLAYER_COLORS = ['#e0392b', '#2b6ce0', '#3aa03a', '#e0b42b'];
const MAX_PLAYERS = 4;

// Fallback descriptions for maps that don't ship their own — the picker itself
// is data-driven from maps.js's ARCHETYPES, so a new map shows up on its own
// (and can carry its own description via a `desc`/`description` field).
const MAP_DESC = {
  standard: 'The classic 19-hex island — four ports (two 3:1, two 2:1). Balanced play.',
  'long-coast': 'Five ports (two 3:1, three 2:1) and a longer coastline — cheap trading rewards coast builders.',
  'desert-heavy': 'Two or three deserts and only three ports — a dry, tight island.',
};

// "peanutBoom" -> "Peanut boom", "long-coast" -> "Long coast".
function prettifyKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

// ---- module state -------------------------------------------------------------
let config = {
  players: [{ name: 'You' }],
  bots: [{ name: 'Bot 1', personality: 'balanced', level: 'medium' }],
  map: 'standard',
  mods: { ...DEFAULT_MODS, startResources: { ...DEFAULT_MODS.startResources } },
  seed: 1,
  timers: { ...DEFAULT_TIMERS }, // {turn, placement} seconds, 0 = off
};
let session = null;
let state = null;          // current engine state
let mode = null;           // null | 'build' | 'robber'
let buildKind = null;      // 'settlement' | 'city' | 'road'
let lastRollKey = '';
let unsub = null;
let netFallback = false;   // true when online play fell back to a local game
let fallbackTimer = null;  // the ~5s "server didn't answer" watchdog
let shareBuilt = false;    // the "share this link" box is in the DOM
// Turn / placement countdown UI: an active deadline (epoch ms, or null) and
// the 500ms tick that repaints #timer; the session auto-plays on expiry.
let timerDeadline = null;
let timerTick = null;
let pausedUI = false;      // true while a {type:'pause'} is in effect
// The code the gate last unlocked with (from ?c=, storage, or the paste
// form). Online Start/Play-again joins with it; cleared after a game ends
// so "play again" opens a fresh room.
let gateCode = null;
// How the game on the stats screen ended: 'winner' (natural end) or
// 'abandon' (host ended it mid-game). Decides where "Back to lobby" goes.
let endKind = null;

// The gate can unlock in host mode (no share code). Map its sentinel to null so
// netSession() creates a fresh room (we become the host) instead of joining.
function gateResultToCode(code) {
  return code === HOST_UNLOCK ? null : code;
}

// Session mode: `?local=1` (or the `?play=1` dev shortcut) plays entirely in
// the browser (localSession, no server); anything else is the networked
// netSession — a friend's link carries `?c=<CODE>`.
const params = new URLSearchParams(location.search);
const LOCAL_MODE = params.get('local') === '1' || params.get('play') === '1';

// A name input that came in empty (online mode) gets a random fun name.
const FUN_NAMES = ['Cocoa', 'Biscuit', 'Waffles', 'Nutmeg', 'Hazel', 'Milo', 'Clover', 'Chestnut', 'Pecan', 'Sunny', 'Dutch', 'Bramble'];
function randomName() {
  return FUN_NAMES[Math.floor(Math.random() * FUN_NAMES.length)];
}
const GATE_REASONS = {
  'no-such-room': "That code doesn't match any open game — check with your host.",
  'room-full': 'That game is full (4 players max).',
  'room-over': 'That game is already over.',
  'not-host': 'Only the host can do that.',
  abandon: 'The game was ended by the host.',
};

// ---- tiny DOM helpers ----------------------------------------------------------
const $ = (sel) => document.querySelector(sel);
function el(tag, cls, html) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
}
function show(screenId) {
  for (const id of ['setup', 'game', 'win']) $('#' + id).hidden = id !== screenId;
}
let toastTimer = null;
function toast(msg, kind) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('toast-error');
  if (kind === 'error') t.classList.add('toast-error');
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---- rules helpers (pure over state — same for a net session) ------------------
function afford(res, cost) {
  for (const k of Object.keys(cost)) if ((res[k] || 0) < cost[k]) return false;
  return true;
}
function vertexOccupants(s, v) {
  return s.players.reduce(
    (n, p) => n + (p.settlements.includes(v) ? 1 : 0) + (p.cities.includes(v) ? 1 : 0), 0
  );
}
function vertexFreeForSettlement(s, v) {
  if (vertexOccupants(s, v) >= 2) return false;
  const adj = s.vertexAdj[v] || [];
  return !adj.some((u) => s.players.some((q) => q.settlements.includes(u) || q.cities.includes(u)));
}
// ---- opening-placement legality (mirrors the engine's checks, so the same
// corners/edges glow for the human as are legal server-side) -------------------
function placementSettlementLegal(s, v) {
  if (!vertexFreeForSettlement(s, v)) return false;
  // interior corners (3+ touching hexes) never get an opening settlement.
  return s.vertices[v].hexes.length <= 2;
}
function placementRoadLegal(s, me, e) {
  const ed = s.edges[e];
  if (s.players.some((q) => q.roads.includes(e))) return false; // already owned
  return (
    me.settlements.includes(ed.a) || me.cities.includes(ed.a) ||
    me.settlements.includes(ed.b) || me.cities.includes(ed.b)
  );
}
function legalSpots(s, me) {
  const out = { vertices: new Set(), edges: new Set() };
  if (!afford(me.resources, BUILD_COSTS.settlement)) return out;
  for (let v = 0; v < s.vertices.length; v++) if (vertexFreeForSettlement(s, v)) out.vertices.add(v);
  if (afford(me.resources, BUILD_COSTS.road)) {
    for (let e = 0; e < s.edges.length; e++) {
      const ed = s.edges[e];
      if (me.roads.includes(e)) continue;
      const owned =
        me.settlements.includes(ed.a) || me.cities.includes(ed.a) ||
        me.settlements.includes(ed.b) || me.cities.includes(ed.b);
      if (owned) out.edges.add(e);
    }
  }
  return out;
}
function meOf(s) {
  return s.players[s.turn];
}
function isMyTurn() {
  return state && meOf(state).id === session.you;
}
function controlsPort(s, p, pred) {
  for (const h of s.hexes) {
    if (!h.ports.some(pred)) continue;
    const onIt = s.hexVertices[h.index].some((v) => p.settlements.includes(v) || p.cities.includes(v));
    if (onIt) return true;
  }
  return false;
}

// ---- setup screen ----------------------------------------------------------------
function buildSetup() {
  const playersBox = $('#players-box');
  const botsBox = $('#bots-box');
  playersBox.innerHTML = '';
  botsBox.innerHTML = '';

  config.players.forEach((p, i) => {
    const row = el('div', 'setup-row');
    const dot = el('span', 'color-dot', null);
    dot.style.background = PLAYER_COLORS[i % PLAYER_COLORS.length];
    const name = el('input', 'input name-input');
    name.value = p.name || '';
    name.placeholder = 'Player ' + (i + 1);
    name.maxLength = 18;
    name.addEventListener('input', () => (p.name = name.value.trim()));
    row.append(dot, name);
    if (i > 0) {
      const rm = el('button', 'icon-btn', '✕');
      rm.title = 'Remove player';
      rm.addEventListener('click', () => {
        config.players.splice(i, 1);
        buildSetup();
      });
      row.append(rm);
    }
    playersBox.append(row);
  });

  config.bots.forEach((b, i) => {
    const row = el('div', 'setup-row');
    const name = el('input', 'input name-input');
    name.value = b.name || '';
    name.placeholder = 'Bot ' + (i + 1);
    name.maxLength = 18;
    name.addEventListener('input', () => (b.name = name.value.trim()));
    const pers = el('select', 'select');
    for (const key of listPersonalities()) {
      const o = el('option', null, PERSONALITIES[key]);
      o.value = key;
      pers.append(o);
    }
    pers.value = b.personality;
    pers.title = PERSONALITIES[b.personality];
    pers.addEventListener('change', () => (b.personality = pers.value));
    const lvl = el('select', 'select');
    for (const L of LEVELS) {
      const o = el('option', null, L);
      o.value = L;
      lvl.append(o);
    }
    lvl.value = b.level;
    lvl.addEventListener('change', () => (b.level = lvl.value));
    row.append(name, pers, lvl);
    const rm = el('button', 'icon-btn', '✕');
    rm.title = 'Remove bot';
    rm.addEventListener('click', () => {
      config.bots.splice(i, 1);
      buildSetup();
    });
    row.append(rm);
    botsBox.append(row);
  });

  // add buttons (cap total at 4)
  const addH = $('#add-human');
  addH.disabled = config.players.length + config.bots.length >= MAX_PLAYERS;
  const addB = $('#add-bot');
  addB.disabled = config.players.length + config.bots.length >= MAX_PLAYERS;
}

// The map list is data-driven: ARCHETYPES (maps.js) is the single source of
// truth. Entries may be plain ids ("long-coast") or objects
// ({id|key|name, desc|description, label?}) — both render, and a map added
// upstream appears here with no change to this file.
function buildMapCards() {
  const box = $('#map-cards');
  box.innerHTML = '';
  for (const m of ARCHETYPES) {
    const isObj = m && typeof m === 'object';
    const id = isObj ? m.id || m.key || m.name : m;
    if (!id) continue;
    const label = (isObj && m.label) || prettifyKey(id);
    const desc = (isObj && (m.desc || m.description)) || MAP_DESC[id] ||
      `The ${prettifyKey(id)} island — its hexes and ports are reshuffled by the board seed.`;
    const card = el('div', 'map-card' + (config.map === id ? ' selected' : ''));
    card.innerHTML = `<b>${label}</b><small>${desc}</small>`;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-pressed', String(config.map === id));
    card.tabIndex = 0;
    const pick = () => {
      if (config.map === id) return;
      config.map = id;
      buildMapCards();
      updatePreview();
    };
    card.addEventListener('click', pick);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
    });
    box.append(card);
  }
}

function buildModPanel() {
  const box = $('#mod-panel');
  const m = config.mods;
  box.innerHTML = `
    <div class="preset-row" id="preset-row"></div>
    <div class="mod-grid">
      <label>Trade ratio <input id="m-tradeRatio" type="number" min="1" max="6" value="${m.tradeRatio}"></label>
      <label>Target score <input id="m-targetScore" type="number" min="1" max="30" value="${m.targetScore}"></label>
      <label>Robber luck <span class="mod-note">0–1</span>
        <input id="m-robberLuck" type="range" min="0" max="1" step="0.05" value="${m.robberLuck}">
        <b id="m-robberLuck-val">${m.robberLuck}</b></label>
      <label class="check"><input id="m-extraPeanuts" type="checkbox" ${m.extraPeanuts ? 'checked' : ''}> +3 peanuts to everyone's start</label>
      <div class="start-res">
        <span class="mod-note">Start resources</span>
        ${RESOURCE_META.map((r) =>
          `<span title="${r.label}">${resourceIcon(r.key, 16)}<input id="m-start-${r.key}" type="number" min="0" max="7" value="${(m.startResources[r.key] || 0)}"></span>`
        ).join('')}
      </div>
      <div class="timer-row">
        <span class="mod-note">Turn timers (0 = off, max 600s)</span>
        <label>Turn limit <input id="m-turnLimit" type="number" min="0" max="600" value="${config.timers.turn}"></label>
        <label>Placement limit <input id="m-placementLimit" type="number" min="0" max="600" value="${config.timers.placement}"></label>
      </div>
      <div class="seed-row">
        <label>Board seed <input id="m-seed" type="number" min="1" max="999999" value="${config.seed}"></label>
        <button id="m-reshuffle" class="btn">Reshuffle board</button>
      </div>
      <div class="saved-row">
        <input id="preset-name" class="input" placeholder="Preset name" maxlength="24">
        <button id="preset-save" class="btn">Save preset</button>
        <div id="saved-presets" class="saved-list"></div>
      </div>
    </div>`;

  const apply = (silent) => {
    const next = mergeMods({
      tradeRatio: Number(box.querySelector('#m-tradeRatio').value),
      targetScore: Number(box.querySelector('#m-targetScore').value),
      robberLuck: Number(box.querySelector('#m-robberLuck').value),
      extraPeanuts: box.querySelector('#m-extraPeanuts').checked,
      startResources: Object.fromEntries(
        RESOURCE_META.map((r) => [r.key, Number(box.querySelector('#m-start-' + r.key).value)])
      ),
    });
    config.mods = next;
    config.timers = clampTimers({
      turn: Number(box.querySelector('#m-turnLimit').value),
      placement: Number(box.querySelector('#m-placementLimit').value),
    });
    box.querySelector('#m-robberLuck-val').textContent = next.robberLuck;
    if (!silent) updatePreview();
  };
  box.querySelectorAll('input').forEach((i) => i.addEventListener('input', () => apply()));

  // preset buttons — data-driven from mods.js: listPresets() is the source of
  // truth, so a preset added upstream shows up here with no UI change. A
  // preset object may carry `label`/`desc` fields to override the name derived
  // from its key; anything else is treated as raw mod values (mergeMods
  // ignores unknown fields).
  const pr = box.querySelector('#preset-row');
  const addPreset = (key, mods) => {
    const presetMods = (mods && typeof mods === 'object') ? mods : {};
    const label = (typeof presetMods.label === 'string' && presetMods.label) || prettifyKey(key);
    const desc = typeof presetMods.desc === 'string' ? ' (' + presetMods.desc + ')' : '';
    const b = el('button', 'btn preset-btn' + (currentPresetName() === key ? ' active' : ''), label + desc);
    b.title = desc ? presetMods.desc : 'Load this mod set';
    b.addEventListener('click', () => {
      config.mods = mergeMods(presetMods);
      buildModPanel();
      updatePreview();
    });
    pr.append(b);
  };
  addPreset('classic', { ...DEFAULT_MODS });
  for (const key of listPresets()) addPreset(key, PRESETS[key]);

  box.querySelector('#m-reshuffle').addEventListener('click', () => {
    config.seed = 1 + Math.floor(Math.random() * 999999);
    buildModPanel();
    updatePreview();
  });
  box.querySelector('#m-seed').addEventListener('change', (e) => {
    config.seed = Math.max(1, Number(e.target.value) || 1);
    updatePreview();
  });

  // saved presets (localStorage)
  const saved = readSavedPresets();
  const list = box.querySelector('#saved-presets');
  for (const name of Object.keys(saved)) {
    const row = el('div', 'saved-item');
    row.innerHTML = `<b>${name}</b><button class="btn">Load</button><button class="icon-btn" title="Delete">✕</button>`;
    row.querySelectorAll('button')[0].addEventListener('click', () => {
      config.mods = mergeMods(saved[name]);
      buildModPanel();
      updatePreview();
    });
    row.querySelectorAll('button')[1].addEventListener('click', () => {
      delete saved[name];
      writeSavedPresets(saved);
      buildModPanel();
    });
    list.append(row);
  }
  box.querySelector('#preset-save').addEventListener('click', () => {
    const name = box.querySelector('#preset-name').value.trim();
    if (!name) return toast('Name your preset first');
    const saved2 = readSavedPresets();
    saved2[name] = config.mods;
    writeSavedPresets(saved2);
    buildModPanel();
    toast('Preset "' + name + '" saved');
  });
}

function currentPresetName() {
  const m = config.mods;
  for (const [key, p] of Object.entries(PRESETS)) {
    const q = mergeMods(p);
    if (sameMods(q, m)) return key;
  }
  if (sameMods(mergeMods(DEFAULT_MODS), m)) return 'classic';
  return null;
}
function sameMods(a, b) {
  const ka = JSON.stringify(a.startResources), kb = JSON.stringify(b.startResources);
  return (
    ka === kb && a.tradeRatio === b.tradeRatio && a.targetScore === b.targetScore &&
    a.robberLuck === b.robberLuck && a.extraPeanuts === b.extraPeanuts
  );
}
const LS_KEY = 'catow-preset-saves';
function readSavedPresets() {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) || '{}');
  } catch (e) {
    return {};
  }
}
function writeSavedPresets(o) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(o));
  } catch (e) {
    /* private mode */
  }
}

// live board preview (same seed + map the real game will use; mods don't change the board)
function updatePreview() {
  const g = new Game({ seed: config.seed, archetype: config.map, mods: config.mods });
  g.start();
  for (const p of g.state.players) {
    p.settlements = [];
    p.cities = [];
    p.roads = [];
  }
  renderBoard($('#board-preview'), g.state, {});
}

// ---- start ----------------------------------------------------------------------
function startGame(sameSeed) {
  if (session) session.destroy();
  if (unsub) unsub();
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  mode = null;
  buildKind = null;
  lastRollKey = '';
  shareBuilt = false;
  netFallback = false;
  endKind = null;
  $('#game-mods').textContent = '';
  const winStats = $('#win-stats');
  if (winStats) { winStats.innerHTML = ''; winStats.hidden = true; }

  const players = config.players.map((p, i) => ({
    name: p.name || 'Player ' + (i + 1),
    color: PLAYER_COLORS[i % PLAYER_COLORS.length],
  }));
  // v1: at least one human (you); local mode also wants at least one bot
  if (!players.length) return toast('Add yourself first');
  if (LOCAL_MODE && !config.bots.length) return toast('Add at least one bot');

  const bots = config.bots.map((b) => ({
    name: b.name || 'Bot',
    personality: b.personality,
    level: b.level,
  }));
  const seed = sameSeed ? config.seed : 1 + Math.floor(Math.random() * 999999);

  // Reset the countdown + pause UI for the fresh game.
  stopTimerTick();
  timerDeadline = null;
  updateTimerEl(null);
  pausedUI = false;
  $('#pause-banner').hidden = true;
  setPauseBtnLabel();
  if (LOCAL_MODE) {
    session = localSession({ players, bots, map: config.map, mods: config.mods, seed, timers: config.timers });
  } else {
    const name = (players[0].name || '').trim() || randomName();
    session = netSession({
      code: gateCode || null,
      name,
      color: players[0].color,
      bots,
      map: config.map,
      mods: config.mods, // engine clamps via getMods — bad panel values can't crash
      seed,
      timers: config.timers, // host: fixed at create; server clamps both values
    });
    // Resilience: if the server doesn't answer within ~5s, fall back to a
    // local game so the screen is never blank.
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (netFallback || session.destroyed || session.code) return;
      if (unsub) unsub();
      session.destroy();
      netFallback = true;
      toast('online unavailable — playing locally');
      session = localSession({ players, bots, map: config.map, mods: config.mods, seed, timers: config.timers });
      unsub = session.on(onMessage);
      updateGameControls();
    }, 5000);
  }
  // The first {type:'state'} message (localSession re-emits on subscribe;
  // netSession emits the room's state) drives everything — the UI never
  // touches the Game directly, so both sessions are interchangeable.
  unsub = session.on(onMessage);
  updateGameControls();
  show('game');
}

// ---- game screen ------------------------------------------------------------------
function onMessage(msg) {
  if (msg.type === 'state') {
    const prevKey = lastRollKey;
    state = msg.state;
    if (!$('#game-mods').textContent) {
      const m = state.mods;
      $('#game-mods').textContent =
        `map ${state.archetype} · ${m.tradeRatio}:1 trades · win at ${m.targetScore}` +
        (m.robberLuck ? ` · robber luck ${Math.round(m.robberLuck * 100)}%` : '') +
        (m.extraPeanuts ? ' · +peanuts' : '');
    }
    const key = state.turnCount + '-' + (state.lastRoll ? state.lastRoll.join('') : '');
    lastRollKey = key;
    renderGame();
    if (key !== prevKey && state.lastRoll) spinDice($('#dice'), state.lastRoll);
    else setDice($('#dice'), state.lastRoll);
  } else if (msg.type === 'end') {
    gateCode = null; // this room is finished — "play again" opens a fresh one
    endKind = 'winner';
    stopTimerTick();
    timerDeadline = null;
    updateTimerEl(null);
    pausedUI = false;
    $('#pause-banner').hidden = true;
    renderWin();
  } else if (msg.type === 'timer') {
    // Countdown for the active human step (until = epoch ms, null = clear).
    timerDeadline = msg.until || null;
    if (timerDeadline) startTimerTick();
    else {
      stopTimerTick();
      updateTimerEl(null);
    }
  } else if (msg.type === 'pause') {
    pausedUI = true;
    $('#pause-banner').hidden = false;
    stopTimerTick();
    updateTimerEl(null);
    setPauseBtnLabel();
  } else if (msg.type === 'resume') {
    pausedUI = false;
    $('#pause-banner').hidden = true;
    setPauseBtnLabel();
    // The next {type:'timer'} message re-arms the visible countdown.
  } else if (msg.type === 'abandon') {
    // The room is over for everyone. If a game was under way (state with
    // stats exists), land on the stats screen first — its "Back to lobby"
    // button then takes the same seam the old code took here (local: drop
    // the session to setup; online: re-lock the gate).
    stopTimerTick();
    timerDeadline = null;
    updateTimerEl(null);
    gateCode = null;
    pausedUI = false;
    $('#pause-banner').hidden = true;
    endKind = 'abandon';
    if (state && state.stats) renderWin();
    else backToLobby();
    updateGameControls();
  } else if (msg.type === 'error') {
    // A join that the server refused: keep the gate up and say why.
    if (!LOCAL_MODE && !netFallback && GATE_REASONS[msg.error]) {
      relockGate(msg.error);
      return;
    }
    toast(msg.error, 'error');
  }
  if (msg.type === 'state' && session && session.host && session.code && !netFallback) {
    ensureShareBox();
  }
}

function renderGame() {
  if (!state) return;
  const s = state;
  const me = s.players.find((p) => p.id === session.you);
  const turn = meOf(s);
  const mine = isMyTurn();

  // turn banner
  const banner = $('#turn-banner');
  if (s.winner) {
    banner.innerHTML = 'Game over';
  } else if (s.placement) {
    // Opening placement: going around the table, 2 settlements each, then
    // 2 roads each — free, in turn order.
    const piece = s.placement.piece;
    const target = piece === 'settlement' ? 'corner' : 'edge';
    banner.innerHTML =
      `<span class="turn-dot" style="background:${turn.color}"></span>` +
      `<b>Opening placement</b> — ${mine ? 'your' : turn.name + "'s"} ${piece} ` +
      `<span class="mod-note">(round ${s.placement.round}, free)</span>` +
      (mine ? ' — click a glowing ' + target : '');
  } else if (mine) {
    banner.innerHTML =
      `<span class="turn-you"></span><b>YOUR TURN</b>` +
      (s.robberPending ? ' — move the robber!' : '');
  } else {
    const thinking = session.botIds.has(turn.id) ? '<span class="thinking">thinking…</span>' : '';
    banner.innerHTML = `<span class="turn-dot" style="background:${turn.color}"></span><b>${turn.name}</b>'s turn ${thinking}`;
  }

  // board highlights + clicks (only meaningful on your turn)
  const view = {};
  if (mine && s.placement && !s.winner) {
    // Your placement step: glow the legal spots for the current piece.
    const vSet = new Set(), eSet = new Set();
    if (s.placement.piece === 'settlement') {
      for (let v = 0; v < s.vertices.length; v++) if (placementSettlementLegal(s, v)) vSet.add(v);
    } else {
      for (let e = 0; e < s.edges.length; e++) if (placementRoadLegal(s, me, e)) eSet.add(e);
    }
    view.legalVertices = vSet;
    view.legalEdges = eSet;
    view.haloColor = me.color;
    view.onVertex = (v) => onVertexClick(v);
    view.onEdge = (e) => onEdgeClick(e);
  } else if (mine && s.rolled && !s.robberPending && !s.winner) {
    const spots = legalSpots(s, me);
    const vSet = new Set(), eSet = new Set();
    if (mode === 'build' && buildKind === 'settlement') {
      for (const v of spots.vertices) vSet.add(v);
    } else if (mode === 'build' && buildKind === 'city') {
      for (const v of me.settlements) if (afford(me.resources, BUILD_COSTS.city)) vSet.add(v);
    } else if (mode === 'build' && buildKind === 'road') {
      for (const e of spots.edges) eSet.add(e);
    } else {
      for (const v of spots.vertices) vSet.add(v);
      for (const e of spots.edges) eSet.add(e);
    }
    view.legalVertices = vSet;
    view.legalEdges = eSet;
    view.haloColor = me.color;
    view.onVertex = (v) => onVertexClick(v);
    view.onEdge = (e) => onEdgeClick(e);
  } else if (mine && s.robberPending && !s.winner) {
    const hSet = new Set(s.hexes.map((h) => h.index));
    view.legalHexes = hSet;
    view.onHex = (hi) => {
      session.send({ type: 'moveRobber', hex: hi });
      mode = null;
    };
  }
  view.turnId = s.turn.id; // subtle glow on the current player's buildings
  renderBoard($('#board'), s, view);

  // player panels
  const pb = $('#players');
  pb.innerHTML = '';
  for (const p of [...s.players].sort((a, b) => playerScore(s, b) - playerScore(s, a))) {
    const card = el('div', 'pcard' + (p.id === session.you ? ' me' : '') + (p.id === s.turn.id ? ' active' : ''));
    card.innerHTML =
      `<div class="pcard-head"><span class="turn-dot" style="background:${p.color}"></span>` +
      `<b>${p.name}</b>${p.id === session.you ? '<span class="you-badge">you</span>' : ''}` +
      `<span class="pcard-score" title="Score">${playerScore(s, p)}</span></div>` +
      `<div class="pcard-sub">${p.settlements.length}🏠 ${p.cities.length}🏛 ${p.roads.length}🛤</div>`;
    const res = el('div', 'reserves');
    renderReserves(res, p);
    card.append(res);
    pb.append(card);
  }

  renderActions();
}

function onVertexClick(v) {
  if (!isMyTurn()) return;
  const s = state, me = s.players.find((p) => p.id === session.you);
  if (s.placement && s.placement.piece === 'settlement') {
    if (!placementSettlementLegal(s, v)) return;
    session.send({ type: 'placeSettlement', cell: v });
    return;
  }
  if (mode === 'build' && buildKind === 'settlement') {
    if (!vertexFreeForSettlement(s, v)) return;
    session.send({ type: 'build', kind: 'settlement', cell: v });
  } else if (mode === 'build' && buildKind === 'city') {
    if (!me.settlements.includes(v)) return;
    session.send({ type: 'build', kind: 'city', cell: v });
  } else {
    // no kind selected: default to a settlement if affordable
    if (!afford(me.resources, BUILD_COSTS.settlement) || !vertexFreeForSettlement(s, v)) return;
    session.send({ type: 'build', kind: 'settlement', cell: v });
  }
  mode = null;
  buildKind = null;
}
function onEdgeClick(e) {
  if (!isMyTurn()) return;
  const s = state, me = s.players.find((p) => p.id === session.you);
  if (s.placement && s.placement.piece === 'road') {
    if (!placementRoadLegal(s, me, e)) return;
    session.send({ type: 'placeRoad', cell: e });
    return;
  }
  if (mode !== 'build' || buildKind !== 'road') {
    if (!afford(me.resources, BUILD_COSTS.road)) return;
    if (me.roads.includes(e)) return;
    const ed = s.edges[e];
    const owned = me.settlements.includes(ed.a) || me.cities.includes(ed.a) ||
      me.settlements.includes(ed.b) || me.cities.includes(ed.b);
    if (!owned) return;
  }
  session.send({ type: 'build', kind: 'road', cell: e });
  mode = null;
  buildKind = null;
}

function costHTML(cost) {
  return Object.entries(cost)
    .map(([k, n]) => `<span class="cost" title="${k}">${resourceIcon(k, 14)}${n}</span>`)
    .join(' ');
}

function renderActions() {
  const s = state;
  const me = s.players.find((p) => p.id === session.you);
  const bar = $('#ab-main');
  const mine = isMyTurn();
  const canRoll = mine && !s.rolled && !s.winner;
  const canAct = mine && s.rolled && !s.robberPending && !s.winner;
  const canRobber = mine && s.robberPending && !s.winner;
  const canPass = mine && s.rolled && !s.winner;

  bar.innerHTML = '';
  const mk = (label, enabled, fn, extra = '') => {
    const b = el('button', 'btn ab-btn' + extra, label);
    b.disabled = !enabled;
    if (enabled) b.addEventListener('click', fn);
    bar.append(b);
    return b;
  };

  if (s.placement) {
    // Opening placement: no rolling/building yet — a hint (yours) or a
    // waiting line (someone else's step).
    if (mine) {
      bar.append(el(
        'div',
        'ab-wait',
        s.placement.piece === 'settlement'
          ? 'Opening placement — click a glowing corner to place your settlement (free).'
          : 'Opening placement — click a glowing edge to place your road (free).'));
    } else {
      bar.append(el('div', 'ab-wait', meOf(s).name + ' is placing their ' + s.placement.piece + '…'));
    }
    renderBuyPanel();
    renderTradePanel();
    $('#ab-buy').hidden = true;
    $('#ab-trade').hidden = true;
    return;
  }

  mk('🎲 Roll', canRoll, () => session.send({ type: 'roll' }));

  if (canRobber) {
    const on = mode === 'robber';
    mk('🗿 Move robber ' + (on ? '(click a hex)' : ''), true, () => {
      mode = mode === 'robber' ? null : 'robber';
      buildKind = null;
      renderGame();
    }, on ? ' active-mode' : '');
  }

  if (canAct) {
    for (const kind of ['settlement', 'road', 'city', 'knight']) {
      const ok = afford(me.resources, BUILD_COSTS[kind]);
      const active = mode === 'build' && buildKind === kind;
      const b = mk(
        kind[0].toUpperCase() + kind.slice(1) + ' ' + costHTML(BUILD_COSTS[kind]),
        ok,
        () => {
          if (kind === 'knight') {
            session.send({ type: 'build', kind: 'knight' });
            mode = null;
            buildKind = null;
            return;
          }
          mode = active ? null : 'build';
          buildKind = active ? null : kind;
          renderGame();
        },
        (active ? ' active-mode' : '') + (ok ? '' : ' ab-cost')
      );
      if (!ok) b.classList.add('ab-dim');
    }
    mk('🔁 Buy', true, () => toggleSub('buy'));
    mk('🤝 Trade', true, () => toggleSub('trade'));
    mk('⏭ Pass', canPass, () => session.send({ type: 'pass' }));
  } else if (canRobber) {
    mk('⏭ Pass', canPass, () => session.send({ type: 'pass' }));
  }

  if (!mine && !s.winner) {
    const b = el('div', 'ab-wait', s.robberPending ? 'The robber waits for ' + meOf(s).name : 'Waiting for ' + meOf(s).name + '…');
    bar.append(b);
  }
  if (s.winner) bar.append(el('div', 'ab-wait', 'Game over — see the results.'));

  renderBuyPanel();
  renderTradePanel();
  $('#ab-buy').hidden = true;
  $('#ab-trade').hidden = true;
}

function toggleSub(which) {
  $('#ab-buy').hidden = which !== 'buy';
  $('#ab-trade').hidden = which !== 'trade';
  if (which === 'buy') {
    renderBuyPanel();
    // sensible defaults
    const s = state, me = s.players.find((p) => p.id === session.you);
    const offerSel = $('#buy-offer');
    for (const r of RESOURCE_META) {
      if ((me.resources[r.key] || 0) >= s.mods.tradeRatio) {
        offerSel.value = r.key;
        offerSel.dispatchEvent(new Event('change'));
        break;
      }
    }
  }
}

// ---- buy panel (bank trades) --------------------------------------------------------
function renderBuyPanel() {
  const s = state;
  const me = s.players.find((p) => p.id === session.you);
  const panel = $('#ab-buy');
  const resOpts = RESOURCE_META.map((r) => `<option value="${r.key}">${r.label}</option>`).join('');
  panel.innerHTML = `
    <div class="sub-row">
      <label>Sell <select id="buy-offer">${resOpts}</select></label>
      <span class="mod-note">for</span>
      <label>1 × <select id="buy-demand">${resOpts}</select></label>
    </div>
    <div class="sub-row" id="buy-ratios"></div>
    <button id="buy-go" class="btn">Buy</button>`;
  const offerSel = panel.querySelector('#buy-offer');
  const demandSel = panel.querySelector('#buy-demand');
  const refresh = () => {
    const A = offerSel.value, B = demandSel.value;
    const row = panel.querySelector('#buy-ratios');
    row.innerHTML = '<span class="mod-note">ratio</span>';
    if (A === B) {
      row.innerHTML += ' — pick two different resources';
      panel.querySelector('#buy-go').disabled = true;
      return;
    }
    const ratios = [s.mods.tradeRatio];
    if (controlsPort(s, me, (pt) => pt.kind === 'ratio' && pt.resource === A)) ratios.push(2);
    if (controlsPort(s, me, (pt) => pt.kind === 'any')) ratios.push(3);
    const uniq = [...new Set(ratios)].sort((a, b) => a - b);
    let chosen = null;
    for (const r of uniq) {
      const ok = (me.resources[A] || 0) >= r;
      const b = el('button', 'btn ratio-btn' + (chosen == null && ok ? ' chosen' : ''), r + ':1');
      b.disabled = !ok;
      if (ok && chosen == null) chosen = r;
      b.addEventListener('click', () => {
        chosen = r;
        row.querySelectorAll('.ratio-btn').forEach((x) => x.classList.remove('chosen'));
        b.classList.add('chosen');
      });
      row.append(b);
    }
    panel.querySelector('#buy-go').disabled = chosen == null;
    panel.querySelector('#buy-go').dataset.ratio = chosen;
  };
  offerSel.addEventListener('change', refresh);
  demandSel.addEventListener('change', refresh);
  demandSel.value = (RESOURCE_META.find((r) => r.key !== offerSel.value) || {}).key;
  refresh();
  panel.querySelector('#buy-go').addEventListener('click', (e) => {
    const r = Number(e.currentTarget.dataset.ratio);
    if (!r) return;
    const A = offerSel.value, B = demandSel.value;
    session.send({ type: 'buy', offer: { [A]: r }, demand: { [B]: 1 } });
    $('#ab-buy').hidden = true;
  });
}

// ---- trade panel (player-to-player, free-form 1:1 swaps) -----------------------------
function renderTradePanel() {
  const s = state;
  const me = s.players.find((p) => p.id === session.you);
  const panel = $('#ab-trade');
  const others = s.players.filter((p) => p.id !== me.id);
  const resOpts = RESOURCE_META.map((r) => `<option value="${r.key}">${r.label}</option>`).join('');
  panel.innerHTML = `
    <div class="sub-row">
      <label>With <select id="trade-with">${others.map((p) => `<option value="${p.id}">${p.name}</option>`).join('')}</select></label>
    </div>
    <div class="sub-row">
      <label>Give <select id="trade-give">${resOpts}</select> × <input id="trade-give-n" type="number" min="1" max="9" value="1"></label>
      <label>Get <select id="trade-get">${resOpts}</select> × <input id="trade-get-n" type="number" min="1" max="9" value="1"></label>
    </div>
    <button id="trade-go" class="btn">Trade</button>`;
  panel.querySelector('#trade-go').addEventListener('click', (e) => {
    const withId = panel.querySelector('#trade-with').value;
    const give = panel.querySelector('#trade-give').value;
    const get = panel.querySelector('#trade-get').value;
    const gn = Math.min(9, Math.max(1, Number(panel.querySelector('#trade-give-n').value) || 1));
    const gn2 = Math.min(9, Math.max(1, Number(panel.querySelector('#trade-get-n').value) || 1));
    session.send({ type: 'trade', with: withId, offer: { [give]: gn }, demand: { [get]: gn2 } });
    $('#ab-trade').hidden = true;
  });
}

// ---- turn timer + pause / end controls -------------------------------------------------
// The session (server or local) owns the clock; the UI only paints it. A
// {type:'timer'} message carries the deadline; on expiry the session
// auto-plays and a fresh state+timer pair arrives.
function startTimerTick() {
  if (timerTick) return;
  const paint = () => {
    if (!timerDeadline || pausedUI) return;
    updateTimerEl(Math.max(0, timerDeadline - Date.now()));
  };
  paint();
  timerTick = setInterval(paint, 500);
}
function stopTimerTick() {
  if (timerTick) {
    clearInterval(timerTick);
    timerTick = null;
  }
}
// remainingMs === null hides the clock; otherwise it shows seconds, with a
// subtle warning style in the last ~15 seconds.
function updateTimerEl(remainingMs) {
  const t = $('#timer');
  if (!t) return;
  if (remainingMs == null) {
    t.hidden = true;
    t.classList.remove('warn');
    t.textContent = '';
    return;
  }
  t.hidden = false;
  t.textContent = '⏱ ' + Math.ceil(remainingMs / 1000) + 's';
  t.classList.toggle('warn', remainingMs <= 15000);
}
// Pause freezes timers + bots; Resume continues. End takes everyone to the
// lobby (host-only online; locally "you" are the host).
function setPauseBtnLabel() {
  const b = $('#pause-btn');
  if (!b) return;
  b.textContent = pausedUI ? '▶ Resume' : '⏸ Pause';
}
function updateGameControls() {
  const canControl = LOCAL_MODE || netFallback || (session && session.host);
  const pauseBtn = $('#pause-btn');
  const endBtn = $('#end-btn');
  if (pauseBtn) {
    pauseBtn.disabled = !canControl;
    pauseBtn.title = canControl
      ? pausedUI ? 'Resume the game' : 'Freeze the timers and bots'
      : 'Only the host can pause';
  }
  if (endBtn) {
    endBtn.disabled = !canControl;
    endBtn.title = canControl
      ? 'End the game for everyone'
      : 'Only the host can end the game';
  }
  setPauseBtnLabel();
}
function wireGameControls() {
  $('#pause-btn').addEventListener('click', () => {
    if (!session || session.destroyed) return;
    if (pausedUI) session.resume();
    else session.pause();
  });
  $('#end-btn').addEventListener('click', () => {
    if (!session || session.destroyed) return;
    if (!confirm('End the game for everyone and back to the lobby?')) return;
    session.abandon();
  });
}

// ---- post-game stats screen ----------------------------------------------------------
// Everything below is driven by `state.stats` alone — locally the engine
// object is right there, online it arrives inside the full-state broadcast,
// so no server round-trip is needed. When `state.stats` is missing (a very
// old room state) the screen degrades to the old bare win message.
function renderWin() {
  const s = state;
  const st = s.stats;
  const statsBox = $('#win-stats');
  statsBox.innerHTML = '';
  const hasStats = !!(st && (st.resReceived || Object.keys(st.rolls || {}).length));
  const winner = s.players.find((p) => p.id === s.winner);
  if (!hasStats) {
    renderLegacyWin();
    statsBox.hidden = true;
  } else {
    renderStandings(st);
    renderResourceStats(st);
    renderRollStats(st);
    statsBox.hidden = false;
  }
  $('#win-name').textContent = winner ? winner.name : 'Game ended';
  $('#win-suffix').textContent = winner ? ' wins!' : '';
  $('#win-trophy').textContent = winner ? '🏆' : '🏳️';
  $('#win-note').hidden = !winner;
  show('win');
}

// The podium: every player, rank + name + final score, 1st highlighted,
// each row carrying its player color. Uses `stats.standings` when the
// engine set it (a winner exists); a mid-game abandon ranks by live score.
function renderStandings(st) {
  const s = state;
  const box = $('#win-scores');
  box.innerHTML = '';
  let rows;
  if (st.standings && st.standings.length === s.players.length) {
    rows = st.standings; // [{rank, id, name, score}]
  } else {
    rows = [...s.players]
      .sort((a, b) => playerScore(s, b) - playerScore(s, a))
      .map((p, i) => ({ rank: i + 1, id: p.id, name: p.name, score: playerScore(s, p) }));
  }
  rows.forEach((r, i) => {
    const p = s.players.find((q) => q.id === r.id);
    const color = p ? p.color : PLAYER_COLORS[(r.rank - 1) % PLAYER_COLORS.length];
    const rank = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : String(i + 1) + '.';
    const row = el('div', 'win-row standings' + (i === 0 ? ' first' : ''));
    row.style.borderLeftColor = color;
    row.innerHTML =
      `<span class="win-rank" aria-label="rank ${i + 1}">${rank}</span>` +
      `<span class="turn-dot" style="background:${color}"></span>` +
      `<b>${r.name}</b>` +
      `<span class="win-score">${r.score}</span>`;
    box.append(row);
  });
}

// Resources-received table: each player × each resource (the icon sprite
// from render.js), plus a per-player grand total; the largest total(s)
// get the "most resources received" highlight.
function renderResourceStats(st) {
  const s = state;
  const box = $('#win-stats');
  const got = (pid) => (st.resReceived && st.resReceived[pid]) || {};
  const rows = s.players.map((p) => {
    const g = got(p.id);
    const cells = RESOURCE_META.map((r) => g[r.key] || 0);
    return { p, cells, total: cells.reduce((a, b) => a + b, 0) };
  });
  rows.sort((a, b) => b.total - a.total || a.p.name.localeCompare(b.p.name));
  const topTotal = rows[0].total;
  const head =
    '<tr><th>Player</th>' +
    RESOURCE_META.map((r) => `<th title="${r.label}">${resourceIcon(r.key, 16)}</th>`).join('') +
    '<th>Total</th></tr>';
  const body = rows
    .map(({ p, cells, total }) =>
      `<tr class="${total === topTotal && topTotal > 0 ? 'top-res' : ''}">` +
      `<td><span class="turn-dot" style="background:${p.color}"></span>${p.name}</td>` +
      cells.map((n) => `<td>${n}</td>`).join('') +
      `<td><b>${total}</b></td></tr>`
    ).join('');
  const tied = rows.filter((r) => r.total === topTotal && topTotal > 0).map((r) => r.p.name);
  const sec = el('section', 'stats-section');
  sec.innerHTML =
    '<h3>Most resources received</h3>' +
    `<div class="stats-scroll"><table class="stats-table">${head}${body}</table></div>` +
    (topTotal > 0
      ? `<p class="mod-note">🏅 Most: <b>${tied.join(' & ')}</b> (${topTotal} cards received)</p>`
      : '');
  box.append(sec);
}

// Roll distribution: the most-rolled die sum + a small bar of all of 2–12.
function renderRollStats(st) {
  const box = $('#win-stats');
  const counts = {};
  for (let n = 2; n <= 12; n++) counts[n] = 0;
  for (const [k, v] of Object.entries(st.rolls || {})) {
    const n = Number(k);
    if (n >= 2 && n <= 12) counts[n] = v || 0;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) return; // abandoned before the first roll — nothing to chart
  let best = 2;
  for (let n = 3; n <= 12; n++) if (counts[n] > counts[best]) best = n;
  const maxC = Math.max(...Object.values(counts));
  const bars = Object.keys(counts)
    .map((n) =>
      `<div class="roll-col" title="${n}: ${counts[n]} roll${counts[n] === 1 ? '' : 's'}">` +
      `<div class="roll-bar${Number(n) === best ? ' best' : ''}" style="height:${Math.max(4, Math.round((counts[n] / maxC) * 100))}%"></div>` +
      `<span class="roll-num">${n}</span></div>`
    ).join('');
  const sec = el('section', 'stats-section');
  sec.innerHTML =
    '<h3>Most-rolled number</h3>' +
    `<p class="mod-note">🎲 <b>${best}</b> came up ${counts[best]} time${counts[best] === 1 ? '' : 's'} of ${total} rolls</p>` +
    `<div class="roll-bars">${bars}</div>`;
  box.append(sec);
}

// The pre-stats bare win message (kept as the graceful-degradation path for
// room state without `state.stats`).
function renderLegacyWin() {
  const s = state;
  const ranked = [...s.players].sort((a, b) => playerScore(s, b) - playerScore(s, a));
  const winner = s.players.find((p) => p.id === s.winner);
  const box = $('#win-scores');
  box.innerHTML = '';
  ranked.forEach((p, i) => {
    const rank = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : String(i + 1) + '.';
    const badges = [];
    if (s.longestRoad.player === p.id) badges.push('🛤 longest road +2');
    if (s.largestArmy.player === p.id) badges.push('🛡 largest army +2');
    const row = el('div', 'win-row' + (p.id === s.winner ? ' winner' : ''));
    row.innerHTML =
      `<span class="win-rank" aria-label="rank ${i + 1}">${rank}</span>` +
      `<span class="turn-dot" style="background:${p.color}"></span>` +
      `<b>${p.name}</b>` +
      `<span class="win-detail">${p.settlements.length} settle · ${p.cities.length} cities · ${p.roads.length} roads · ${p.army} knights` +
      (badges.length ? ` <i class="win-badge">${badges.join(' · ')}</i>` : '') + `</span>` +
      `<span class="win-score">${playerScore(s, p)}</span>`;
    box.append(row);
  });
}

// The stats screen's "Back to lobby" button — and the straight-abandon path
// when there's no game state left to show. Local play drops the session and
// shows setup; online play re-locks the share-code gate when the room ended
// by abandon (the seam the old abandon handler used). After a natural win
// the gate stays unlocked, as "Change setup" used to leave it.
function backToLobby() {
  if (endKind === 'abandon' && !LOCAL_MODE && !netFallback) {
    relockGate('abandon');
    return;
  }
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  if (unsub) { unsub(); unsub = null; }
  if (session) { session.destroy(); session = null; }
  state = null;
  show('setup');
  buildSetup();
  buildMapPanelRefresh();
  if (endKind === 'abandon') toast('Game ended — back to setup');
}

// ---- online extras: share link + re-locking the gate ---------------------------------
// The host's "share this link" box: the code shown big, the full URL under it,
// and copy buttons for both.
function ensureShareBox() {
  if (shareBuilt || !session || !session.code) return;
  shareBuilt = true;
  const code = session.code;
  const url = location.origin + location.pathname + '?c=' + code;
  // Put the code in the address bar — this URL is the shareable one.
  try {
    history.replaceState(null, '', location.pathname + '?c=' + code);
  } catch (e) {
    /* file:// or sandboxed — the share box still shows the full URL */
  }
  const box = el('div', 'card share-box');
  box.id = 'share-box';
  box.innerHTML =
    '<h2>Share this link</h2>' +
    '<p class="mod-note">Send it to a friend — they join your game (4 seats max, bots included).</p>' +
    `<div class="share-code" aria-label="Share code">${code}</div>` +
    `<div class="share-url" aria-label="Share link">${url}</div>`;

  const copyText = async (text, okMsg) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
    } catch (e) {
      // Clipboard API can fail (e.g. non-secure origins) — select the text so
      // the user can finish with a normal copy.
      const target = box.querySelector(text === url ? '.share-url' : '.share-code');
      const range = document.createRange();
      range.selectNodeContents(target || box);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      try {
        document.execCommand('copy');
        toast(okMsg);
      } catch (e2) {
        toast('Copy failed — the text is selected, press Ctrl+C', 'error');
      }
    }
  };

  const copyRow = el('div', 'share-actions');
  const copyLink = el('button', 'btn', 'Copy link');
  copyLink.addEventListener('click', () => copyText(url, 'Link copied — send it to a friend'));
  const copyCode = el('button', 'btn', 'Copy code');
  copyCode.addEventListener('click', () => copyText(code, 'Code copied — send it to a friend'));
  copyRow.append(copyLink, copyCode);
  box.append(copyRow);
  const side = $('#game .side');
  if (side) side.prepend(box);
  else document.querySelector('#game').append(box);
}

// A join the server refused (bad/full/over room): hide the game, bring the
// gate's lock screen back up with the reason, and re-arm it.
function relockGate(reason) {
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  if (session) session.destroy();
  if (unsub) unsub();
  session = null;
  state = null;
  netFallback = false;
  $('#app').hidden = true;
  show('setup'); // hide game/win behind the gate
  const gate = initGate($('#gate'), { forceLock: true, reason: GATE_REASONS[reason] || null });
  gate.promise.then((code) => {
    gateCode = gateResultToCode(code);
    afterGate();
  });
}

// Runs once the gate unlocks (fresh load or re-lock).
function afterGate() {
  $('#app').hidden = false;
  show('setup');
  try {
    if (new URLSearchParams(location.search).get('play')) startGame(false);
  } catch (e) {
    console.error('[catow] auto-start failed', e);
  }
}

// ---- "How to play" overlay -----------------------------------------------------------
// Driven from the UI: a `?` button in the top bar opens a dismissible dialog
// (backdrop click, ✕, or Esc all close it). Content is built from engine
// data (BUILD_COSTS) so it stays in sync with the game. gate.js reaches the
// same overlay through the window.CATOW_RULES hook.
function rulesMarkup() {
  return `
    <div class="rules-backdrop" data-rules-close></div>
    <div class="card rules-card" role="dialog" aria-modal="true" aria-labelledby="rules-title">
      <button class="icon-btn rules-close" data-rules-close aria-label="Close how to play">✕</button>
      <h2 id="rules-title">How to play</h2>

      <section>
        <h3>Setup</h3>
        <p>2–4 players. Everyone starts with the free 7-card hand (2 wood,
        2 brick, 2 sheep, 1 peanut — the "start resources" mod can change it).
        Then, going around the table, everyone places <b>2 settlements</b> —
        each on an empty corner that touches at most 2 hexes and doesn't sit
        next to any other building — and then <b>2 roads</b>, each one out
        from one of your own settlements. All of it is free. Rolling begins
        after the last road is down. (If the host turns on the timer, a stalled
        step is auto-played for you.)</p>
      </section>

      <section>
        <h3>Rolling</h3>
        <p>Each turn starts with a roll of two dice. Every hex whose number matches
        the roll hands out its resource — 1 per settlement, 2 per city, to each
        player built on that hex. The desert never produces. You can hold at
        most <b>7</b> cards of any one resource. If the <b>very first roll</b> of
        the game is a 7, roll again.</p>
      </section>

      <section>
        <h3>Building</h3>
        <ul>
          <li><b>Settlement</b> — on an empty corner that doesn't touch your own buildings. ${costHTML(BUILD_COSTS.settlement)}</li>
          <li><b>Road</b> — out from your settlement or city. ${costHTML(BUILD_COSTS.road)}</li>
          <li><b>City</b> — upgrade one of your settlements; it then produces double. ${costHTML(BUILD_COSTS.city)}</li>
          <li><b>Knight</b> — ${costHTML(BUILD_COSTS.knight)} Three knights = a very serious army.</li>
        </ul>
      </section>

      <section>
        <h3>Trading</h3>
        <ul>
          <li><b>Bank</b> — trade ${DEFAULT_MODS.tradeRatio}:1 of one resource for 1 of another (the "trade ratio" mod can change this).</li>
          <li><b>Ports</b> — standing on a <b>3:1</b> port lets you trade any resource for any at 3:1; a <b>2:1</b> port does it for its named resource.</li>
          <li><b>Player to player</b> — offer any swap to anyone; they may accept or pass.</li>
        </ul>
      </section>

      <section>
        <h3>The 7 and the robber</h3>
        <p>Roll a <b>7</b> and nothing is collected. You must move the robber onto
        a hex — it blocks that hex's production — and you steal one random card
        from a random player who is built on the hex you chose. (The "robber luck"
        mod makes a stolen move possible on non-7s too.)</p>
      </section>

      <section>
        <h3>Scoring &amp; winning</h3>
        <p>Settlement = 1 point, city = 2 points, <b>+2</b> for the longest road
        (5 or more connected), <b>+2</b> for the largest army (3 or more knights).
        First to the target score (${DEFAULT_MODS.targetScore} by default — the mods
        can change it) wins.</p>
      </section>

      <button class="btn btn-primary rules-done" data-rules-close>Got it — let's roll</button>
    </div>`;
}

function openRules() {
  const mount = $('#rules');
  if (!mount.hidden) return;
  if (!mount.childElementCount) {
    // Built once; the close listeners are attached at build time so re-opening
    // never double-wires them.
    mount.innerHTML = rulesMarkup();
    mount.querySelectorAll('[data-rules-close]').forEach((n) => n.addEventListener('click', closeRules));
  }
  mount.hidden = false;
  document.body.classList.add('rules-open');
  const closeBtn = mount.querySelector('.rules-close');
  if (closeBtn) closeBtn.focus();
}
function closeRules() {
  const mount = $('#rules');
  if (mount.hidden) return;
  mount.hidden = true;
  document.body.classList.remove('rules-open');
  const rb = $('#rules-btn');
  if (rb) rb.focus();
}
function wireRulesEsc() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#rules').hidden) closeRules();
  });
}

// ---- boot -----------------------------------------------------------------------------
function boot() {
  buildSetup();
  buildMapCards();
  buildModPanel();
  updatePreview();

  // "How to play" (top-bar `?` button) — also exposed for the gate screen.
  $('#rules-btn').addEventListener('click', openRules);
  wireRulesEsc();
  window.CATOW_RULES = { open: openRules, close: closeRules };

  $('#add-human').addEventListener('click', () => {
    if (config.players.length + config.bots.length >= MAX_PLAYERS) return;
    config.players.push({ name: 'Player ' + (config.players.length + 1) });
    buildSetup();
  });
  $('#add-bot').addEventListener('click', () => {
    if (config.players.length + config.bots.length >= MAX_PLAYERS) return;
    const i = config.bots.length;
    const pers = listPersonalities();
    config.bots.push({
      name: 'Bot ' + (i + 1),
      personality: pers[i % pers.length],
      level: LEVELS[(i + 1) % LEVELS.length],
    });
    buildSetup();
  });
  $('#start').addEventListener('click', () => startGame(false));

  // pause / end controls (host-only online; local play is always yours)
  wireGameControls();
  updateGameControls();

  // win / stats screen
  $('#play-again').addEventListener('click', () => startGame(true));
  $('#to-setup').addEventListener('click', () => backToLobby());

  // gate: only reveal the game after a code
  // (?play=1 / ?local=1 are dev shortcuts — jump straight into a fresh local game)
  initGate($('#gate')).promise.then((code) => {
    gateCode = gateResultToCode(code);
    afterGate();
  });
}

function buildMapPanelRefresh() {
  buildMapCards();
  buildModPanel();
  updatePreview();
}

boot();
