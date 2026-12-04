# STATE — Crop of Catow

> Shared blueprint for the build. **Read this first.** Every subagent stage reads it, does its part,
> then flips its box in **Status** and sets **Next**. One stage at a time (local qwen — a parallel
> fan-out OOM'd the 5090 in Nov; a tight sequence is the safe + fastest path).

## Goal
A free, online, multi-player settlement-building game — roll dice, collect resources, build
settlements, cities and roads, trade, move a robber, race to 10 points (peanuts instead of wheat) — with bots,
multiple maps, a live mod panel, and real-time online play. Lives at a hidden, share-code-gated link
on cropofnow.com: `https://cropofnow.com/catow?c=<CODE>`.

**IP (hard rule):** fully original name + resource set (sheep, brick, wood, **peanuts**, ore, desert).
No third-party trademarked board-game names, artwork, or IP; no *Peanuts*-comic IP (cropofnow brand rule).

## Build stages (in order)
1. [x] **Engine + Maps + Mods** — `web/game/engine.js`, `maps.js`, `mods.js` + `engine.test.js`
2. [x] **Bots** — `web/game/bots.js` + `bots.test.js` (server-side, 3 personalities × 3 levels, deterministic on the game's rng)
3. [x] **UI + visuals + gate** — `web/index.html`, `ui.js`, `render.js`, `gate.js`, `styles.css`, `session.js` (stage-3 `localSession` game-driver; stage 4's `netSession` is a drop-in with the same `you`/`botIds`/`send`/`on`/`destroy` interface)
4. [x] **Real-time backend + deploy artifacts** — `server/` (Node+ws: `room.js` authoritative Room, `index.js` transport + `/health`), `web/game/net.js` (+`net.test.js`), `ui.js` online mode (create/share link/relock/fallback), `deploy/` (catow-ws.service, pull service+timer+pull.sh, Caddyfile snippet, DEPLOY.md). Tests: `server/room.test.js` (headless to completion), `server/index.test.js` (two real ws clients), `web/game/net.test.js` (mocked WebSocket)
5. [ ] **VPS wiring (main thread, not a subagent)** — Caddy path, systemd, checkout, verify

## Shared model (engine, bots, and server MUST agree on this)
- **resources:** `SHEEP, BRICK, WOOD, PEANUTS, ORE, DESERT` (PEANUTS replaces wheat)
- **board:** 19 hexes (rows 3-4-5-4-3). hex = `{ r, q, resource, number, ports: [] }`.
  - `number` 2-12 (the classic weighted 2–12 die distribution: 2×1, 3×2, 4×3, 5×4, 6×4, 7×4, 8×3, 9×2, 10×1, 11×2, 12×1) or 0 for desert.
  - **Ports (every archetype): exactly 7 per board** — one 2:1 port per resource (all five, each
    with that resource's logo, assigned randomly) + 2 generic 3:1s. Positions are seeded-random on
    the 12 coastal slots (one port per hex; any port hex may end up a desert).
    `ports` entries: `{ kind:'ratio', resource:RES, ratio:2 }` | `{ kind:'any', resource:'ANY', ratio:3 }`.
  - **Archetypes:** `random` is the **DEFAULT** (first in `ARCHETYPES`): the 19-hex multiset
    (4 pasture/SHEEP, 3 hills/BRICK, 4 forest/WOOD, 4 fields/PEANUTS, 3 mountains/ORE, 1 desert)
    is shuffled onto the 19 positions with a seeded-random desert location; number tokens come from
    the per-game random bag. `standard`, `long-coast`, `desert-heavy`, `river`, `dense` keep fixed layouts.
- **Trading rule:** bank ratio = `mods.tradeRatio` (default **4**). A player's cost: 3:1 when they
  control a generic 3:1 port (a settlement/city on that port hex), 2:1 when they control a 2:1 port
  of the offered resource; otherwise the base ratio. Player-to-player trades are unaffected.
- **Opening-draft order:** the draft is settle→road→settle→road: placement round 1 = everyone's
  settlement #1, round 2 = each road must touch the settlement JUST placed (road #1 → settlement #1,
  road #2 → settlement #2), round 3 = settlement #2, round 4 = road #2. Enforced in `legalActions`
  (`_placementRoadLegal`: `req = p.settlements[n-1]`) + `placeRoad`; bots use `choosePlacement`.
- **One building per corner:** a vertex holds AT MOST ONE building of any player (no second
  settlement/city on an occupied corner — draft or post-draft). This implements the distance rule
  below completely: with one building per corner, no two settlements can be 0 roads apart, and a
  shared corner would be "road-dead" (all 3 incident edges blocked by the road rule) and could
  deadlock a draft road. Enforced by `here >= 1` in `_placementSettlementLegal` + `build()`.
- **Road-ownership rule:** a road can NEVER have another player's settlement/city at either
  endpoint — draft roads, post-draft road builds, and roadBuilder cards alike (engine helper
  `_roadEndpointClear`; mirrored in `ui.js` `roadEndpointClear` for halos/clicks). This is what
  stops a bot's draft road from extending onto an opponent's corner. **Mirror rule (12-04):** the
  reverse is also closed — a settlement/city can NOT be built on a corner holding an OPPONENT's
  road (engine `_vertexHasOpponentRoad`, gated in `placeSettlement` + `build()` + the `legalActions`
  settlement candidate list; mirrored in `ui.js` `hasOpponentRoadOn`). Without it a road placed on
  an empty corner could be orphaned onto a foreign settlement built later — the same "road stuck to
  someone else's building" visual the first rule closed one direction only. No-op in the opening
  draft (the distance rule already bars a round-2 settlement off every round-1 road endpoint); the
  real gate in the post-draft build phase.
- **Post-draft settlement rule:** a settlement built after the draft may only go on a vertex that
  (1) is empty (one building per corner), (2) has ≥1 of that player's roads on it,
  (3) is NOT edge-adjacent to any vertex holding a settlement/city (two roads away minimum), and
  (4) does NOT hold an opponent's road (mirror rule above).
  The draft phase keeps draft rules.
- **Anti-stall endgame:** `state.stall` counts consecutive turns with no board progress (progress =
  any `build`, any `playDevCard`; rolls, bank trades, player trades, passes and dev-card PURCHASES
  do not count — a walled-in bot can oscillate buying forever). Settled at each turn start
  (top of `rollDice`). At `mods.stallTurns || 12` no-progress turns, `checkWin()` ends the game:
  the unique highest scorer wins (standings recorded as on a normal win); a tie keeps playing.
  `mods.stallTurns: 0` turns the rule off. Companion fix in `bots.js`: a bot caps resource
  transactions (buy+trade) at 5 per turn (`capTx`) so a walled-in bot passes and ends its turn
  instead of spinning on buys forever.
- **player:** `{ id, name, color, resources{}, settlements:Set, cities:Set, roads:Set, army, reserve[], score,
  devCards: [], vpCards: 0 }`
  - score = settlements(1) + cities(2) + hidden VP cards (`vpCards`); +2 for longest road (≥5) and +2 for
    largest army (≥3) when those are the max. **win at 10 points.**
  - **Dev cards (this pass):** `devCards` = hidden hand of dev-card types. `state.devDeck` = the seeded
    25-card deck (10 knight, 5 roadBuilder, 5 yearOfPlenty, 5 vp) shuffled in `start()`.
    Buy: `buy {offer:{SHEEP:1,ORE:1,PEANUTS:1}, demand:{DEV:1}}` (deck must not be empty; the drawn card
    goes into `devCards`). Play: `playDevCard {card, ...}` on your own turn, **one per turn**
    (`state.devPlayed`, reset each turn; gated on `rolled` and no pending robber):
    - `knight` → `army + 1` and MAY move the robber (optional `hex`, must differ from the current robber hex);
    - `roadBuilder` → a free road on a legal edge adjacent to your own buildings (`cell` = edge index;
      NOT subject to the opening-draft road rules);
    - `yearOfPlenty` → +2 of a named resource (`resource` ∈ RES);
    - `vp` → +1 hidden VP (`vpCards`, counted in score).
    **Effective army** = `army` + knights still in hand (for the ≥3 largest-army bonus; a tie keeps the previous holder).
- **Per-roll log (this pass):** `state.log` = array of
  `{ n, roll:[d1,d2], gain:{playerId:{RES:count}}, robber:{hex, movedBy}|null, events:[short strings] }`,
  one entry per dice roll, capped at the most recent 100 (`LOG_CAP` = 100; `room.stateSnapshot()` trims
  the broadcast copy to the OLDEST 100).
- **actions:** `roll` | `moveRobber(hex)` | `build(kind, cell)` (settlement|city|road) | `trade {offer, demand}` | `buy {offer, demand}` (incl. the `DEV` demand above) | `playDevCard {card:'knight'|'roadBuilder'|'yearOfPlenty'|'vp', hex? | cell? | resource?}` | `pass`
  - **opening placement** (before normal turns): `placeSettlement(vertexId)` / `placeRoad(edgeIdx)` —
    draft order settle→road→settle→road (settlement #1, road on it, settlement #2, road on it; in
    turn order; late joiners get a free 1+1).
    Settlement legal = EMPTY corner (one building per corner), not edge-adjacent to any
    settlement/city (the distance rule); interior 3-hex corners are legal too — same as a
    post-draft build — a corner just needs every edge-adjacent corner empty. Road legal = unowned
    edge free-touching the placer's own
    settlement/city, touching the settlement just placed (draft order), and with NO opponent
    settlement/city at either endpoint. Server-validated; bots use the deterministic
    `choosePlacement`. Opening hand = the official 7-card
    (2 wood, 2 brick, 2 sheep, 1 peanut, 0 ore).
- **state extras:** `state.placement` = `{piece:'settlement'|'road', round:1|2, step}` while the opening
  phase runs (null once normal turns begin; `state.turn` = the placement step index during it);
  `state.timers` = `{turn, placement}` (seconds); `state.paused` (re-joiners see it); `state.stats` =
  `{rolls:{sum:count}, resReceived:{playerId:{resource:total}}, rollHistory:[recent ≤10],
  standings:null|[{rank,id,name,score}]}` (standings set on the winner, sorted desc);
  `state.stall` / `state.turnProgress` = the anti-stall counter (see Anti-stall endgame above).
- **room:** `{ code, seed, map, mods, hostName, hostColor, bots, botDelayMs, turnLimit, placementLimit, players[], state, turn, winner }`
- **mods:** `{ tradeRatio(4), extraPeanuts, robberLuck, startResources, targetScore(10) }` + named presets
  (the base 4:1 bank trade ratio is `tradeRatio`; port-gated 2:1/3:1 come from the ports on the board — see Trading rule).

## WS / room protocol (canonical — stages 3 & 4 MUST match this exactly)
- **Endpoint:** `wss://cropofnow.com/catow/ws` (Caddy proxies `/catow/ws` → `127.0.0.1:3101`).
- **Rooms:** keyed by an 8-char `code`. The **host** creates a room; the server issues the `code`.
  Friends open `cropofnow.com/catow?c=<CODE>` and join with that code.
- **Client → server:**
  - `{ type:"create", seed?, map, mods, host:{name,color}, bots:[{name,personality,level}], turnLimit?, placementLimit? }` → host starts; reply `{ type:"room", code, state, you }` (`you` = host player id).
    `turnLimit` / `placementLimit` are seconds: `0` = off, clamped to a max of 600; placement defaults to 120 (turn defaults off).
  - `{ type:"join", code, name }` → join (if room exists, not full, not over); reply `{ type:"room", code, state, you }`; else `{ type:"error", error }` with `no-such-room` / `room-full` / `room-over`.
    (Refined in stage 4: `name` is required — re-joining a room re-attaches the same seat when a human of that name exists, so a reconnect by name keeps the seat.)
  - `{ type:"action", action }` → one engine `action` for your turn (during the opening phase: `placeSettlement` / `placeRoad`); server validates + applies + broadcasts.
  - `{ type:"pause" }` / `{ type:"resume" }` — host only (freezes timers + bot cadence; everyone else gets `{ type:"error", error:"not-host" }`); server broadcasts `{ type:"pause" }` / `{ type:"resume" }` to the whole room.
  - `{ type:"abandon" }` — host only: ends the room for everyone (local destroy; online, everyone re-locks the gate); server broadcasts `{ type:"abandon" }`.
- **Server → client:** `{ type:"room", code, state, you }` · `{ type:"state", state }` (full state after every applied action) · `{ type:"error", error }` (enum: `no-such-room` / `room-full` / `room-over` / `not-host` / `bad-message` / `unknown-message`) · `{ type:"timer", until, kind }` (countdown for the current step; `until: null` = no active countdown — bot steps, paused, or limits off; `kind` = `placement` | `turn`) · `{ type:"pause" }` · `{ type:"resume" }` · `{ type:"abandon" }` · `{ type:"end" }` (when `state.winner` set).
- **Authoritative turn loop (server owns the `Game`):** after each `state`, whose turn is it?
  - **Opening phase** (`state.placement` set): the step acts with `placeSettlement` / `placeRoad`;
    on the last step normal turns begin with player 0.
  - **human** → wait for their `{type:"action"}`. **bot** → server calls `chooseBotAction(bot, game)` from `web/game/bots.js`, applies it, ~1.2s delay.
  - On a 7 / `robberPending`, the current human must `moveRobber` before building (engine enforces).
  - **Turn timers:** only HUMAN steps are timed (bots run on their ~1.2s cadence; a paused room
    freezes both). On expiry the server auto-plays the stalled step: a normal turn becomes
    *roll + safe robber park (if pending) + pass* (production still collected); a placement step
    plays `choosePlacement` (fallback: first legal candidate).
- **State:** always the engine's plain-JSON `state` (round-trips losslessly); clients render it verbatim.
- **Reconnect:** `{type:"join", code, name}` re-attaches the seat by name and returns the current `state`; no message log needed (full-state broadcast). A detached human stalls the room (their turn waits) — they can re-join any time while the room lives.

## Rules / constraints
- **Frontend:** vanilla JS, **no build step**. Files served statically from `web/`.
- **Backend:** Node + `ws` (add `express` only for a `/health` GET). **Authoritative:** the server
  validates + applies every action and broadcasts full state; bots run on server timers.
- **Hosting:** netcup VPS `bobweaver-vps` (no Cloud Run/Vercel/Neon/external). Caddy is the only
  public entry — add a **path**, not a port. Static `web/` at `/catow`; `/catow/ws` → Node.
- **Share-code gate:** `?c=<CODE>` (8-char codes). No/invalid code = lock screen. Codes live on the server per room.
- **Commits:** GitHub **noreply** email, **NO Claude attribution** (Jake-Weaver repo).
- **Never** reference *Peanuts*-comic IP.
- **Board invariants (engine-validated, single gate `game.applyAction`):** one building per corner;
  roads never end on an opponent's settlement/city (draft, build, roadBuilder); post-draft
  settlements need a free corner + own road + two-roads-away + NO opponent's road on the corner
  (mirror of the road rule); draft order settle→road→settle→road.
  The UI (`ui.js`) mirrors every engine legality check for halos/clicks — keep them in sync.
- **Anti-stall endgame:** 12 consecutive no-progress turns (`mods.stallTurns`, 0 = off) end the game
  on the unique highest score — the game must always be terminable; bots cap buy/trade at 5/turn
  (`capTx`) so a walled-in board still ends its turns.

## Status
- [x] scaffold: repo dir, `.gitignore`, `README.md` (If it breaks), `STATE.md`
- [x] stage 3: UI + visuals + gate — `web/index.html`, `web/game/ui.js`, `web/game/render.js`, `web/game/gate.js`, `web/game/session.js`, `web/styles.css`. Local-only play vs bots; share-code gate (`?c=<CODE>`, any 8+ chars accepted locally; a `window.CATOW_GATE.validate` hook is the stage-4 server-validation seam). Verified: `node --check` all green, both test suites pass, headless-Chrome screenshots in `docs/` with a clean console.
- [x] stage 4: real-time backend + deploy artifacts. `server/` (`room.js` = one authoritative `Game` per room — seat order, bot turns on ~1.2s timers via `chooseBotAction`, full-state broadcasts, `{end}` on winner, late-joiner opening deal, reconnect-by-name; `index.js` = ws transport + `GET /health`, in-memory rooms, loopback `127.0.0.1:3101`); `web/game/net.js` = `netSession` implementing the exact `localSession` interface (reconnect with backoff when a code is set); `ui.js` online mode (`?local=1`/`?play=1` stay local; otherwise netSession — host creates + gets a share-link box with `history.replaceState` to `?c=<CODE>`; join errors `no-such-room`/`room-full`/`room-over` re-lock the gate with the reason via `initGate(mount,{forceLock,reason})`; ~5s connect timeout falls back to local + toast); `gate.js` accepts `opts {forceLock, reason}`; `deploy/` artifacts written (not applied — stage 5). Verified: `node --check` all green; `server/room.test.js` + `server/index.test.js` (needs `npm install` for `ws`) + `web/game/net.test.js` all pass.
- [x] board-visuals pass + real opening placement + timers + pause/end + stats. New SVG sprite + centered chips in `render.js`/`styles.css`/`index.html` (styles.css changes are append-only — do not regress); **real opening placement** (`state.placement`: 2 settlements + 2 roads per player in turn order, server-validated `placeSettlement`/`placeRoad`, deterministic `choosePlacement` for bots; late joiners get a free 1+1; official 7-card opening hand); **turn timers** (`turnLimit?`/`placementLimit?` create fields, seconds 0–600, placement default 120; only human steps timed; expiry auto-plays — roll + safe robber park + pass, or `choosePlacement`; client countdown with ~15s warning; pause freezes); **pause/end/back-to-lobby** (host-only `pause`/`resume`/`abandon` client messages, server broadcasts `{pause}`/`{resume}`/`{abandon}`, `state.paused` covers re-joiners, `not-host` error); **stats in engine** (`state.stats`: rolls, resReceived, rollHistory ≤10, standings on winner). Tests: placement legality/sequencing + auto-play + stats counters in `engine.test.js`; timer auto-play, pause/resume, abandon in `room.test.js`; placement-drain + clamped `placementLimit` in `index.test.js`/`e2e.test.js`; `bots.test.js` first-roll-7 re-roll case. All 7 suites green.
- [x] post-game stats screen. `renderWin` in `ui.js` now renders `#win-stats` from `state.stats` alone (no server round-trip; works on both the `winner` path and the `abandon` path, local or online via full-state broadcasts): **podium** — full standings 1st–4th (rank + name + score, podium styling, 1st highlighted, each player's color; standings from `state.stats.standings` on a win, derived by score on abandon); **resources received** — per-player × per-resource table (sheep/brick/wood/peanuts/ore) using the resource icon sprite from `render.js`, per-player grand total, the largest total highlighted (`tr.top-res` + "Most:" caption); **most-rolled number** — highest-count die sum from `state.stats.rolls` (number + count) with a small distribution bar chart; **Back to lobby** (reuses the `abandon` seam — local session destroy / online re-lock, via `endKind`) and **Play again** (same players/map/mods). Degrades to the old win message when `state.stats` is missing. Verified: `node --check` all green, all 7 suites pass, headless-Chrome smoke of a short local game rendered the abandon-path stats screen (podium + resource table + buttons; roll bars correctly absent at 0 rolls).
- [x] rules pass: dev cards + random boards + trading + per-roll log (engine-side; owned files
  `engine.js`/`maps.js`/`mods.js`/`bots.js` + their tests — `server/*`, `net.js`, `session.js` untouched by this pass).
  **Dev cards** (25-card seeded deck; buy 1 sheep + 1 ore + 1 peanut; play knight/roadBuilder/yearOfPlenty/vp,
  one per turn; knights count toward the effective army and may move the robber); **random ports** (every board:
  five 2:1 + two 3:1 on seeded coastal slots); **random tiles** (`random` default archetype: full 19-hex multiset
  + seeded desert position; number tokens from the per-game bag); **per-roll log** (`state.log`, capped at 100);
  **opening-draft road rules** (road #1 → second settlement, #2 → first); **post-draft settlement rule**
  (empty corner + own road on it + not adjacent to any settlement/city); **trading rule** (base 4:1;
  port-gated 3:1/2:1 need a settlement/city on the port). Bots: dev buy/play valuation (strategic bots buy cards
  only when useful — aggressive personalities don't hoard knights; dev plays use the low build bar, not the trade bar).
  All suites green: engine 22, bots 6, mods 6, room, index, e2e, net (plus `room.test.js` green after the
  dev-buy fix). One known failure in the OTHER pass's WIP: `web/game/session.test.js` expects a public
  `s.destroyed` property that `session.js`'s `destroy()` only sets as a closure variable.
- [x] UI pass: right-panel **hand** (my resources as compact icon+count stacks, dev cards fanned below;
  other players show dev-card COUNTS only, no faces), **build/buy buttons** (Settlement / City / Road /
  Buy dev card — disabled with cost chips when unaffordable or illegal; click enters placement mode that
  glows ONLY legal cells, with a "no legal" hint; opening draft highlights legal placements only),
  **dev-card play UX** (knight robber-move, roadBuilder edge highlight, yearOfPlenty resource pick,
  VP instant; engine errors surface as toasts), **trade UI** (offer+want, live 4/3/2 cost by my controlled
  ports, disabled when I can't pay), **chat panel** (last ~30, scroll, Enter sends via
  `session.send({type:'chat',text})`, ephemeral buffer from the `on('chat')` subscription), **game-log panel**
  (`state.log`, newest on top, capped ~50), **port icons on the board** (2:1 = the resource icon, 3:1 =
  neutral "any"), **mobile ~390px** (board top; hand+build in a bottom bar; chat/log behind Hand/Chat/Log
  tab sheets; timer/pause/abandon/stats kept), high-res vector board look preserved. Two bug fixes in the
  pass: `render.js` now draws `.edge-halo` for unowned legal road edges (previously only inside the
  owned-roads loop, so a legal-but-unowned edge never glowed); `ui.js` `placementSettlementLegal` now
  rejects MY OWN occupied corner (the engine's `placeSettlement` guard), which had made my first
  settlement a no-op and stalled the opening. Owned files: `web/game/ui.js`, `web/game/render.js`,
  `web/styles.css` (append-only), `web/index.html`. Verified: `node --check` green, all 7 suites pass
  (engine "PASS — 22 tests"), headless-Chrome screenshots at 1440×900 + 390×844 in `docs/`
  (`uipass-desktop.png`, `uipass-mobile.png`, `uipass-mobile-chat.png` + console logs) with a clean
  console and no placement stall. Notes: the UI no longer offers the engine-supported 5-peanut knight
  BUILD — knights come via dev cards (engine keeps the rule; only the dev-card path is surfaced); the old
  640px `.side > .card:has(> #actions)` CSS rule is dead.
- **Next:** stage 5 — VPS wiring: Caddy path, systemd, checkout, verify (main thread, not a subagent).
