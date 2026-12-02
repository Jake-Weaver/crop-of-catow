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
  - `ports`: 2:1 (a resource) or 3:1 (any) — placed per map archetype.
- **player:** `{ id, name, color, resources{}, settlements:Set, cities:Set, roads:Set, army, reserve[], score }`
  - score = settlements(1) + cities(2); +2 for longest road (≥5) and +2 for largest army (≥3) when those are the max.
  - **win at 10 points.**
- **actions:** `roll` | `moveRobber(hex)` | `build(kind, cell)` (settlement|city|road) | `trade {offer, demand}` | `buy {offer, demand}` | `pass`
- **room:** `{ code, seed, map, mods, players[], bots[], state, turn, winner }`
- **mods:** `{ tradeRatio(2), extraPeanuts, robberLuck, startResources, targetScore }` + named presets.

## WS / room protocol (canonical — stages 3 & 4 MUST match this exactly)
- **Endpoint:** `wss://cropofnow.com/catow/ws` (Caddy proxies `/catow/ws` → `127.0.0.1:3101`).
- **Rooms:** keyed by an 8-char `code`. The **host** creates a room; the server issues the `code`.
  Friends open `cropofnow.com/catow?c=<CODE>` and join with that code.
- **Client → server:**
  - `{ type:"create", seed?, map, mods, host:{name,color}, bots:[{name,personality,level}] }` → host starts; reply `{ type:"room", code, state, you }` (`you` = host player id).
  - `{ type:"join", code, name }` → join (if room exists, not full, not over); reply `{ type:"room", code, state, you }`; else `{ type:"error", error }` with `no-such-room` / `room-full` / `room-over`.
    (Refined in stage 4: `name` is required — re-joining a room re-attaches the same seat when a human of that name exists, so a reconnect by name keeps the seat.)
  - `{ type:"action", action }` → one engine `action` for your turn; server validates + applies + broadcasts.
- **Server → client:** `{ type:"room", code, state, you }` · `{ type:"state", state }` (full state after every applied action) · `{ type:"error", error }` · `{ type:"end" }` (when `state.winner` set).
- **Authoritative turn loop (server owns the `Game`):** after each `state`, whose turn is it?
  - **human** → wait for their `{type:"action"}`. **bot** → server calls `chooseBotAction(bot, game)` from `web/game/bots.js`, applies it, ~1.2s delay.
  - On a 7 / `robberPending`, the current human must `moveRobber` before building (engine enforces).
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

## Status
- [x] scaffold: repo dir, `.gitignore`, `README.md` (If it breaks), `STATE.md`
- [x] stage 3: UI + visuals + gate — `web/index.html`, `web/game/ui.js`, `web/game/render.js`, `web/game/gate.js`, `web/game/session.js`, `web/styles.css`. Local-only play vs bots; share-code gate (`?c=<CODE>`, any 8+ chars accepted locally; a `window.CATOW_GATE.validate` hook is the stage-4 server-validation seam). Verified: `node --check` all green, both test suites pass, headless-Chrome screenshots in `docs/` with a clean console.
- [x] stage 4: real-time backend + deploy artifacts. `server/` (`room.js` = one authoritative `Game` per room — seat order, bot turns on ~1.2s timers via `chooseBotAction`, full-state broadcasts, `{end}` on winner, late-joiner opening deal, reconnect-by-name; `index.js` = ws transport + `GET /health`, in-memory rooms, loopback `127.0.0.1:3101`); `web/game/net.js` = `netSession` implementing the exact `localSession` interface (reconnect with backoff when a code is set); `ui.js` online mode (`?local=1`/`?play=1` stay local; otherwise netSession — host creates + gets a share-link box with `history.replaceState` to `?c=<CODE>`; join errors `no-such-room`/`room-full`/`room-over` re-lock the gate with the reason via `initGate(mount,{forceLock,reason})`; ~5s connect timeout falls back to local + toast); `gate.js` accepts `opts {forceLock, reason}`; `deploy/` artifacts written (not applied — stage 5). Verified: `node --check` all green; `server/room.test.js` + `server/index.test.js` (needs `npm install` for `ws`) + `web/game/net.test.js` all pass.
- **Next:** stage 5 — VPS wiring (main thread, not a subagent) — apply `deploy/DEPLOY.md` on `bobweaver-vps`: confirm node path (≥18), clone + `npm install` in `/opt/crop-of-catow`, install `catow-ws.service` + pull timer + sudoers rule, add the two Caddy `handle` blocks to the `cropofnow.com { }` site, `caddy validate` + reload, verify (`curl -I https://cropofnow.com/catow/`, `/health`, a wscat round-trip, headless-browser `?c=<CODE>`).
