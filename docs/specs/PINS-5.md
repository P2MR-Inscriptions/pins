<!-- SPDX-License-Identifier: CC0-1.0 -->
# PINS-5: Collections and Provenance

| Field | Value |
|---|---|
| Standard | PINS-5 |
| Title | Collections and Provenance |
| Version | 1.4.0. The construction below is the format. A collection's root, supply, and reserve groups are inputs, not constants of this document. |
| Type | Protocol, normative |
| License | CC0-1.0 |
| Requires | PINS-1, PINS-2, PINS-3, PINS-4 |

> Independent protocol, not affiliated with Qbit or Qbit-Org. Conventions: PINS-1 §2.

## 1. Abstract

PINS-5 lets anyone verify, from chain data alone, that a P2MR Inscription is an authentic item of a
fixed-supply collection. It does not use parent/child P2MR Inscriptions. Authenticity rests on on-chain
commitments made by one **issuer key**: a genesis P2MR Inscription with a Merkle root over all items, a
leaf-list P2MR Inscription and a closing P2MR Inscription. An optional committed random sale order (section 8)
proves that buyers received items in an order fixed before the sale. A collection that has no sale
declares none, and is as authentic as one that does. Everything is final and immutable.

A genesis has one of two schemas. With `pins-collection/1` (section 3) every item has the content type
the genesis names in `item_type`. With `pins-collection/2` (section 3.1) each item has its own content
type, in any format, and the Merkle leaf commits that content type next to the body and the metadata
(section 5.4). Both are read side by side. Neither changes how the other is read.

## 2. Keys

| Key | Role | Custody |
|---|---|---|
| Issuer key `K_iss` | signs the reveals of the genesis, the leaf list, every item, the closing, the price P2MR Inscription (PINS-6 §5.1), the unsold-address commitment (§8.5), and the sale-reveal P2MR Inscriptions | SLH-DSA (PINS-1 F9), generated offline on a dedicated machine that never connects to a network; two encrypted backups in two separate physical places; never on a server; signature count tracked |
| Recovery key `K_rec` | recovery leaf of every commit (PINS-1 §9.3) | same custody as `K_iss`, different key |
| Sale key `K_sale` | owns the items offered in the primary sale and signs listings (PINS-6) | separate from `K_iss`; MAY be kept on a signing machine used only for listings |
| Creator wallet | receives the creator's fixed items (section 8.1) | creator's own P2MR wallet, separate from `K_iss` and `K_sale` |

`K_iss` signs the reveal transactions of the launch, then the closing, the unsold-address commitment and the sale reveal. In the
plan of §6.1 a launch of `supply` items with `batch` items per reveal is `1 + ceil(supply / batch)` reveals, which is 17 for the 10,000-item example. The count follows the batching. It is not a
separate consensus limit, and it stays far under the 2^30 limit of SLH-DSA bounded30.

In a sale that uses procedure 2 of PINS-6 (§6.2), the unsold items move from `K_sale` to the item
script of PINS-6 §6.2.4 before the sale opens, and `K_sale` then holds none. `K_sale` signs that
migration with `SIGHASH_DEFAULT` over the whole transaction, never with `0x83` (PINS-6 §6.2.4 item
1). That script needs the sale signer's hot key and an offline cold key together, and the cold key
alone can sweep it.

## 3. Genesis P2MR Inscription

- Body: the canonical `collection.json` (PINS-4 §6); `content_type` `application/json`.
- Field 5 (PINS-4): a `pins-collection/1` map, keys in this order:

| Key | Type | Meaning | Worked example |
|---|---|---|---|
| `schema` | text | `pins-collection/1` | |
| `name` | text | collection name | set by the collection |
| `supply` | uint | number of items | set by the collection |
| `first` | uint | number of the first item | 1 |
| `name_prefix` | text | item name prefix (section 4) | `Item#` |
| `root` | text | 64 lowercase hex characters. The Merkle root (section 5). Not raw bytes | computed, not fixed here |
| `issuer` | text | 64 lowercase hex characters. The `K_iss` public key. Not raw bytes | |
| `item_type` | text | required `content_type` of items | `image/png` |
| `sale_commitment` | text | OPTIONAL. 64 lowercase hex characters. `SHA256(sale_secret)` (section 8). Not raw bytes. When present it comes right after `item_type`. Without it the genesis declares no sale | |
| `reserve` | map | OPTIONAL. The creator reserve groups (section 8.1). When present it MUST be the last key | |

`root`, `issuer`, and `sale_commitment` are text. Each is 64 lowercase hexadecimal characters (the 32-byte value written in hex). The reference encoder does not wrap them as CBOR byte strings. Readers compare the text.

