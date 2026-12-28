# Crop of Catow

A free, online, multi-player settlement-building board game — players roll dice, collect
resources, build settlements, cities and roads, trade, move a robber, and race to 10 points —
with bots, multiple maps, a live mod panel, and real-time online play. **Peanuts instead of wheat.**

**IP (hard rule):** fully original name + resource set (sheep, brick, wood, **peanuts**, ore, desert).
No third-party trademarked board-game names, artwork, or IP; no *Peanuts*-comic IP (cropofnow brand rule).

## Where it lives
A hidden, share-code-gated link on cropofnow.com:

```
https://cropofnow.com/catow?c=<CODE>
```

Not linked from the cropofnow site, `robots` noindex, and behind an 8-char share code — so it's not
publicly discoverable, but you can hand codes to friends. `https://cropofnow.com/catow` (no code) shows
a lock screen.

## Stack
- **Frontend:** plain static HTML/CSS/vanilla JS (no build step) in `web/`.
- **Backend:** a small Node.js **websocket** server (`server/`) that owns each game room —
  authoritative state, bot turns, share codes.
- **Hosting:** netcup VPS `bobweaver-vps`. Caddy serves the static `web/` at `/catow` and
  reverse-proxies `/catow/ws` to the Node server. A systemd pull timer keeps `/opt/crop-of-catow` on `main`.

## Layout
| Path | What |
|---|---|
| `web/index.html`, `web/styles.css` | Game UI + brand styling |
| `web/game/engine.js` | Deterministic rules: board, dice, production, building, trade, robber, 10-pt win |
| `web/game/maps.js` | 3+ seeded map archetypes (standard / long-coast / desert-heavy) |
| `web/game/mods.js` | Mod config + presets (trade ratios, +peanuts, robber luck, start, target) |
| `web/game/bots.js` | 3 bot personalities, run server-side |
| `web/game/{ui,render,gate}.js` | UI + game loop, SVG board rendering, share-code gate (stage 3) |
| `web/game/session.js` | `localSession` game-driver (stage 3) — the seam stage 4's `net.js` (websocket client) drops in behind |
| `server/index.js` + `package.json` | ws rooms, authoritative loop, bot timers, `/health` |
| `deploy/` | systemd units, Caddy snippet, deploy steps |
| `STATE.md` | Build blueprint + status (read first) |

## Play
1. Open your code link (or `cropofnow.com/catow` to enter a code).
2. Add humans (name + color) and/or bots (pick personality + count).
3. Pick a map + mods, hit start. Real-time via the room code; solo = you vs bots.

## If it breaks

- **Offline since 2026-12-28 (Jake), on purpose.** `/catow` returns 404, and `catow-ws.service` and `crop-of-catow-pull.timer` are stopped and disabled, so pushes don't deploy. To bring it back: uncomment the `catow.caddy` import in the Caddyfile, reload Caddy, then `systemctl enable --now catow-ws.service crop-of-catow-pull.timer`.

**What runs:** a systemd pull timer (`crop-of-catow-pull.timer`, every 1 min) runs
`crop-of-catow-pull.service` as user `bobweaver`, which runs `deploy/pull.sh`:
`git -C /opt/crop-of-catow pull -q --ff-only`, and — **only when the pull changed `server/`** —
`npm install --prefix /opt/crop-of-catow/server` + `systemctl restart catow-ws` (via a NOPASSWD
sudoers rule in `/etc/sudoers.d/catow-pull`). `web/` changes need no restart: Caddy serves that
directory straight from disk. A `catow-ws.service` runs the Node websocket server on
`127.0.0.1:3101` (loopback only — Caddy is the public entry). Caddy serves
`/opt/crop-of-catow/web` at `cropofnow.com/catow` and proxies `cropofnow.com/catow/ws` to the server.

**Where to look first (`ssh bobweaver-vps`)**
```
systemctl status catow-ws.service crop-of-catow-pull.timer caddy
journalctl -u catow-ws.service -n 40            # ws server / node errors
journalctl -u crop-of-catow-pull.service -n 20  # pull errors
sudo -u bobweaver git -C /opt/crop-of-catow log -1
```
Run git in `/opt/crop-of-catow` **as `bobweaver`** (root → "dubious ownership").

| Symptom | Likely cause | Fix |
|---|---|---|
| Push didn't show up | Pull refused (`--ff-only` + local edits/divergence) | `sudo -u bobweaver git -C /opt/crop-of-catow status`; `git reset --hard origin/main` as bobweaver |
| Game loads but no multiplayer / "can't connect" | `catow-ws.service` down or Caddy `/catow/ws` proxy missing | `systemctl restart catow-ws.service`; confirm Caddy `handle /catow/ws` → `reverse_proxy 127.0.0.1:3101` |
| Push changed `server/` but the server didn't pick it up | `pull.sh` only restarts `catow-ws` when the pull touched `server/` — or the restart was blocked (missing sudoers rule, `sudo -n` failed) | `journalctl -u crop-of-catow-pull.service -n 40`; check `/etc/sudoers.d/catow-pull` (NOPASSWD restart for bobweaver); hand-run `sudo systemctl restart catow-ws.service` |
| `catow-ws` crashes at boot / won't stay up | Wrong node path in `ExecStart` (verify with `which node`, needs Node ≥ 18) or `ws` not installed | `journalctl -u catow-ws.service -n 40`; fix the path in `/etc/systemd/system/catow-ws.service`; `sudo -u bobweaver npm install --prefix /opt/crop-of-catow/server` |
| Port 3101 already in use | Another service grabbed it | Pick a new port, update `server` + Caddy snippet together |
| Rooms gone, games reset after a VPS reboot | By design — rooms are in memory (v1, no persistence) | The host starts a fresh game and shares the new link |
| Whole site down / cert error | Caddy or Let's Encrypt issue | `systemctl restart caddy`; check DNS still points at the VPS |
| Lock screen won't open a code | Code typo, or room code not issued by the server | Re-open the exact code link you were sent |
| My turn "played itself" / I missed my move | The room was created with a turn/placement timer (`turnLimit`/`placementLimit`) — a stalled human step auto-plays on expiry (roll + robber park + pass, or the auto-placement pick) | Re-join and play on; a host starting a fresh game can set the limits to `0` (off) |

**Re-deploy by hand:** `sudo systemctl start crop-of-catow-pull.service` (or just push to `main`).
**Restart ws:** `sudo systemctl restart catow-ws.service`. **Don'ts:** this repo is the only source — never
edit files on the server; Caddy is the single public entry (check `PORTS.md` before any change).
