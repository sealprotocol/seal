# Seal Protocol Specification v1.1

Seal Protocol Specification v1 is inscribed on-chain as `117d3e7825df3e0d738f40a0bf71b1243535a9a2c24a92c832d62068ab4e01b5i0` (block 981118). Version 1.1 does not change any rule of v1. It only makes explicit how an indexer extracts inscriptions (ord 0.29.2), content type, content encoding, delegate, coinbase, cursed inscriptions, the first-wins order by inscription number, independence from the owner, and reorganization behavior. If there is any doubt, a rule of v1 cannot be narrowed by v1.1.

A seal is one inscription. Its text is a Bitcoin block height, a dot, and the lowercase word `seal`.

```
0.seal
```

The first valid inscription of that exact text is the seal of that height. A later copy of the same text is not a seal.

## Rules

### 1. Extraction

1.1 An inscription is read as ord 0.29.2 extracts it. One inscription per envelope, as ord sees it.

1.2 Only a confirmed inscription can be a seal. An inscription in the mempool is not a seal.

1.3 An inscription in a coinbase transaction is not a seal.

1.4 The inscription number must be 0 or greater. A cursed inscription (number below 0) is not a seal.

1.5 The delegate must be empty. An inscription with a delegate is not a seal.

1.6 The content encoding must be empty. An inscription with `gzip` or `br` encoding is not a seal.

### 2. Content type

2.1 The content type must be `text/plain`. Letter case does not matter.

2.2 Parameters after `;` are ignored. `text/plain;charset=utf-8` is `text/plain`.

2.3 Any other content type, such as `text/html` or `application/json`, is not a seal.

### 3. Text

3.1 The body is raw UTF-8 bytes.

3.2 The body must match `^(0|[1-9][0-9]*)\.seal\n?$` with a full match. The match is case sensitive.

3.3 One trailing LF is allowed and names the same height. Nothing else is allowed. No leading or trailing space, no BOM, no CRLF, no two trailing LF, no non-ASCII digits, no sign, no decimal point, and no extra word.

3.4 `0.seal` and `0.seal\n` are the seal of block 0. `00.seal`, `0982226.seal`, `0.Seal`, `0.SEAL`, `0.seal `, `0.seal\r\n`, `0.seal\r`, and `0.seal\n\n` are not seals.

### 4. Height

4.1 The number in the text is a block height N.

4.2 N must be less than or equal to the height of the block in which the inscription is confirmed. A claim of a later height is not a seal.

### 5. First is first

5.1 Inscriptions are read in ord order: block order, then order within the block and transaction.

5.2 Among valid inscriptions with the same N, the one with the lowest inscription number is the seal. Every later valid inscription with the same N is not a seal.

5.3 There is no parent inscription and no second family. Copying this document does not create a seal. Only the text does.

### 6. Owner

6.1 The validity of a seal never depends on the current owner, the format of the owner's address, or any later transfer.

6.2 The owner is recorded as data only.

### 7. Reorganization

7.1 The state follows the best chain at all times.

7.2 If the block that confirmed a seal is reorganized out, the inscription is no longer confirmed and the seal is removed. The index must roll back and re-evaluate the affected heights.

7.3 If a lower-number valid inscription appears on the best chain, it becomes the seal and the previous one is no longer a seal.

## What an indexer stores

For each seal: the inscription id, the height, the confirmation height, the inscription number, and the owner address as data. A second inscription of the same text gets no seal.

## Test vectors

The body is shown escaped. `\n` is a line feed, `\r` is a carriage return, `\uFEFF` is a byte order mark, `\u0660` is an Arabic-Indic zero, and `\uFF10` is a fullwidth zero. The same vectors are in `test-vectors.json`.

