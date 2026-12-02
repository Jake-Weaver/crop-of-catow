# STATE — Crop of Catow

> Shared blueprint for the build. **Read this first.** Every subagent stage reads it, does its part,
> then flips its box in **Status** and sets **Next**. One stage at a time (local qwen — a parallel
> fan-out OOM'd the 5090 in Nov; a tight sequence is the safe + fastest path).

## Goal
A free, online, multi-player Catan/Colonist-style game — **peanuts instead of wheat** — with bots,
multiple maps, a live mod panel, and real-time online play. Lives at a hidden, share-code-gated link
on cropofnow.com: `https://cropofnow.com/catow?c=<CODE>`.

**IP (hard rule):** original name + resource set (sheep, brick, wood, **peanuts**, ore, desert).
No "Catan" name/art. No *Peanuts*-comic IP (per the cropofnow brand rule).

## Build stages (in order)
1. [x] **Engine + Maps + Mods** — `web/game/engine.js`, `maps.js`, `mods.js` + `engine.test.js`
2. [ ] **Bots** — `web/game/bots.js` (server-side, 3 personalities, adjustable count + difficulty)
3. [ ] **UI + visuals + gate** — `web/index.html`, `ui.js`, `render.js`, `gate.js`, `styles.css`
4. [ ] **Real-time backend + deploy artifacts** — `server/` (Node+ws), `web/game/net.js`, `deploy/*`
5. [ ] **VPS wiring (main thread, not a subagent)** — Caddy path, systemd, checkout, verify

## Shared model (engine, bots, and server MUST agree on this)
- **resources:** `SHEEP, BRICK, WOOD, PEANUTS, ORE, DESERT` (PEANUTS replaces wheat)
- **board:** 19 hexes (rows 3-4-5-4-3). hex = `{ r, q, resource, number, ports: [] }`.
  - `number` 2-12 (standard Catan distribution: 2×1, 3×2, 4×3, 5×4, 6×4, 7×4, 8×3, 9×2, 10×1, 11×2, 12×1) or 0 for desert.
  - `ports`: 2:1 (a resource) or 3:1 (any) — placed per map archetype.
- **player:** `{ id, name, color, resources{}, settlements:Set, cities:Set, roads:Set, army, reserve[], score }`
  - score = settlements(1) + cities(2); +2 for longest road (≥5) and +2 for largest army (≥3) when those are the max.
  - **win at 10 points.**
- **actions:** `roll` | `moveRobber(hex)` | `build(kind, cell)` (settlement|city|road) | `trade {offer, demand}` | `buy {offer, demand}` | `pass`
- **room:** `{ code, seed, map, mods, players[], bots[], state, turn, winner }`
- **mods:** `{ tradeRatio(2), extraPeanuts, robberLuck, startResources, targetScore }` + named presets.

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
- **Next:** stage 2 — bots (`web/game/bots.js`, 3 personalities, adjustable count + difficulty)