- The genesis reveal leaf MUST bind `K_iss` (PINS-1 §4.5): it is `<K_iss> OP_CHECKSIGPQC` followed only by data branches (PINS-1 §9.1).
- Its P2MR Inscription ID `G` identifies the collection.
- A reader accepts the map only when its keys are the eight keys from `schema` to `item_type`, in
  that order, then `sale_commitment` if the genesis declares a sale, then `reserve` if it declares
  one. A different key set, another order, or `reserve` in any other position makes the P2MR Inscription
  not a genesis. `sale_commitment`, when present, MUST be 64 lowercase hexadecimal characters of text,
  or the P2MR Inscription is not a genesis. `issuer` MUST equal the key at the start of the
  reveal leaf. `name` MUST be non-empty, `supply` a positive integer, `first` a non-negative integer,
  and `item_type` non-empty.
- `reserve`, when present, is `{ "groups": [ { "trait_type": text, "value": text, "count": uint }, ... ],
  "extra": uint }`. Writers SHOULD write `groups` before `extra`, and `trait_type`, `value`, `count`
  in that order. The reference reader checks only that `reserve` is a map whose `groups` is an array
  of maps with text `trait_type`, text `value` and numeric `count`, and that `extra` is numeric. It
  does not check key order inside `reserve`, ignores other keys inside it, and does not check that
  the counts can be met. A `reserve` that fails those checks makes the P2MR Inscription not a genesis.
  A reserve that cannot be met leaves the genesis and every item's authenticity unchanged. Only the
  reserve and sale-order checks of section 8 fail. The reference inscriber writes no `reserve` key.
- More than one valid genesis can exist, because anyone can inscribe a map of this shape under their own
  key. Authenticity (section 9) is always judged against one chosen `G`. An indexer follows the genesis
  its operator names. The reference indexer takes that from `--genesis <P2MR Inscription id>`. Without it,
  the reference collection view uses the first valid genesis in chain order. Items signed by another
  issuer are not items of `G` either way (section 9, rule 3).
- The genesis map MUST NOT contain `price_bits`, `price_sources`, or `price_time`. There is no public
  market price for native QBT to freeze at launch. The price is a separate P2MR Inscription (PINS-6 §5.1),
  published after the genesis and before the sale opens. A genesis that includes any of those three keys is
  not valid.

### 3.1 Genesis with a content type per item (`pins-collection/2`)

- Body: the canonical `collection.json` (PINS-4 §6); `content_type` `application/json`, as in section 3.
- Field 5: a `pins-collection/2` map, keys in this order:

| Key | Type | Meaning |
|---|---|---|
| `schema` | text | `pins-collection/2` |
| `name` | text | collection name |
| `supply` | uint | number of items |
| `first` | uint | number of the first item |
| `name_prefix` | text | item name prefix (section 4) |
| `root` | text | 64 lowercase hex characters. The Merkle root over the leaves of section 5.4 |
| `issuer` | text | 64 lowercase hex characters. The `K_iss` public key |
| `sale_commitment` | text | OPTIONAL, as in section 3. When present it comes right after `issuer` |
| `reserve` | map | OPTIONAL, as in section 3. When present it MUST be the last key |

There is no `item_type`. Every other rule of section 3 applies to this map in the same words: the
reveal leaf, the genesis ID `G`, the checks of each key, the form of `reserve`, the choice between
several valid maps, and the three price keys that are not allowed. A reader accepts the map only when
its keys are the seven keys from `schema` to `issuer`, in that order, then `sale_commitment` if the
genesis declares a sale, then `reserve` if it declares one. A map with an `item_type` key is not a
`pins-collection/2` genesis.

The schema text decides which section reads a map. A `pins-collection/1` map is read only by section 3
and a `pins-collection/2` map only by this section, so no map is the genesis of a collection under
both. A reader of `pins-collection/1` alone does not see a `pins-collection/2` collection, and reads every
`pins-collection/1` collection exactly as before.

The leaf list (section 6), the closing (section 7), the reserve and the sale (section 8) and the price
P2MR Inscription (PINS-6 §5.1) work for a `pins-collection/2` genesis as written, with its `root`. The
price schema stays `pins-price/1`.

## 4. Items

Item `n` (`first ≤ n < first + supply`) is one P2MR Inscription whose:

- body is the canonical image (PINS-4 §5), `content_type` = `item_type`;
- field 5 is a `pins-item/1` map (PINS-4 §3) whose `meta.name` is `name_prefix` followed by the
  decimal number `n` with no leading zeros (for example `Item#1`);
- reveal leaf binds `K_iss` (PINS-1 §4.5).

For a `pins-collection/2` genesis (section 3.1) the first rule is different. The body is any bytes,
exactly as inscribed, and nothing is canonicalized. `content_type` is any value the issuer writes in
field 1, written once and not empty. Writers SHOULD write an ASCII MIME type (PINS-1 §5.1.1). The item MUST NOT carry
`content_encoding` (PINS-1 field 9) or `delegate` (field 11), because the leaf does not commit either.
Each item fits in one standard reveal with its envelope (PINS-1 §9.5). The two other rules are the same.