| # | Body (escaped) | Content type | Encoding | Delegate | Coinbase | Number | Confirmed | Valid | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `0.seal` | `text/plain` | empty | empty | no | 10 | 971633 | yes | canonical text |
| 2 | `982226.seal` | `text/plain` | empty | empty | no | 11 | 982226 | yes | height equals confirmation |
| 3 | `00.seal` | `text/plain` | empty | empty | no | 12 | 971633 | no | leading zero |
| 4 | `0982226.seal` | `text/plain` | empty | empty | no | 13 | 971633 | no | leading zero |
| 5 | `0.Seal` | `text/plain` | empty | empty | no | 14 | 971633 | no | capital letter |
| 6 | `0.SEAL` | `text/plain` | empty | empty | no | 15 | 971633 | no | capital letters |
| 7 | `0.seal ` | `text/plain` | empty | empty | no | 16 | 971633 | no | trailing space |
| 8 | ` 0.seal` | `text/plain` | empty | empty | no | 17 | 971633 | no | leading space |
| 9 | `0.seal\n` | `text/plain` | empty | empty | no | 18 | 971633 | yes | one trailing LF is allowed |
| 10 | `0.seal\r\n` | `text/plain` | empty | empty | no | 19 | 971633 | no | CRLF |
| 11 | `\uFEFF0.seal` | `text/plain` | empty | empty | no | 20 | 971633 | no | BOM |
| 12 | `\u06600.seal` | `text/plain` | empty | empty | no | 21 | 971633 | no | non-ASCII digit |
| 13 | `\uFF10.seal` | `text/plain` | empty | empty | no | 22 | 971633 | no | fullwidth digit |
| 14 | `-1.seal` | `text/plain` | empty | empty | no | 23 | 971633 | no | negative sign |
| 15 | `+1.seal` | `text/plain` | empty | empty | no | 24 | 971633 | no | plus sign |
| 16 | `1.5.seal` | `text/plain` | empty | empty | no | 25 | 971633 | no | decimal point |
| 17 | `.seal` | `text/plain` | empty | empty | no | 26 | 971633 | no | no height |
| 18 | `1.seal.seal` | `text/plain` | empty | empty | no | 27 | 971633 | no | extra word |
| 19 | `1.bitmap` | `text/plain` | empty | empty | no | 28 | 971633 | no | wrong word |
| 20 | `0.seal` | `text/plain;charset=utf-8` | empty | empty | no | 29 | 971633 | yes | parameter ignored |
| 21 | `0.seal` | `TEXT/PLAIN` | empty | empty | no | 30 | 971633 | yes | case ignored |
| 22 | `0.seal` | `text/html` | empty | empty | no | 31 | 971633 | no | wrong content type |
| 23 | `0.seal` | `application/json` | empty | empty | no | 32 | 971633 | no | wrong content type |
| 24 | `0.seal` | `text/plain` | `br` | empty | no | 33 | 971633 | no | content encoding |
| 25 | `0.seal` | `text/plain` | `gzip` | empty | no | 34 | 971633 | no | content encoding |
| 26 | `0.seal` | `text/plain` | empty | `abc` | no | 35 | 971633 | no | delegate not empty |
| 27 | `0.seal` | `text/plain` | empty | empty | yes | 36 | 971633 | no | coinbase transaction |
| 28 | `3.seal` | `text/plain` | empty | empty | no | -1 | 971633 | no | cursed inscription |
| 29 | `982226.seal` | `text/plain` | empty | empty | no | 37 | 982225 | no | height above confirmation |
| 30 | `971633.seal` | `text/plain` | empty | empty | no | 38 | 971633 | yes | height equals confirmation |
| 31 | `0.seal` | `text/plain` | empty | empty | no | 39 | 971633 | no | first wins: number 10 already holds height 0 |
| 32 | `0.seal\n\n` | `text/plain` | empty | empty | no | 40 | 971633 | no | two trailing LF |
| 33 | `0.seal\r` | `text/plain` | empty | empty | no | 41 | 971633 | no | trailing CR |

For vector 31, the earlier valid inscription is number 10 with the same text `0.seal`. The lower number wins. The later inscription is not a seal.

## Picture

The picture is computed from the block. It is not stored in the inscription.

Use the block hash, the block timestamp, the transaction count, and the height.

Canvas `0 0 160 160`. No background (transparent).

Outer circle, center `80,80`, radius `72`, stroke `#3a2a16`, width `2`. This circle is always present.

Rings follow the first five subsidy eras, the early halvings. `era = floor(height / 210000)`. `rings = max(1, 5 - era)`. Draw `rings - 1` inner circles, center `80,80`, stroke `#c9a227`, width `1.5`, radii `60`, `50`, `40`, `30` from the outside inward. Block 0 has five circles in total. From height `840000` onward, through every later halving, only the outer circle remains.

Arc: `minute = (timestamp % 3600) / 3600`. Start at the top, angle `-π/2`. End at `-π/2 + max(minute, 0.04) × 2π`, clockwise in SVG (sweep flag `1`). Radius `72`. Stroke `#f7931a`, width `3`, round cap. The large-arc flag is `1` when `minute > 0.5`.

Vertical line: clamp the transaction count to `1..7000`. `half = 8 + (count - 1) / 6999 × 54`. Line from `(80, 80 - half)` to `(80, 80 + half)`, stroke `#c9a227`, width `2`.

Squares: take the last 16 hexadecimal characters of the block hash. Each character yields four bits, high bit first. Fill a `9×9` grid from the left five columns, row by row. A bit of `1` lights that cell and its mirror in the right half. Cell column `x`, row `y` is a square of side `10`, centered at `34 + x × 14`, `34 + y × 14`, fill `#f7931a`.

The left five columns are 45 bits. Nine rows, five bits in each row. The mirror copies those bits and adds none. There are `2^45` figures, `35184372088832`. Each figure is one of them. That count is the rarity of the squares. It is the same for every figure. The rule gives no rank and no score.

## Fees and custody

Seal Protocol adds no protocol fee. The only cost is the Bitcoin network fee, paid by whoever sends the transaction. Listing and cancelling are signed messages and cost no network fee; buying and inscribing pay the network fee. An optional support donation (minimum 330 sats, the dust limit) is not required.

The site never holds a seal, a coin, or a key. It builds messages and PSBTs in the browser and asks the wallet to sign them. It never asks for a seed phrase or a private key. The technical note is in `TRANSPARENCY.md`.
