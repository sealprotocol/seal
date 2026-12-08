# Deploy

## Rule

The melt feature lives **only on dev**. Production (`sealprotocol.art`) is the
seal-only site and must never contain melt.

## Layout

- This folder (`Seal/`) is the **dev working copy**: seal + melt. Edit here.
- The `seal` repo (public) tracks the **production**, seal-only version.
- The `melt` repo (private) is the backup of the dev copy.

`git status` showing `js/app.js`, `index.html`, `css/app.css`, `watch.py` as
modified is expected: the working tree is the dev copy, `HEAD` is the
production version. Do not "fix" it by resetting; that would drop the dev work.

## Deploy dev

```sh
./deploy-dev.sh
```

Copies the working tree (seal + melt) to `/srv/sealprotocol/dev`
(`dev.sealprotocol.art`). This is the normal, frequent deploy.

## Deploy prod

```sh
./deploy-prod.sh
```

Deploys the committed `HEAD` of the seal repo (seal-only) to
`/srv/sealprotocol/www` (`sealprotocol.art`), after a backup. It refuses to run
if `HEAD` contains melt.

To release new seal changes to prod: commit the seal-only version to the seal
repo first, then run `./deploy-prod.sh`.

## Host

Both scripts use the SSH host `pepeshib-vps` (override with `SEAL_HOST`). No
password: the `id_ed25519_hetzner` key is used.

## Git remote

Both repos push over SSH with the `github-sealprotocol` alias (key
`~/.ssh/id_ed25519_sealprotocol`, GitHub account `sealprotocol`):

- `seal` → `git@github-sealprotocol:sealprotocol/seal.git`
- `melt` → `git@github-sealprotocol:sealprotocol/melt.git`

No token is needed for `git push`.