Items carry no reference to `G`. The number `n` read from the name is cross-checked by the Merkle
leaf, which commits to `n`. Items MUST be inscribed after `G` in chain order. The whole supply is
inscribed at launch, in batches (PINS-1 §9.4), in increasing number order.

## 5. Merkle commitment

### 5.1 Construction

```
leaf_n   = SHA256( u32be(n) || SHA256(body_n) || SHA256(meta_n) )     # 68-byte preimage
parent   = SHA256( left || right )                                     # 64-byte preimage
```

- `body_n`: the exact inscribed body (canonical PNG bytes);
- `meta_n`: the exact inscribed field 5 bytes (canonical CBOR, PINS-4 §2);
- leaves are ordered by `n` ascending, from `first` to `first + supply - 1` (positional, never sorted);
- a level with an odd number of nodes duplicates its last node (`parent = SHA256(x || x)`);
- `root` is the single node of the top level.

The reference code has one implementation of the leaf, the root and the proof: `packages/protocol/merkle.mjs`.
The inscriber, the indexer and the collection builder all call it. Test vectors for it are in
[vectors](vectors/README.md). Leaves
and internal nodes are domain-separated by preimage length (68 vs 64 bytes). The duplicated-last-node
ambiguity (two trees with the same root) cannot be exploited because `supply` is fixed in the genesis
and every leaf commits to its own number: a proof for a position `≥ supply` or a leaf whose number
does not match its position MUST be rejected.

### 5.2 Root

The root is the top node of §5.1 over that collection's items. It is written in the genesis.
This document does not fix a root, a supply, or a manifest. The operator computes the root from
the zip and puts the same hex in the collection profile. The inscriber refuses a profile root
that does not match the zip.

### 5.3 No circular dependency

The genesis ID depends on the genesis commit, which commits to `root`, so an item that carried the genesis
ID could not be part of the leaf hash. Items contain no collection reference, so the leaf hashes the whole
inscribed metadata and body and there is no circularity.
Indexers link an item to its collection through the issuer key and the leaf, not through a field.

### 5.4 Leaf of a `pins-collection/2` item

The leaf of item `n` of a `pins-collection/2` genesis also commits its content type:

```
leaf_n   = SHA256( u32be(n) || SHA256(type_n) || SHA256(body_n) || SHA256(meta_n) )   # 100-byte preimage
```

- `type_n`: the raw bytes of the first field 1 value, as stored (PINS-1 §5.1.1). This is the value of
  PINS-2 §4.4 before its two escapes. Nothing is trimmed, lowercased or decoded;
- `body_n` and `meta_n`: as in section 5.1, except that `body_n` is not a canonical image: it is the body
  as inscribed;
- inner nodes, the odd-level rule, the order of the leaves and the root are those of section 5.1.

The three preimage lengths, 100 for this leaf, 68 for the leaf of section 5.1 and 64 for an inner node, keep
the three apart. The same body and metadata under two content types have two different leaves, so an
item cannot be shown as another type than the one fixed at launch. Reference: `leafHashV2` in
`packages/protocol/merkle.mjs`. Test vectors: TV5-8.

## 6. Leaf-list P2MR Inscription

- Body: `leaf_first || … || leaf_last` (32 × supply bytes; 320,000 bytes for 10,000 items, inside one
  standard reveal); `content_type` `application/octet-stream`. The leaves are those of section 5.1 for a
  `pins-collection/1` genesis and those of section 5.4 for a `pins-collection/2` genesis.
- Field 5: OPTIONAL. When present it is `{ "schema": "pins-leaflist/1", "root": bytes(32) }`, keys in
  that order, where `root` is a CBOR byte string (not the hex text of section 3) equal to the genesis
  `root`. The leaf list on mainnet has no field 5: its envelope carries `content_type`
  (`application/octet-stream`) and `pointer` (PINS-3) and nothing else. The reference inscriber
  writes no field 5, and writers SHOULD follow it.
- Reveal leaf binds `K_iss` (PINS-1 §4.5). It is inscribed in the reveal transaction of the
  genesis, after it (genesis first). On mainnet the genesis is `i0` and the leaf list is `i1`.
- Lets anyone check any item with one lookup (offset `32 × (n - first)`), without Merkle proofs.

The reference indexer takes as the leaf list of `G` the first P2MR Inscription, in chain order, that is not
`G` and that:

1. is in the same transaction as `G`, and its reveal leaf binds `issuer` (PINS-1 §4.5)
   (`issuer` from `G`);
2. has `content_type` `application/octet-stream` and a body of exactly `32 × supply` bytes;
3. is not a `reinscription` and not `opaque`;
4. has no field 5, or a field 5 that meets the form above, and
5. has a body whose 32-byte leaves fold, by section 5.1, to the `root` of `G`.

The reference indexer does not check the order of the two P2MR Inscriptions inside the transaction. It
looks for the leaf list only in the transaction of `G`. A leaf list inscribed elsewhere is not found.
A wrong field 5 excludes that candidate, and an absent one does not.

### 6.1 Funding the launch

