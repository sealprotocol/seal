#!/usr/bin/env sh
# Deploy the dev copy (seal + melt) to dev.sealprotocol.art.
# Run from anywhere; the script uses its own folder as the source.
set -eu

HOST="${SEAL_HOST:-pepeshib-vps}"
DEST="${SEAL_DEV_DIR:-/srv/sealprotocol/dev}"

cd "$(dirname "$0")"

rsync -a --chown=sealprotocol:sealprotocol -e "ssh -o BatchMode=yes" \
  index.html css js how "$HOST:$DEST/"

echo "dev deployed: $HOST:$DEST"
