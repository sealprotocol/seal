# SEAL — Wallet, fees and transparency

This note explains how the site uses a wallet, what it signs, and what it costs.
The short version: **no custody, no private keys, no protocol fee**.

## Fees

Seal Protocol adds **0** protocol fee. The only cost is the Bitcoin network fee,
paid by whoever sends the transaction.

| Action | Protocol fee | Network fee | Notes |
| --- | --- | --- | --- |
| Listing | 0 | 0 | A BIP-322 message and a signed sale PSBT. Nothing is broadcast. |
| Cancel | 0 | 0 | A BIP-322 message. Nothing is broadcast. |
| Buy | 0 | Paid by the buyer | One transaction. The seller receives the price plus the inscription's postage. |
| Inscribe | 0 | Paid by the user | Commit and reveal transactions. |
| Support | Optional | Paid by the user | Minimum 330 sats (the dust limit). Can be left off. |

The 330 sats sometimes seen in a commit is the **optional support donation**, not
a protocol fee. `SEAL_FEE_PER_SEAL` is `0` in `js/app.js`; the support address is
`bc1pd7tqhjsuja3xqqaz49ldx9345smj209dzm9sc8wkweje7wty2vjqmuzqs0`.

## No custody

- The site never holds a seal, a coin, or a key.
- It builds messages and PSBTs in the browser and asks the wallet to sign them.
- The server never signs and never broadcasts a transaction without a signature
  from the wallet.
- The wallet is asked for its addresses and public key, a BIP-322 message
  signature for listing or cancelling, and a PSBT signature for inscribing or
  buying. It is never asked for a seed phrase or a private key.

## Wallet connect

- Supported wallets: UniSat, Xverse, OKX, and TAP Wallet. TAP is desktop-only;
  on mobile use UniSat, Xverse, or OKX.
- On mobile, the site detects the host wallet of the in-app browser and connects
  it directly (OKX also injects a UniSat-compatible provider, so the host wallet
  is preferred).
- Disconnect calls the wallet's own disconnect method. Connect disconnects first
  so the wallet returns its currently active account.
- The connection is kept in `sessionStorage` (wallet id, name, addresses). No key
  material is stored.

## Listing and buying

- **Listing**: the seller signs the listing message with BIP-322 and signs a sale
  PSBT with `SIGHASH_SINGLE|ANYONECANPAY`. The PSBT has one input (the inscription
  UTXO) and one output (the seller, for the price plus the postage). The listing
  is stored in `listings.json`. No coin moves until a buyer completes it.
- **Buying**: the buyer's wallet signs the payment inputs. The site merges the
  seller's signature and broadcasts one transaction. The seller is paid at the
  same index as the inscription input, so the seller's signature stays valid.
  The inscription moves to the buyer's ordinals address.
- **Batch buy**: the same rule for several listings in one transaction. Seller
  `k` is at input index `2+k` and its payment output is at the same index; all
  inscription sats land in the buyer's inscription output.
- **Cancel**: a BIP-322 message signed by the seller. The server checks that the
  signer is the seller of the listing.

## Inscribing

- The site builds a commit transaction and a reveal transaction.
- The wallet signs the commit. The reveal is signed by a temporary key generated
  in the browser.
- Both raw transactions are saved before either is broadcast, commit first and
  reveal second.
- If the payment address has only pending coins, the site can spend the pending
  change and raise the commit fee (CPFP) after asking the user. The commit then
  pays enough for the parent and the commit to confirm together.

## What the server checks

Before publishing a listing, `market.py` verifies:

- the BIP-322 signature;
- the sale PSBT has exactly one input and one output;
- the input outpoint matches the satpoint;
- the input is held by the seller address;
- the output pays the seller `postage + price`;
- the input uses `SIGHASH_SINGLE|ANYONECANPAY` (0x83) and is signed;
- the inscription is still at the satpoint, held by the seller, and alone in its
  UTXO (no multi-inscription UTXO).

A listing is marked `sold` when the inscription moves. A cancel must be signed by
the seller.

## Limits

- Inscribing needs confirmed coins unless the user accepts the CPFP prompt.
- Some wallets refuse to sign an input that is not confirmed.
- A listing does not expire; the seller can cancel it.
- The site is not a custodian and cannot recover a key or a seed phrase.
- Testnet and signet modes are for development only.

## Code

- `js/wallet.js` — wallet adapters, connect/disconnect, BIP-322 and PSBT signing.
- `js/sale.js` — sale PSBT, single and batch buy.
- `js/inscribe.js` — commit/reveal, UTXO selection, CPFP.
- `market.py` — listing API and validation.
- `specification.md` — the protocol rule, inscribed on-chain as `117d3e7825df3e0d738f40a0bf71b1243535a9a2c24a92c832d62068ab4e01b5i0` (`text/markdown;charset=utf-8`, sha256 `4d1e60582b8c15f0190a853c305f27bae7ea017657fa7fbe37dbc21fd4f1ab02`).
- `integrators/README.md` — integration notes for wallets and marketplaces.