A launch inscribes the genesis reveal (collection document plus the leaf list) and then the items, `batch`
items per reveal, so `1 + ceil(supply / batch)` reveals. Each reveal spends its own commit output. The
steps and measurements below are for one example, 10,000 items with 625 per reveal: the genesis reveal
and 16 reveals of 625 items, 17 reveals in all. `batch` is an inscriber setting. It is not on chain.

1. Build the 17 commit roots.
2. Broadcast one fan-out transaction that pays those 17 commit outputs. Its change output is last,
   so it does not sit in front of a commit.
3. Confirm the fan-out. One confirmation is enough for the reveals to stop being its descendants.
4. Broadcast all 17 reveals. They spend confirmed outputs, so they do not share an unconfirmed
   ancestor and the 404,000-byte descendant limit does not join them together.
5. Mine them. A block holds at most 2,000,000 weight. In the regtest run each block took 5 reveals
   (block weights 1,779,919, 1,830,674 and 1,820,204) and the last block took the remaining 2
   (weight 733,422), so the 17 reveals took 4 blocks. Which blocks include the reveals is up to the
   miners, and a launch can take more blocks (section 6.2). The fan-out is one more block when it is
   not already confirmed.

Example measurements, from one regtest run on 2026-11-04 against a Qbit Core development build
(`b27130a7b913de6516cd172a952cb70776f00d0c`). This is not the mainnet record. Section 6.2 has that.

| Piece | Bytes in the regtest run |
|---|---|
| Fan-out (17 commit outputs plus change) | 4,548 |
| 17 reveals | 6,170,171 |
| Total | 6,174,719 |

All 17 reveals were in the mempool together (`getmempoolinfo` `size` 17, `bytes` 6170171) and all
were mined. Their fees were 1 bit per byte (`total_fee` 0.06170171 QBT).

| Fee rate | Fee for the 6,174,719 bytes of the regtest run |
|---|---|
| 1 bit/vB | 6,174,719 bits = 0.06174719 QBT |
| 5 bits/vB | 30,873,595 bits = 0.30873595 QBT |
| 10 bits/vB | 61,747,190 bits = 0.61747190 QBT |

The minimum relay fee is lower (250 bits per kvB). Postage is not part of this fee.

A second large reveal that spends the same unconfirmed parent is still rejected. The regtest probe
recorded `too-long-mempool-chain, exceeds descendant size limit for tx 459f4ebaf47fbfe17b04d2ec8ddbee99c62d2ac1737dd28b69c11296dd456a16 [limit: 404000]`.

### 6.2 Mainnet record

The first launch on mainnet is the public example collection Flatbits (genesis `15d6f9c48865b579f7d1144e4d2d71d905c6fe04458bebc814052a3e39a07784i0`, [example](../examples/flatbits.md)). It used the plan of section 6.1 with 10,000 items and 625 per reveal. These figures were read from the
chain on 2026-11-12 (`mempool.qbit.org`). Fees are 1 bit per byte for every reveal.

| Transaction | Block | Bytes | Fee in bits |
|---|---|---|---|
| Fan-out (17 commit outputs plus change) | 161947 | 4,548 | 4,625 |
| Genesis reveal: the genesis `i0` and the leaf list `i1` | 161948 | 326,392 | 326,392 |
| 16 item reveals of 625 items each | one reveal in each of 16 of the 23 blocks 161949 to 161971 | 345,083 to 372,817 each, 5,844,107 together | 5,844,107 together |
| **Those 18 transactions** | | **6,175,047** | **6,175,124** |

The genesis reveal is 328 bytes larger than in the regtest run (326,392 against 326,064). The fan-out
has the same size as in the regtest run, and the 16 item reveals have the same range and total. The
fee of the fan-out is 77 bits above its size. The 17 reveals were not mined together: they took 17
blocks in a span of 24 (161948 to 161971).

## 7. Closing P2MR Inscription

- Body: empty or a short text; field 5: `{ "schema": "pins-close/1", "root": bytes(32), "count": supply }`.
- Reveal leaf binds `K_iss` (PINS-1 §4.5).
- SHOULD be inscribed right after the last item batch is confirmed. After it is confirmed, no new
  P2MR Inscription can become an authentic item, even one signed by `K_iss`.
- It MUST NOT contain `sale_secret` (that would reveal the sale order before the sale; see §8).

The reference indexer takes as the closing of `G` the first P2MR Inscription, in chain order (PINS-2 §4.1),
that comes after `G`, whose reveal leaf binds `issuer` (PINS-1 §4.5), that is not a
`reinscription` and not `opaque`, and whose field 5 has exactly the keys `schema`, `root` and `count`,
in that order. `schema` is `pins-close/1`, `root` is a 32-byte byte string equal to the `root` of `G`,
and `count` is an unsigned integer equal to `supply`. It sets no condition on the content type or the
body. A P2MR Inscription that comes after the closing in chain order is not an item of `G`.

## 8. Creator reserve and sale order

