# Crop of Catow — stage 4 deploy (netcup VPS `bobweaver-vps`)

The game gets a real-time multiplayer backend. Everything here runs on the VPS;
**nothing opens a public port** — the Node server binds `127.0.0.1:3101` and Caddy
(the box's only public entry) proxies `/catow/ws` to it.

> Written 2026-12-02 as stage 4 (files only). Stage 5 applies these steps on the box.

## Layout on the box

| Path | What |
|---|---|
| `/opt/crop-of-catow` | git checkout of `Jake-Weaver/crop-of-catow` (branch `main`), owned by `bobweaver` |
| `/opt/crop-of-catow/server` | the ws server; `npm install` puts `node_modules/` here |
| `/etc/systemd/system/catow-ws.service` | the game server (loopback 3101) |
| `/etc/systemd/system/crop-of-catow-pull.{service,timer}` | 1-min pull, mirrors `cropofnow-pull` |
| `/etc/sudoers.d/catow-pull` | lets bobweaver restart the ws service (NOPASSWD) |
| `/etc/caddy/Caddyfile` | the two catow `handle` blocks inside the `cropofnow.com { }` site |

## 1. One-time setup (as root, after `ssh bobweaver-vps`)

```sh
# 1a. Node: verify a Node >= 18 is on PATH (the box may use nvm — find the real path):
which node && node -v
#    If the path isn't /usr/bin/node, use that path in ExecStart below.

# 1b. The checkout (git must run as bobweaver — root gets "dubious ownership"):
mkdir -p /opt/crop-of-catow
cd /opt/crop-of-catow
sudo -u bobweaver git clone git@github.com:Jake-Weaver/crop-of-catow.git .
#    (the deploy key / ssh agent of the service account must reach that repo —
#     cropofnow already pulls the same way; copy whatever auth cropofnow uses)
sudo -u bobweaver npm install --prefix /opt/crop-of-catow/server

# 1c. The websocket server:
cp deploy/catow-ws.service /etc/systemd/system/catow-ws.service
#    edit ExecStart: node path from 1a. Smoke-test before enabling:
sudo -u bobweaver <node> /opt/crop-of-catow/server/index.js
#    (should bind 127.0.0.1:3101; in another shell: curl -s 127.0.0.1:3101/health -> "ok")
systemctl daemon-reload
systemctl enable --now catow-ws.service
systemctl status catow-ws.service        # active (running)

# 1d. The pull timer + the sudoers rule it needs:
cp deploy/crop-of-catow-pull.service deploy/crop-of-catow-pull.timer /etc/systemd/system/
printf 'bobweaver ALL=(root) NOPASSWD: /usr/bin/systemctl restart catow-ws.service\n' \
  > /etc/sudoers.d/catow-pull
chmod 0440 /etc/sudoers.d/catow-pull
systemctl daemon-reload
systemctl enable --now crop-of-catow-pull.timer

# 1e. Caddy (the two blocks inside the existing cropofnow.com { } site — see
#     Caddyfile.catow.snippet; put them BEFORE the site's catch-all handle):
vi /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

## 2. Verify (from any machine)

```sh
curl -I https://cropofnow.com/catow/            # 200 — the game UI
curl -s  https://cropofnow.com/catow/styles.css | head -1   # CSS comes back
# the ws endpoint (needs the box for loopback, or wscat from a box shell):
curl -s http://127.0.0.1:3101/health            # "ok"
# full round trip (on the box):
wscat -c ws://127.0.0.1:3101/catow/ws
> {"type":"create","map":"standard","host":{"name":"Smoke"},"bots":[{"name":"Bee","personality":"balanced","level":"easy"}]}
# <- {"type":"room","code":"XXXXXXXX","you":"h1","state":{...}}
```

In a real browser: open `https://cropofnow.com/catow/` (the lock screen), paste an
8-char code (stage 3 gate still accepts any 8+ chars until stage 5 wires the
server check), hit Start → a game vs a bot streams in; the host's "Share this
link" box shows the `?c=<CODE>` URL to hand to a friend.

## 3. Day-to-day

- **Pushing to `main` deploys:** the pull timer fires within ~1 min. `web/`
  changes are live immediately (Caddy serves the checkout); a `server/` change
  also `npm install`s and restarts `catow-ws` (only when `server/` actually
  changed, per `git diff` in `deploy/pull.sh`).
- **Hand re-deploy:** `sudo systemctl start crop-of-catow-pull.service`.
- **Restart the server:** `sudo systemctl restart catow-ws.service`
  (in-memory rooms are lost — v1 by design).
- **Logs:** `journalctl -u catow-ws.service -n 40`,
  `journalctl -u crop-of-catow-pull.service -n 20`,
  `journalctl -u caddy -n 50`.

## Don'ts

- Never open 3101 (or anything else) to the internet — Caddy stays the single
  public entry (box rule; check `/opt/bobweaver-netcup-setup/PORTS.md`).
- Never run git in `/opt/crop-of-catow` as root.
- Never hand-edit files on the box — the repo is the only source.
