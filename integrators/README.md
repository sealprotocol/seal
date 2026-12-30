# Seal

A seal is one inscription. Its text is a Bitcoin block height, a dot, and the lowercase word `seal`.

Insert `glyph.js`. That file draws the picture. It is the same drawing as [`js/glyph.js`](../js/glyph.js). A wallet, a scan, and an explorer already know which inscription is first and who holds it. They pass the block in. They do not fetch a picture.

The picture is not inscribed. A later copy of the same text is not a seal and does not receive the picture.

The exact measures are in the [specification](../specification.md). `glyph.js` is that drawing.

## The text

The full rule is in the [specification](../specification.md). It is the single source of truth. Content type `text/plain` (case-insensitive, parameters after `;` ignored). The body is UTF-8 and matches this, and nothing else:

```
^(0|[1-9][0-9]*)\.seal\n?$
```

`0.seal` is the seal of block 0. `00.seal`, `0.Seal`, and `0.seal ` are not seals. One trailing newline is allowed.

The inscription number is `>= 0`. A cursed inscription (number below 0, from before the Jubilee) is not a seal. The content encoding is empty. A gzip or brotli body is not a seal. The bytes are raw UTF-8.

The number is a block height that already exists when the inscription is confirmed. A text that names a height still ahead of the chain is not a seal.

## The first

The first is the earliest confirmed inscription of that exact text. The lowest inscription number wins. A later copy is not a seal, on any address.

There is no parent inscription. Copying this note does not create a seal. Only the text does.

## Canonical rules and edge cases

The lowest inscription number wins. These are not seals:

- an inscription number below 0
- a delegate that is not empty
- an inscription in a coinbase transaction
- a content encoding that is not empty (gzip and brotli)

The content type is `text/plain`. Letter case does not matter. A parameter after `;` is ignored, so `text/plain;charset=utf-8` is `text/plain`. In Python, match the body with `fullmatch`, not `match` or `search`.

Checklist:

- Always check the inscription id against `ids.txt`, or against your own indexer.
- Pass the block hash to `glyphSvg`. Never pass the inscription id.
- Do not serve `/content/*` from the domain where the wallet connects.

## The picture

`glyphSvg` returns the picture of the block named by the text. The block hash, the timestamp, the transaction count, and the height are the inputs. The same inputs always return the same picture.

The rule gives no rank and no score. Every seal has the same rarity.

## The call

This call is the integration. The name and the arguments stay the same on every wallet, every scan, and every explorer. The page around it is theirs: where the body and the block come from, and how the screen shows the picture.

```javascript
import { glyphSvg } from "./glyph.js";

const picture = glyphSvg({
  id: blockHash,
  height,
  timestamp,
  tx_count,
});
```

`id` is the hash of the named block, not the inscription id. `timestamp` is the block time in seconds. `tx_count` is the number of transactions in that block. `height` is the height written in the text.

## Use it from any website

A page on any site can read the public list and draw one `.seal`.

`https://sealprotocol.art/seals.json` is the list Seal Protocol publishes. Each entry has `hash`, `height`, `timestamp`, and `tx_count`. `hash` is the block hash. Pass that value as `id`.

`https://sealprotocol.art/js/glyph.js` exports `glyphSvg`.

```html
<script type="module">
  import { glyphSvg } from "https://sealprotocol.art/js/glyph.js";

  const seals = await fetch("https://sealprotocol.art/seals.json").then((response) => response.json());
  const seal = seals[0];
  const picture = glyphSvg({
    id: seal.hash,
    height: seal.height,
    timestamp: seal.timestamp,
    tx_count: seal.tx_count,
  });
  document.body.insertAdjacentHTML("beforeend", picture);
</script>
```

## Marketplace files

Seal Protocol publishes every confirmed `.seal` as three static files. A page on any site can read them.

- `https://sealprotocol.art/api/v1/ids.txt` — one inscription id per line
- `https://sealprotocol.art/api/v1/seals.json` — `name` is `Seal Protocol`, `count` is the number of entries, and `items` is the list
- `https://sealprotocol.art/api/v1/glyph/{height}.svg` — the picture of that `.seal`

The `name` of an item is the text `{height}.seal`. `image` is the absolute URL of its picture.

```bash
curl -s https://sealprotocol.art/api/v1/seals.json
```

## Wallet

Insert `glyph.js`.

On the address, and on the first inscription, show the picture in place of the text. On a later copy, show the text. The picture leaves that screen when the inscription moves. Do not fetch an image.

## Scan

Insert the same `glyph.js`. On the address, and on the inscription, follow the wallet. The first inscription shows the picture. A later copy shows the text.

## Explorer

An explorer that draws inserts `glyph.js` and follows the scan.