This section applies to a genesis that carries `sale_commitment`. A genesis without it declares no
sale. For it there is no sale secret, no sale reveal, no sale order and no price (PINS-6 §5.1). A
P2MR Inscription that looks like a sale reveal or a price P2MR Inscription for such a genesis is not read, and
no check of this section runs. A `reserve` key on such a genesis is accepted, and no selection is run
for it. Authenticity (section 9) does not depend on any of it.

### 8.1 Reserve

A collection does not have to reserve a numeric id range. Before launch it fixes an ordered list of
groups. Each group is a `trait_type`, a `value`, and a `count`, plus a count of extra items taken
from whatever is left. Those values are collection configuration. This document does not list them.

Where an indexer gets the groups:

1. A genesis MAY declare them in its `reserve` key (section 3). When it does, those groups are used.
2. Otherwise they come from configuration given to the indexer. The reference indexer takes a
   collection profile (`--collection`) and uses it only when its `name`, `supply`, `first`,
   `name_prefix`, `item_type` and `root` equal those of the genesis. A `pins-collection/2` genesis has no
   `item_type`, so no profile matches it: its groups are declared in the genesis (case 1), or there are
   none (case 3).
3. With neither, the reserve set cannot be derived from chain data. The reference indexer then treats
   every item as part of the sale set.

The genesis inscribed on mainnet has no `reserve` key, so for it the groups are configuration (case 2).

The protocol fixes no reserve size and no group size. The reserve has as many items as the groups
and the extra count of the collection add up to. A tool that builds or checks a launch takes that
number from the collection's own groups, and never from a built-in value.

The creator reserve is the set chosen by §8.3. The creator keeps those items. At launch they are sent
to the creator's wallet. That assignment is public, and that is intended. The items not reserved are
the sale set, held by `K_sale` (in a procedure-2 sale, by the item script of PINS-6 §6.2.4 once
the items are migrated). What the creator later does with the reserve is out of scope.

### 8.2 Secret

1. The issuer draws a 32-byte random `sale_secret` and puts `SHA256(sale_secret)` in the genesis
   as `sale_commitment`. The reserve ranking uses `sale_secret` itself. It does not use a future
   block hash, so the reserve can be assigned at launch.
2. `H_seed` = height of the block confirming `G` + 6.
3. `sale_seed = SHA256(sale_secret || blockhash(H_seed))`. The block hash is 32 bytes in internal
   byte order (the header hash, not the reversed display hex). This mixed seed is used only for the
   sale permutation (§8.4). The issuer cannot choose the block hash and cannot change `sale_secret`.

`sale_secret` MUST stay secret until the sale-reveal P2MR Inscription (§8.5). The issuer knows it from
the moment it is drawn. Buyers MUST be told that. Anyone who learns it before close can compute the
sale order once `H_seed` is known and can time purchases.

### 8.3 Reserve selection

```
rank(n) = SHA256( sale_secret || 0x01 || uint32be(n) )
```

`n` is the item number (`first ≤ n < first + supply`). Ranks are compared as unsigned 32-byte strings. A tie keeps the
lower `n`.

For each group, in that fixed order: drop items already reserved, keep items whose metadata
has that exact `trait_type` and `value`, sort them by `rank(n)`, and take the first `count`.
Then sort the items not yet reserved by the same rank and take the extra count, the lowest ranks.
Those items are the reserve. The rest are the sale set.

The byte `0x01` is the reserve domain. It MUST NOT be reused as the sale order. Items that just miss
a group have low ranks; sorting the sale by the same rank would place them at the front.

The group order is normative. An item that matches two groups is claimed by the earlier group when its
rank falls inside that group's take. The order changes which items are reserved, so the collection
fixes it before launch.

Reference: `selectReserve` in `packages/protocol/reserve.mjs`. The dummy seed
`PINS RESERVE TEST SEED!!NOT REAL` (32 ASCII bytes) is a test vector only, not the launch secret.

### 8.4 Sale permutation

```
a = sale item numbers, ascending
ctr = 0
def draw():                                          # 64-bit unsigned integer
    x = first 8 bytes of SHA256(sale_seed || 0x02 || uint32be(ctr)), big-endian
    ctr += 1
    return x
for i = len(a) - 1 down to 1:
    m = i + 1
    limit = 2^64 - (2^64 mod m)
    repeat x = draw() until x < limit                # rejection sampling, no modulo bias
    j = x mod m
    swap a[i], a[j]
order = a                                            # order[0] is sold first
```

`sale_seed` is the mixed seed from §8.2. The byte `0x02` keeps this draw off the reserve ranking.
Reference: `saleOrder` in `packages/protocol/reserve.mjs`.

The k-th primary sale, in chain order of the sale transactions, MUST deliver `order[k]`.

