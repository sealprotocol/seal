# Vendored ordinals bundle

`ordinals.bundle.js` is a single, minified ESM bundle of the libraries used to
build inscriptions (commit/reveal) in the browser:

- [`@scure/btc-signer`](https://github.com/paulmillr/scure-btc-signer) — Bitcoin
  transactions and PSBTs.
- [`micro-ordinals`](https://github.com/paulmillr/micro-ordinals) — the ord
  inscription envelope and reveal script.

It is committed (not built at deploy time) so the site stays a static, no-build
project. It is loaded lazily by `js/inscribe.js` only when a user inscribes, so
it does not affect the initial page load.

## Versions

- `@scure/btc-signer` 2.5.0
- `micro-ordinals` 0.4.0
- `@noble/curves` 2.5.0, `@noble/hashes` 2.5.0 (transitive)

## Rebuild

```sh
mkdir -p .vendor-build && cd .vendor-build
npm init -y
npm i @scure/btc-signer@2.5.0 micro-ordinals@0.4.0 @noble/curves @noble/hashes esbuild
cat > entry.js <<'EOF'
export * as btc from "@scure/btc-signer";
export { p2tr_ord_reveal, OutOrdinalReveal } from "micro-ordinals";
EOF
npx esbuild entry.js --bundle --format=esm --minify --target=es2020 \
  --outfile=../js/vendor/ordinals.bundle.js
cd .. && rm -rf .vendor-build
```

Bump the `?v=` on the dynamic import in `js/inscribe.js` after rebuilding so
browsers pick up the new file.