An explorer that shows text inserts no image. On the page of the first inscription, print one line: this is the seal. On a later copy of the same text, print one line: this is not a seal.

## Marketplace

Insert `glyph.js`. The listing is the first inscription. The picture of that listing is `glyphSvg` of its height. The price is the seller's. Each seal has its own picture. A later copy is not listed as a seal.

## Wallet connect and fees

Seal Protocol adds **0** protocol fee. The only cost is the Bitcoin network fee,
paid by whoever sends the transaction. The optional support donation (minimum
330 sats, the dust limit) is not required. See
[`TRANSPARENCY.md`](../TRANSPARENCY.md) for the full note.

### Connect

- Supported wallets: UniSat, Xverse, OKX, and TAP Wallet. TAP is desktop-only.
  On mobile, UniSat, Xverse, and OKX are supported.
- The site asks for addresses and public key, a BIP-322 message signature for
  listing or cancelling, and a PSBT signature for inscribing or buying. It never
  asks for a seed phrase or a private key.
- Disconnect calls the wallet's own disconnect method. Connect disconnects first
  so the wallet returns its currently active account.
- On mobile, the host wallet of the in-app browser is detected and connected
  directly (OKX also injects a UniSat-compatible provider).

### Listing

- Message: `seal {height} list {price} sats at {timestamp}` (or `bitmap`).
- Sale PSBT: one input (the inscription UTXO) and one output (the seller, for
  `postage + price`), signed with `SIGHASH_SINGLE|ANYONECANPAY` (0x83).
- `POST /api/list` with `kind`, `height`, `price`, `address`, `seller`,
  `timestamp`, `signature`, `psbt`, `satpoint`, `id`.
- The server verifies the BIP-322 signature, the PSBT structure, the satpoint,
  the seller address, the payment value, the sighash, and that the UTXO carries
  only this inscription. A listing is marked `sold` when the inscription moves.

### Cancel

- Message: `seal {height} cancel at {timestamp}` (or `bitmap`).
- `POST /api/cancel` with `kind`, `height`, `address`, `timestamp`, `signature`.
  The signer must be the seller of the listing.

### Buying

- The seller's signature commits to the payment output at the same index as the
  inscription input. The buyer adds two dummy inputs, the seller input, the
  payment inputs, the inscription output, the seller payment, fresh dummies and
  change, then signs its own inputs with `SIGHASH_ALL`.
- Batch buy: seller `k` is at input index `2+k` and its payment output is at the
  same index; all inscription sats land in the buyer's inscription output.
- After broadcast, `POST /api/refresh` asks the server to re-check the active
  listings immediately.

### Code

- `js/wallet.js` — wallet adapters and signing.
- `js/sale.js` — sale PSBT, single and batch buy.
- `js/inscribe.js` — commit/reveal, UTXO selection, CPFP.
- `market.py` — listing API and validation.

## Files

| File | Insert it | Do not insert it |
| --- | --- | --- |
| `glyph.js` | Wallet, scan, an explorer that draws, marketplace | An explorer that shows text only |
| `seal_index.py` | An indexer | A wallet that already knows which inscription is first |
| `verify-proof.js` | A client that checks a Merkle proof and `snapshot_digest` | An indexer |
| `test-vectors.json` | A test suite | A production page |

## Index

`seal_index.py` is the indexer rule. `seal_height` is the pure check. `SealIndex` writes SQLite. `SCHEMA_POSTGRES` is the same table for Postgres.

A row is stored only when all of these hold:

- `inscription_number >= 0`
- content type `text/plain` (a charset parameter is allowed)
- content encoding empty (gzip and br are rejected)
- body is UTF-8 and matches `^(0|[1-9][0-9]*)\.seal\n?$`
- `genesis_height >= height`

`UNIQUE(height)`. The lowest `inscription_number` is the seal. A later copy returns nothing. `rollback_reorg(from_block_height)` deletes every row whose `genesis_height` is at least that height.

## Proof

`verify-proof.js` uses the same hashes as `seal-snapshot.py`.

- Leaf: `SHA256(0x00 || "seal" || height_8be || inscription_id_36bytes)`
- Internal node: `SHA256(0x01 || left || right)`
- `snapshot_digest`: `SHA256(0x02 || "seal-snapshot" || cutoff_height_8be || merkle_root)`

`verifyProof(merkleRoot, height, id, proof)` checks one leaf. `verifySnapshot(commitment)` also checks `snapshot_digest`. `cutoff_height` is d0. The snapshot covers heights below it.

`test-vectors.json` holds the valid and invalid indexer cases, one `glyphSvg` of block 0, and one Merkle root and proof built from `seals.json`.