That rule is for a sale that uses procedure 1 of PINS-6 §6. A sale that uses procedure 2, the
committed purchase (PINS-6 §6.2), is ordered by its assignments, in the order the sale signer makes
them: each assignment of `q` items MUST take the first `q` items of `order` that are free. An item is
free until it is assigned, and an assigned item is never free again. If the delivery that held it
dies (PINS-6 §6.2.10), the item is withdrawn: it is not offered again, the sweep at close moves it to
`unsold_address`, and the sale record marks it `freed` (PINS-6 §6.2.14). This differs from procedure
1, where an item of a sale that disappears in a reorganization is offered again. A commitment that
is refunded without an assignment takes no item. The permutation, the seed and `order` are the same
for both procedures.

### 8.5 Sale reveal, unsold items

The protocol fixes no sale length. A collection with a sale decides how long it lasts and tells its
buyers. No field of the genesis or of any P2MR Inscription declares a length, and no indexer measures one.
The sale ends when the issuer closes it, and the sale reveal below is the public mark of that close.

At close the issuer publishes a separate P2MR Inscription. Field 5 is
`{ "schema": "pins-sale-reveal/1", "root": bytes(32), "sale_secret": bytes(32) }`.
The reveal leaf binds `K_iss` (PINS-1 §4.5). Anyone checks `SHA256(sale_secret)` against
`sale_commitment`, rebuilds the reserve and `order`, and compares `order` with the sale transactions.
For a sale that uses procedure 2, the issuer also publishes the sale record of PINS-6 §6.2.14, and
the comparison is made against the assignments it lists and the deliveries on chain. No field of the
sale reveal changes.

The reference indexer takes as the sale reveal of `G` the first P2MR Inscription, in chain order, that
comes after `G`, whose reveal leaf binds `issuer` (PINS-1 §4.5), that is not a `reinscription`
and not `opaque`, and whose field 5 has exactly the keys `schema`, `root` and `sale_secret`, in that
order. `schema` is `pins-sale-reveal/1`, `root` is a 32-byte byte string equal to the `root` of `G`, and
`sale_secret` is a 32-byte byte string whose SHA-256 equals `sale_commitment`. A P2MR Inscription whose
body is the bare secret is not a sale reveal. It sets no condition on the content type or the body.

Unsold sale items are then transferred to `unsold_address`, a P2MR address used only for that.
The address is an input of the collection, and this document names none. Before close, the issuer MUST commit it in
another P2MR Inscription, field 5
`{ "schema": "pins-unsold-address/1", "root": bytes(32), "address": text }`.
That P2MR Inscription is the commitment. The issuer key signs it: its reveal leaf binds
`K_iss` (PINS-1 §4.5). Its field 5 has exactly the keys `schema`, `root` and `address`, in that order.
`schema` is `pins-unsold-address/1`, `root` is a 32-byte byte string equal to the `root` of `G`, and `address` is
the bech32m text of a witness-v2 P2MR address of the network of `G`.

The commitment of `G` is the first P2MR Inscription, in chain order (PINS-2 §4.1), that comes after `G`, whose
reveal leaf binds `issuer` (PINS-1 §4.5), that is not a `reinscription` and not `opaque`, and whose field 5
is such a record. A later one is ignored, so the commitment is never replaced. "Before close" means that the
commitment is confirmed before the sale reveal, in chain order: a record that comes after the sale reveal is not a
commitment before close. Reserve items already in the creator's wallet are not part of this transfer.

The reference indexer does not read the `pins-unsold-address/1` commitment, and it does not compare
sale transactions with `order`. A reader of the chain makes both checks. `unsoldCommitmentOf` in
`packages/sale/unsold.ts` reads the commitment by the rule above.

## 9. Authenticity rule

A P2MR Inscription `I` is the authentic item `n` of collection `G` if and only if all hold:

1. `G` is a genesis P2MR Inscription as in section 3, not `opaque`, with a well-formed `pins-collection/1`
   map;
2. `I` is confirmed after `G` in chain order (PINS-2 §4.1) and before the closing P2MR Inscription of `G`,
   if one exists (section 7);
3. `I`'s reveal leaf binds `issuer` (PINS-1 §4.5), `issuer` taken from `G`;
4. `I`'s `content_type` equals `item_type`, and `meta.name` is `name_prefix` + decimal `n` with
   `first ≤ n < first + supply`;
5. `leaf_n` computed from `I` (section 5.1) equals leaf `n` of `root` (via the leaf list or a Merkle
   proof);
6. `I` is not a `reinscription` and not `opaque`;
7. `I` is the first P2MR Inscription in chain order satisfying 1–6 for this `n`.

For a `pins-collection/2` genesis, rules 4 and 5 are those of section 9.1.

Copies of the images inscribed by anyone else fail rule 3. Further P2MR Inscriptions of the same item by the
issuer fail rule 7. The closing P2MR Inscription freezes the set.

The reference indexer checks rule 5 against the leaf list (section 6). A Merkle proof against `root`
(PINS-5 §5.1) gives the same answer, and no P2MR Inscription carries one.

### 9.1 Items of a `pins-collection/2` genesis

Rules 1 to 3, 6 and 7 above hold as written, with `G` a genesis of section 3.1. Rules 4 and 5 become:

