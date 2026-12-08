# AGENTS.md

Quick reference for this project. Read this first; it avoids re-investigating
the whole tree.

## What this is

SEAL: one inscription per Bitcoin block height. Only the first inscription of an
exact text `{height}.seal` is valid. The picture is computed from the block
(`js/glyph.js`). There is also a private `.melt` feature.

## Layout

- `Seal/` = the **dev working copy** (seal + melt). Edit here.
- `seal` repo (public, `sealprotocol/seal`) = **production**, seal-only.
- `melt` repo (private, `sealprotocol/melt`, local clone at `../melt`) = backup
  of the dev copy.

## Rule

The melt feature lives **only on dev**. Production (`sealprotocol.art`) must
never contain melt. `deploy-prod.sh` refuses to run if `HEAD` contains melt.

## Git

- Remotes are SSH via alias `github-sealprotocol` (key
  `~/.ssh/id_ed25519_sealprotocol`, GitHub account `sealprotocol`). No token
  needed for push.
- `git status` showing `js/app.js`, `index.html`, `css/app.css`, `watch.py` as
  modified is **expected**: the working tree is the dev copy, `HEAD` is the
  production version. Do not reset it; that would drop the dev work.

## Deploy

- `./deploy-dev.sh` → `/srv/sealprotocol/dev` (`dev.sealprotocol.art`), the
  working tree (seal + melt). Frequent.
- `./deploy-prod.sh` → `/srv/sealprotocol/www` (`sealprotocol.art`), the
  committed `HEAD` (seal-only), with a backup.
- Details in `DEPLOY.md`.

## Server (VPS)

- SSH host `pepeshib-vps` (178.104.30.85), user `root`, key
  `~/.ssh/id_ed25519_hetzner`. No password.
- Web roots: prod `/srv/sealprotocol/www`, dev `/srv/sealprotocol/dev`.
- Caddy: `/etc/caddy/sites/sealprotocol.caddy` (prod),
  `/etc/caddy/sites/dseal-dev.caddy` (dev, basic auth user `seal`).
- `watch.py` runs from root cron every minute: writes
  `/srv/sealprotocol/www/seals.json` and `/srv/sealprotocol/dev/melts.json`
  (`SEAL_MELT`); state in `/srv/sealprotocol/{watch,melt}-state.json`.
- `pending.py` runs as a daemon (user `sealprotocol`): writes
  `/srv/sealprotocol/www/pending.json`.
- Backups: `/srv/sealprotocol/backups/`.

## External APIs (in `js/app.js`)

- Blocks and fees: `mempool.space`, then fallbacks `mempool.emzy.de`,
  `mempool.ninja`, then `blockstream.info`.
- Live blocks: WebSocket `wss://{mempool.space|mempool.emzy.de|mempool.ninja}/api/v1/ws`,
  subscribe `{"action":"want","data":["blocks","mempool-blocks"]}`.
- Inscriptions: `ordinals.com`.
- Polling: blocks/fees every 20s, Inscribed list every 3s.

## Key files

- `js/app.js` — site logic (blocks, fees, inscribed, free inscribe list, melt).
- `js/glyph.js` — seal picture (SVG). `js/bitmap.js`, `js/melt.js` — melt.
- `watch.py` — scans ordinals for confirmed seals and melt; `pending.py` —
  mempool watcher.
- `seals.json`, `pending.json`, `melts.json` — generated data, do not hand-edit.
