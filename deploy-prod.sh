#!/usr/bin/env sh
# Deploy the seal-only (no melt) version to sealprotocol.art.
# It deploys the committed seal repo HEAD, never the melt working tree,
# and refuses to run if HEAD contains melt.
set -eu

HOST="${SEAL_HOST:-pepeshib-vps}"
DEST="${SEAL_PROD_DIR:-/srv/sealprotocol/www}"

cd "$(dirname "$0")"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git show HEAD:index.html > "$tmp/index.html"
git show HEAD:css/app.css > "$tmp/app.css"
git show HEAD:js/app.js > "$tmp/app.js"

if grep -q melt "$tmp/app.js"; then
  echo "refusing: HEAD js/app.js contains melt (prod must stay melt-free)" >&2
  exit 1
fi

ssh -o BatchMode=yes "$HOST" "cp -a '$DEST' '$DEST.bak-$(date +%Y%m%d-%H%M%S)'"

rsync -a --chown=sealprotocol:sealprotocol -e "ssh -o BatchMode=yes" "$tmp/index.html" "$HOST:$DEST/index.html"
rsync -a --chown=sealprotocol:sealprotocol -e "ssh -o BatchMode=yes" "$tmp/app.css" "$HOST:$DEST/css/app.css"
rsync -a --chown=sealprotocol:sealprotocol -e "ssh -o BatchMode=yes" "$tmp/app.js" "$HOST:$DEST/js/app.js"

echo "prod deployed: $HOST:$DEST (seal-only, from HEAD)"