4. `I` has field 1 exactly once, with a value that is not empty: it carries no `duplicate_field` flag
   (PINS-1 §7.2). `I` has no field 9 (`content_encoding`) and no field 11 (`delegate`). `meta.name` is
   `name_prefix` + decimal `n` with `first ≤ n < first + supply`;
5. `leaf_n` computed from `I` by section 5.4 equals leaf `n` of `root` (via the leaf list or a Merkle
   proof).

No content type is compared with the genesis: the leaf already fixes it. An item inscribed with
another content type than the one in its leaf fails rule 5, and the piece stays open for the first
P2MR Inscription that matches (rule 7). The reference indexer reads a `pins-collection/2` genesis when it
is started with `--schema pins-collection/2`, and then reports the content type of each piece. Test
vectors: TV5-9 and TV5-10.

## 10. Security considerations

- Loss of `K_iss` before the launch ends stops the launch; the two backups are therefore REQUIRED.
- Theft of `K_iss` before closing allows inscribing missing numbers only; rule 7 protects items
  already inscribed. Closing right after the last batch removes this window.
- `K_sale` compromise exposes unsold inventory, not provenance.
- The issuer knows `sale_secret` from launch. The reserve set is visible because those items sit in
  the creator's wallet. The sale order stays hidden from everyone else until the reveal, except the
  issuer, who can compute it once `H_seed` exists. The check in §8.5 makes a deviation visible after
  close. It cannot stop the issuer from buying items through other addresses. Buyers MUST be told.
- In a procedure-2 sale (PINS-6 §6.2) the commitment fixes the payment and the refunds on chain, but
  not which items the delivery carries. That rests on the sale signer's signature, and the check of
  §8.5 shows a deviation after close (PINS-6 §6.2.15). The unsold items wait in outputs that need
  the hot key of the signer and an offline cold key together, and the cold key alone can sweep them.
  A theft of the cold key is a loss of every unsold item, so it is made and backed up offline. A
  theft of the hot key is limited, not ended, by the kill switch (PINS-6 §6.2.10, §8).

## 11. Test vectors

| Vector | Content | Result |
|---|---|---|
| TV5-1 | Root for a 5-item toy collection (odd-level duplication) | `vectors/merkle-root.json` |
| TV5-2 | Root of a caller-supplied item set, computed by §5.1 | `vectors/authenticity.json`, `item_set_root`: three items with body, metadata, leaf, the leaf list and the root |
| TV5-3 | Forged copy signed by another key rejected | `vectors/authenticity.json`: a byte-for-byte copy of item 2 inscribed first by another key is not an item, and the issuer's own item 2 afterwards takes the piece. A copy of item 2 by the issuer key with another body is not authentic either |
| TV5-4 | Item inscribed after closing rejected | `vectors/authenticity.json`: items 1 and 2, the closing P2MR Inscription, then item 3: piece 3 stays empty. The same P2MR Inscriptions without the closing make item 3 authentic |
| TV5-5 | Reserve set for the dummy seed in §8.3. Digest `a4c10796…6c193d`. Not the launch secret | `selectReserve` in `packages/protocol/reserve.mjs`, `vectors/reserve.json` |
| TV5-6 | Leaf of one item from its body and metadata hashes | `vectors/merkle-leaf.json` |
| TV5-7 | Sale order of ids 1..5 with `sale_secret` 32×`0x11` and block hash 32×`0x22` is `1,3,4,5,2` | `saleOrder` in `packages/protocol/reserve.mjs`, `vectors/reserve.json` |
| TV5-8 | Leaf of a `pins-collection/2` item from its content type, body and metadata hashes, next to the section 5.1 leaf of the same item | `vectors/merkle-leaf-v2.json` |
| TV5-9 | `pins-collection/2` genesis maps accepted and refused, and how a `pins-collection/1` reader takes each one | `vectors/genesis-v2.json` |
| TV5-10 | Eight items of eight content types; a wrong content type; `content_encoding`; `delegate`; field 1 repeated, empty or missing; a leaf list of section 5.1 leaves | `vectors/authenticity-v2.json` |

## 12. Copyright

This document is placed in the public domain under CC0-1.0.

## 13. Collection names (derived view)

This section defines a derived view. It does not change which P2MR Inscriptions are valid, their numbers, locations, owners or flags, or the state hash of PINS-2 §4.4.

**13.1 Valid genesis.** For this section, a P2MR Inscription is a valid collection genesis if and only if all of these hold:

1. Its content type is exactly `application/json`.
2. It has no `reinscription` flag and no `opaque` flag, and it has a field 5.
3. Field 5 is canonical CBOR (PINS-4 §2.1) and decodes to a map.
4. The `schema` value is `pins-collection/1` or `pins-collection/2`, and the map has none of `price_bits`, `price_sources` and `price_time`.
5. The keys are exactly the keys of that schema, in order: for `pins-collection/1`, `schema`, `name`, `supply`, `first`, `name_prefix`, `root`, `issuer`, `item_type`; for `pins-collection/2`, the same without `item_type`. `sale_commitment` MAY follow the last of those keys, and `reserve` MAY be last.
6. `name` is text and not empty. `supply` is an integer from 1 to floor((2^53 - 1) / 32). `first` is an integer from 0 to 2^53 - 1. `name_prefix` is text. `item_type`, for `pins-collection/1`, is non-empty text. `root` and `issuer` are text of 64 lowercase hexadecimal characters. The reveal leaf binds `issuer` (PINS-1 §4.5). `sale_commitment`, when present, is text of 64 lowercase hexadecimal characters. `reserve`, when present, is a map whose `groups` is an array of maps with text `trait_type`, text `value` and integer `count`, and whose `extra` is an integer; each `count` and `extra` is from -2^53 to 2^53 - 1.

The name is the `name` value of field 5. The body is not read. A repeated key takes its last value (PINS-4 §2.1 rule 8).

**13.2 Name key.** The name key of a name is computed with the Unicode 17.0.0 tables published with this specification, as follows:

1. NFKC;
2. the lower case of each code point, with no context rule and no locale condition;
3. NFKC;
4. remove every code point with the property White_Space;
5. NFKC;
6. replace every U+03C2 by U+03C3.

Two names have the same key if and only if the results are equal, code point by code point. An implementation MUST NOT use a platform normalization or case function. If the result is empty, the genesis has no name key.

The tables are the exported values of `packages/indexer/name-key-tables.ts`, generated from the Unicode 17.0.0 Unicode Character Database. Each SHA-256 is over the UTF-8 bytes of the exported string; for `WHITE_SPACE`, over the decimal code points joined by commas, in table order.

| Table | Content | SHA-256 of the shipped table |
|---|---|---|
| `DECOMPOSITIONS` | decomposition mappings, compatibility and canonical | `5d6f18ddefc399500d371c611a05b5c55fe56176232316b5202160b2303ef71d` |
| `COMBINING_CLASSES` | canonical combining classes other than 0 | `c39751d302f7e7a85ee38805a2101ac3dbf25c75c77bde986bab049e4e991558` |
| `COMPOSITIONS` | primary composites | `3e5962bc0a87ffdcd25f6bfc4088d1575869e8b1ba725dfd0957fbd4b99f5735` |
| `LOWER_CASE` | lower case of each code point | `ebbd56bb8fcf440846b022f492be962d3d6687dde367440a5f0f2928294f780a` |
| `WHITE_SPACE` | the 25 White_Space code points | `221eaeff21a4eaa35eadfcb61bbd422273d82e6d52ff0a31f49f9759ca8edeff` |

The source files they were generated from:

| Unicode 17.0.0 source file | SHA-256 |
|---|---|
| `UnicodeData.txt` | `2e1efc1dcb59c575eedf5ccae60f95229f706ee6d031835247d843c11d96470c` |
| `SpecialCasing.txt` | `efc25faf19de21b92c1194c111c932e03d2a5eaf18194e33f1156e96de4c9588` |
| `PropList.txt` | `130dcddcaadaf071008bdfce1e7743e04fdfbc910886f017d9f9ac931d8c64dd` |
| `DerivedNormalizationProps.txt` | `71fd6a206a2c0cdd41feb6b7f656aa31091db45e9cedc926985d718397f9e488` |

Hangul syllables use the formulas of UAX #15.

**13.3 Order.** Chain order is the order of PINS-2 §4.1.

**13.4 First claimant.** At a tip, for a non-empty key K, the first claimant of K is the valid collection genesis, in a block of the active chain at or after the activation height, whose name key is K and that is first in chain order among all such geneses. That genesis has name status "first". Every other valid collection genesis with name key K has name status "later". A valid collection genesis with no name key has name status "unkeyed".

**13.5 Activation.** The activation height of this section is 161,948 on mainnet and 0 on testnet4 and regtest.

**13.6 Changes of the chain.** The view is computed from the active chain. After a reorg it MUST equal the view computed from scratch on the new active chain. Applications MUST NOT present a name status as final before CONFIRMATIONS_FINAL confirmations (PINS-2 §4.3).

**13.7 Unchanged status.** Closing, burning, losing or transferring a genesis, and the absence of items, MUST NOT change its name status while it is on the active chain. A transfer does not change it, because the status follows the genesis ID.

**13.8 Prefix.** name_prefix is not a name key and is not claimed.

**13.9 Display.** A reader that shows a name status MUST show or link the full genesis ID of the genesis and of the first claimant, and MUST show the name as plain text, isolated from the surrounding text direction, with every invisible character shown as a code.

**13.10 Version.** The key version is pins-name-key/1. A later key version is a new rule with its own activation height.

The key vectors are in [`vectors/name-key.json`](vectors/name-key.json), and the chain vectors in [`vectors/regtest/name-claims.json`](vectors/regtest/name-claims.json).
