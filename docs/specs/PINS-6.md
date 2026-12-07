<!-- SPDX-License-Identifier: CC0-1.0 -->
# PINS-6: PSBT Trades

| Field | Value |
|---|---|
| Standard | PINS-6 |
| Title | PSBT Trades (atomic swaps) |
| Version | 1.2.0 |
| Type | Application, normative for marketplaces and wallets |
| License | CC0-1.0 |
| Requires | PINS-1, PINS-3 |

> Independent protocol, not affiliated with Qbit or Qbit-Org. Conventions: PINS-1 §2.

## 1. Abstract

PINS-6 defines a trustless sale: the buyer pays and receives the P2MR Inscription in the same Qbit
transaction, or nothing happens. The seller pre-signs one input with
`SIGHASH_SINGLE | SIGHASH_ANYONECANPAY` (`0x83`); the buyer completes the transaction.

For the primary sale of a collection, version 1.2.0 adds an OPTIONAL second procedure, the
committed purchase (§6.2). The buyer approves one transaction that pays into outputs locked by
`OP_CHECKTEMPLATEVERIFY`. They can only deliver the items the sale assigns, or refund the buyer.
The items wait in outputs that need a cold-key `0x83` signature and a hot-key signature together. The
first procedure is unchanged.

## 2. Qbit facts

| Fact | Source |
|---|---|
| Accepted hash types: `0x00, 0x01, 0x02, 0x03, 0x81, 0x82, 0x83`; anything else fails | `doc/consensus/p2mr-v1.md` §7 |
| `SIGHASH_SINGLE` on an input without an output at the same index fails (no `uint256::ONE` quirk) | `doc/consensus/p2mr-v1.md` §7 |
| With `ANYONECANPAY`, the digest commits to the current outpoint, its spent output (amount and script) and sequence; with `SINGLE`, to the output at the same index only | `doc/consensus/p2mr-v1.md` §7 ("Message layout") |
| A non-default signature is 3,681 bytes (3,680 + type byte); `0x00` as a trailing byte is invalid | `doc/consensus/p2mr-v1.md` §7 ("Witness signature encoding") |
| PSBT P2MR fields: `0x19` script-path signature (key `pubkey \|\| leaf_hash`), `0x1d` leaf script (key = control block, value `script \|\| leaf_ver`), proprietary `qbit:0x01` merkle root | Qbit consensus specification §9.6 (https://qbit.org/consensus) |
| `@qbit-oss/protocol` 0.1.1 and 0.1.2 sign non-default types only with `allowNonDefaultSighash: true` and enforces `PSBT_IN_SIGHASH_TYPE` | `node_modules/@qbit-oss/protocol/docs/signing-and-finalization.md` |
| Dust threshold 2,855 bits per P2MR output | `src/policy/policy.cpp` (`GetDustThreshold`) |
| Without `ANYONECANPAY` the digest commits to every outpoint, amount, script and sequence and to the input index; with it, the input index is not committed, so a `0x83` input can sit at any index whose output matches | `doc/consensus/p2mr-v1.md` §7 ("Message layout") |
| `OP_CHECKTEMPLATEVERIFY` (`0xbb`) runs only in P2MR leaves. With a 32-byte top item it fails unless the item equals the template hash of §6.2.3 at the current input, and it leaves the item on the stack. With any other size it does nothing, and such a leaf is not standard. A bare `OP_CHECKTEMPLATEVERIFY` output script is not standard | `src/script/interpreter.cpp` (`OP_CHECKTEMPLATEVERIFY`), `test/functional/feature_ctv.py`, `src/rpc/rawtransaction.cpp` (`getdefaultctvhash`) |
| The template hash commits to the version, the locktime, the scriptSigs when any is non-empty, the input count, the sequences, the output count, the outputs and the input index. It does not commit to outpoints or amounts | `src/script/interpreter.cpp` (`GetDefaultCheckTemplateVerifyHash`) |
| `OP_CHECKSEQUENCEVERIFY` is active from the genesis block on mainnet. It needs transaction version 2 or higher, and a relative lock in blocks is met in a block at least `N` blocks above the block of the spent output | `src/kernel/chainparams.cpp`, `src/consensus/tx_verify.cpp` (`CalculateSequenceLocks`) |
| Pushes MUST be minimal to be standard (`1` to `16` as `OP_1` to `OP_16`) | `src/policy/policy.h` (`STANDARD_SCRIPT_VERIFY_FLAGS`, `SCRIPT_VERIFY_MINIMALDATA`) |
| A transaction that conflicts with mempool transactions replaces them when it pays a higher feerate than each, at least their total fee plus 250 bits per 1,000 bytes of itself, spends no new unconfirmed input, and replaces at most 100 transactions. No opt-in signal is needed | `src/validation.cpp` (`ReplacementChecks`), `src/policy/rbf.cpp` |
| No opcode reads another input or joins stack items: `OP_CAT` is an OP_SUCCESS opcode in P2MR leaves | `src/script/script.cpp` (`IsOpSuccess`) |
| In a P2MR leaf, `OP_CHECKSIGADD` (`0xba`) checks a PQC signature like `OP_CHECKSIGPQC` and adds the result to a counter, so `<K_1> OP_CHECKSIGPQC <K_2> OP_CHECKSIGADD OP_2 OP_NUMEQUAL` needs both signatures. Each signature carries its own hash type | `src/script/interpreter.cpp` (`OP_CHECKSIGADD`), TV6-5 |
| The weight of a transaction is its size in bytes. A standard transaction is at most 400,000 bytes. A mempool transaction and its unconfirmed ancestors together are at most 404,000 bytes. A mempool transaction expires after 336 hours | `src/consensus/consensus.h` (`WITNESS_SCALE_FACTOR`), `src/policy/policy.h` (`MAX_STANDARD_TX_WEIGHT`, `DEFAULT_ANCESTOR_SIZE_LIMIT_KVB`), `src/kernel/mempool_options.h` (`DEFAULT_MEMPOOL_EXPIRY_HOURS`) |

## 3. Listing (seller)

The seller owns the inscribed output `U` (value `v_U`, inscribed bit at offset 0, PINS-3) and asks
price `P` bits.

1. The listing is a PSBT with one input `U` at index `s` and one output at index `s`:
   `seller_payment = P + v_U` to the seller's address (the seller gets back the postage, too).
2. The seller signs input `s` with hash type `0x83`. The PSBT MUST carry
   `PSBT_IN_SIGHASH_TYPE = 0x83`, the witness UTXO, the leaf script and the control block.
3. `s` is fixed by the template (section 4). Recommended: `s = 2`.
4. The listing can be canceled only by spending `U` (for example to the seller's own address).
   Marketplaces MUST treat a listing as void as soon as `U` is spent or in the mempool.

## 4. Purchase templates (buyer)

FIFO (PINS-3 §3) decides where the inscribed bit goes. Because input `s` and output `s` are bound
together by `SINGLE`, the inscribed bit would land in `seller_payment` unless earlier inputs shift
it. Padding inputs move it into the buyer's output.

### 4.1 Clean template (RECOMMENDED)

| Index | Inputs | Outputs |
|---|---|---|
| 0 | buyer padding `a` | buyer padding return, value `a + b` |
| 1 | buyer padding `b` | **buyer receives the P2MR Inscription**, value `v_U` |
| 2 | seller `U` (signed `0x83`) | seller payment `P + v_U` (primary sale: `price_bits`, §6) |
| 3.. | buyer funding | marketplace fee (optional), buyer change |

- Input-space offset of the inscribed bit: `a + b`. Output 0 covers `[0, a+b)`, output 1 covers
  `[a+b, a+b+v_U)`, so the bit lands at offset 0 of output 1.
- Requirements: `a + b ≥ 2,855` (output 0 must not be dust); output 1 value MUST equal `v_U` (or at
  least 1), and MUST be ≥ 2,855.
- The buyer signs inputs 0, 1 and 3.. with `SIGHASH_DEFAULT`, which commits to every output,
  including the receive output at index 1.

### 4.2 Compact template (ALLOWED)

| Index | Inputs | Outputs |
|---|---|---|
| 0 | buyer padding `a` | **buyer receives the P2MR Inscription**, value `a + v_U` |
| 1 | seller `U` (signed `0x83`, `s = 1`) | seller payment `P + v_U` |
| 2.. | buyer funding | fee, change |

The inscribed bit lands at offset `a` of output 0, not at offset 0. Wallets that assume offset 0 MUST
NOT use this template. Output 0 is still the buyer-chosen receive output, and the buyer's
`SIGHASH_DEFAULT` signature commits to it.

### 4.3 Buyer-chosen receive address

The receive output's script is chosen by the buyer before any buyer signature:

1. **Default.** The P2MR address of the wallet account that signs the buyer inputs.
2. **Another address.** Any other P2MR address on the same network.

`SIGHASH_DEFAULT` commits to every output, so the buyer's signature covers the chosen script and
its value. The seller's `0x83` signature commits only to the seller-payment output at index `s`.
It does not select the receive script and cannot replace it.

A marketplace MUST reject a receive address whose network is not the sale's network, an address
that is not P2MR (a witness version other than 2, or a program that is not 32 bytes), and the sale
holding address that currently holds the unsold items. Testnet4 and signet share the `tq` human
readable part, so the address alone cannot tell them apart. The wallet's active network does.

The PSBT builder accepts any output script that restricted-output mode accepts. The checks above
sit in front of that builder. They are not a consensus rule.

The indexer records the owner from the output script that holds the inscribed bit after FIFO
(PINS-3). It does not record which key signed. Finality stays 6 confirmations (PINS-2 §4.3).
Paying a receive address other than the signing wallet changes neither rule.

### 4.4 Checks before signing (buyer side, REQUIRED)

1. Using an indexer, confirm that `U` holds the expected P2MR Inscription at offset 0, and nothing else
   unexpected.
2. Recompute FIFO for the whole transaction and confirm the inscribed bit lands in the buyer-chosen receive output.
3. Confirm that none of the buyer's own inputs carries a P2MR Inscription (padding inputs MUST be plain).
4. Confirm every output is P2MR, `OP_RETURN` or PayToAnchor (restricted-output mode) and not dust.

## 5. Fees and sizes

`WITNESS_SCALE_FACTOR = 1`, so every input costs its full witness. One single-key P2MR input is
at most 3,763 bytes, sighash-type byte included (`P2MR_V1_SINGLE_KEY_SPEND_SIZE`,
`src/script/p2mr_sizing.h:15-41`). The completed clean-template sale of TV6-1 has 4 inputs (two padding inputs, the seller's `U` and one funding input) and is 15,233 bytes: a `SIGHASH_DEFAULT` witness is a 3,680-byte signature, a 34-byte leaf and a 1-byte control item, and the `0x83` witness of `U` has a 3,681-byte signature. At the minimum relay fee (250 bits/kvB) the least fee for 15,233 bytes is 3,809 bits. The recorded run paid 20,000 bits.

### 5.1 Price P2MR Inscription

Native QBT has no public market price that a genesis P2MR Inscription can freeze. `qbit.org` lists none,
and a ticker search is not a price for this asset. The genesis map MUST NOT carry `price_bits`,
`price_sources`, or `price_time`.

The issuer publishes one price P2MR Inscription at any time after the genesis and before the sale opens. The
collection decides when the sale opens. It is authenticated the same way as
the sale-secret reveal: the reveal leaf binds `K_iss` (PINS-1 §4.5), and the key it binds (the leaf issuer) MUST
equal the genesis `issuer`. A leaf that binds no key has no leaf issuer. A price P2MR Inscription signed by any other key is ignored.

- Body: the UTF-8 text `pins-price/1` and one trailing newline. `content_type` `text/plain`.
- Field 5 is one CBOR map, keys in this order:

| Key | Type | Meaning |
|---|---|---|
| `schema` | text | `pins-price/1` |
| `genesis` | text | genesis P2MR Inscription id `G` (`<txid>i<n>`) |
| `price_bits` | uint | price of one sale item, in bits, as the issuer declares it |
| `price_sources` | array of text | the issuer's record of where the price comes from, one non-empty entry per source |
| `price_time` | text | UTC timestamp `YYYY-MM-DDTHH:MM:SSZ` of the price |

The protocol fixes no price and no way to set one. A collection that ties its price to a market can
record, as `price_sources`, one entry per market and the price it listed, and derive `price_bits`
from them by a rule it publishes to its buyers (for example a fixed USD amount per item, converted at the
median of the listed prices). That rule is not part of this specification.

No tool and no indexer computes a price or checks `price_bits` against `price_sources`. The issuer
fills the three fields, and a reader checks only that they are well formed (below).

A price P2MR Inscription belongs to a sale, so it counts only for a genesis that declares one, that is, one
that carries `sale_commitment` (PINS-5 §3). For a genesis without it, indexers read no price
P2MR Inscription, and the price status is `none`.

Indexers MUST NOT treat a sale as open until a valid price P2MR Inscription exists. Validity is: body
`pins-price/1` plus one trailing newline, `content_type` `text/plain`, schema `pins-price/1`,
`genesis` equal to this collection's genesis id, the leaf issuer equal to the genesis issuer, the
three price fields well formed, and creation strictly after the genesis. The earliest valid
P2MR Inscription wins. Order is creation height, then the creating transaction's index in that block,
then the P2MR Inscription index `n`. Every later price P2MR Inscription is ignored, including one from the
same issuer. The first one is immutable. A genesis whose map contains any price key is not a
valid genesis. For a genesis that declares a sale, the price status is `pending` until
that P2MR Inscription exists and `ready` after it, and the price fields and the ID of the winner are known. The names the reference indexer uses for them are in `docs/indexer/API.md`.

## 6. Primary sale of a collection

A primary sale uses one of two procedures. Procedure 1 is the list below. It is unchanged from
version 1.1.1 and stays valid. Procedure 2, the committed purchase (§6.2), was added in version 1.2.0
and is OPTIONAL. Items 1, 2 and 6 apply to both procedures. Items 3 to 5 are procedure 1. Procedure 2
keeps the amounts of item 3 and replaces items 4 and 5 with §6.2.

1. The whole collection is inscribed at launch. Sale items (those not in the creator reserve, PINS-5 §8.1) go to `K_sale`.
   Reserve items go directly to the creator's wallet and are never listed in the primary sale.
2. Price: the creator revenue per item is the issuer's `price_bits`, paid in QBT, plus network fees paid by the buyer.
   The protocol fixes no amount. `price_bits` is fixed by the first valid price P2MR Inscription
   and never changed during the sale. There is no re-pricing. A later price P2MR Inscription is ignored.
3. Primary listings use `seller_payment = price_bits` (the creator gives the 10,000-bit postage to the
   buyer with the item), so the buyer pays `price_bits` + network fees and receives an output worth
   `v_U`. The buyer's funding inputs cover `price_bits`, the fee and the padding.
4. `K_sale` pre-signs one `0x83` listing per item. Random assignment: the sale server releases
   listings one at a time, in the committed order (PINS-5 §8.4); the k-th sale delivers `order[k]`.
   Listings MUST NOT be published in advance; a leaked listing lets anyone choose that item.
5. A sale is final after 6 confirmations (PINS-2 §4.3). Until then the server MUST NOT release the
   next listing of the order to someone else if the pending sale might be reorged out; if a sale
   disappears in a reorg, the same item is offered again before the next one in the order.
6. The collection decides how long the sale lasts (PINS-5 §8.5). At close, `sale_secret` is published in its own P2MR Inscription
   so anyone can check the order. Unsold items go to the address committed before close.

### 6.1 Choosing a procedure

The issuer chooses the procedure of a sale and publishes it with the sale terms (§6.2.2) before the
sale opens. A sale uses one procedure from its opening to its close. A collection, marketplace,
wallet or indexer that implements only procedure 1 conforms to this version: nothing in §6.2 is
required of it.

### 6.2 Procedure 2: committed purchase

In procedure 2 the buyer approves one transaction, the **commitment**. Its two P2MR outputs can be
spent in exactly three ways:

- the **delivery** of the items the sale assigns to the commitment;
- a **refund now**, which the sale can release at any time;
- a **refund later**, which anyone can broadcast `N` blocks after the commitment confirms.

Before the sale opens, every unsold item moves once into an output that needs two signatures: a
cold-key signature made in advance, which fixes the price, and a hot-key signature made for one
delivery, which binds it to one commitment. The sale signer assigns items in the committed order
(PINS-5 §8.4) and signs each delivery. The buyer does not sign again, keeps nothing by hand, and no
buyer key is checked against the sale.

#### 6.2.1 Scope and version gates

1. Procedure 2 is OPTIONAL. It does not change procedure 1, the `0x83` listing (§3), the purchase
   templates (§4) or any test vector of earlier versions.
2. Procedure 2 adds no P2MR Inscription envelope, no record schema, no genesis key and no field. The
   following are unchanged: the `pins-collection/1` and `pins-collection/2` genesis, the price
   P2MR Inscription (§5.1), the sale reveal and the unsold-address commitment (PINS-5 §8.5). A
   collection whose genesis already carries `sale_commitment` can sell with procedure 2 without any
   new P2MR Inscription. A genesis without `sale_commitment` still declares no sale.
3. The migration, commitment, delivery, refund and sweep transactions MUST NOT carry a
   P2MR Inscription envelope. The commitment and refund outputs are plain bits.
4. The migration, the delivery and the sweep are transfers by PINS-3 and nothing else. Each moves
   the inscribed bit of an item to offset 0 of an output of `v_U` bits. An indexer records the new
   location and owner by PINS-3 and reads nothing of procedure 2. The ownership rules and the
   authenticity rule (PINS-5 §9) are unchanged and do not depend on the procedure of the sale.
5. An indexer API MAY describe a procedure-2 sale. Such fields are OPTIONAL and additive. They MUST
   NOT rename or change the meaning of an existing field, and they MUST NOT be required for a
   collection without a sale.
6. Inscribing never needs `OP_CHECKTEMPLATEVERIFY`. The commit, reveal and recovery leaves of
   PINS-1 are unchanged. The refund delay `N` of this section is not the delay of a recovery leaf.

#### 6.2.2 Sale terms

The issuer publishes the sale terms before the sale opens, where its buyers read the sale (for
example the sale page). They MUST NOT change between the opening and the close. No P2MR Inscription
carries them, and no indexer reads them.

| Term | Meaning | Rule | Recommended |
|---|---|---|---|
| `procedure` | the procedure of the sale | `2` | |
| `price_bits` | price of one item | the value of the first valid price P2MR Inscription (§5.1) | |
| `v_U` | value of every item output | the same for every sale item | 10,000 |
| `R_v` | revenue script | P2MR, held by a key that is not online | |
| `K_hot` | 32-byte SLH-DSA-SHA2-128s-bounded30 key of the sale signer (§6.2.10) | used for no other purpose | |
| `K_cold` | 32-byte SLH-DSA-SHA2-128s-bounded30 key, made and kept offline (§6.2.4) | used for no other purpose | |
| `S_item` | the item script of §6.2.4, from `K_hot` and `K_cold` | | |
| `PAD` | value of the padding output of a delivery | ≥ 2,855 | 3,000 |
| `q_max` | most items in one commitment | ≥ 1; every delivery MUST be at most 400,000 bytes | |
| `cap` | most items for one buyer over the sale, or none | ≥ 1 | |
| `d` | confirmations of a commitment before its items are assigned | ≥ 1 | 2 |
| `N` | refund delay, in blocks | 1 ≤ `N` ≤ 65,535 | 144 |
| `M` | delivery margin, in blocks | ≥ 1 | 12 |
| `B` | blocks between two fee tiers | ≥ 1 | 3 |
| `E` | lifetime of a template, in blocks | ≥ 1 | 30 |

The terms MUST satisfy `d + 2·B + M < N`, so that the signer can broadcast all three fee tiers
before the delivery deadline (§6.2.11). `cap` is soft: one buyer can use several addresses.

#### 6.2.3 Notation

- `u32le`, `i64le`: unsigned 32-bit and signed 64-bit little-endian integers. `cs(n)`: compact
  size. `SHA256` is one SHA-256. `TaggedHash(tag, m) = SHA256(SHA256(tag) || SHA256(tag) || m)`, with
  `tag` in ASCII. `||` is concatenation.
- `p2mr(r)` is the P2MR output script of the 32-byte root `r`: `52 20 r` (34 bytes).
- `leaf(s) = TaggedHash("P2MRLeaf", c0 || cs(len(s)) || s)` and
  `branch(a, b) = TaggedHash("P2MRBranch", min(a, b) || max(a, b))`, where `a` and `b` are compared
  as unsigned byte strings (PINS-1).
- Opcodes: `OP_2` `52`, `OP_SHA256` `a8`, `OP_EQUALVERIFY` `88`, `OP_DROP` `75`, `OP_NUMEQUAL` `9c`,
  `OP_CHECKSEQUENCEVERIFY` `b2`, `OP_CHECKSIGPQC` `b3`, `OP_CHECKSIGADD` `ba`,
  `OP_CHECKTEMPLATEVERIFY` `bb`. `20` pushes the next 32 bytes.
- `num(N)` is the minimal push of the script number `N`:
  - 1 to 16: `OP_1` to `OP_16` (`51` to `60`);
  - 17 to 127: `01 NN`;
  - 128 to 32,767: `02` and two bytes;
  - 32,768 to 65,535: `03` and three bytes.

  The bytes are little-endian, with a zero high byte when the top bit of the last byte would be set.
  `N` = 144 is `02 90 00`. A non-minimal push is not standard.
- `out(v, s) = i64le(v) || cs(len(s)) || s`.
- The template hash of transaction `T` at input index `i`, when every scriptSig of `T` is empty, is

  ```
  CTVH(T, i) = SHA256( u32le(version) || u32le(locktime)
                     || u32le(input count) || SHA256(u32le(sequence_0) || ... )
                     || u32le(output count) || SHA256(out_0 || out_1 || ...)
                     || u32le(i) )
  ```

  `OP_CHECKTEMPLATEVERIFY` checks this hash, and the node RPC `getdefaultctvhash` returns it. It
  does not commit to the outpoints or the amounts of the inputs. Every procedure-2 transaction has
  empty scriptSigs.

#### 6.2.4 Item outputs and the migration

The item script is `S_item = p2mr(branch(leaf(L_sale), leaf(L_sweep)))`, with two leaves:

| Leaf | Script | Bytes | Control block |
|---|---|---|---|
| `L_sale` (2-of-2) | `20 K_hot b3 20 K_cold ba 52 9c` | 70 | `c1 leaf(L_sweep)` |
| `L_sweep` (cold only) | `20 K_cold b3` | 34 | `c1 leaf(L_sale)` |

An item is spent through `L_sale` with the witness `[c, h, L_sale, control block]`:

- `c` is a `0x83` signature by `K_cold` (3,681 bytes);
- `h` is a `SIGHASH_DEFAULT` signature by `K_hot` (3,680 bytes).

`L_sweep` needs `K_cold` alone.

1. **Migration.** Before the sale opens, the issuer moves every unsold sale item from `K_sale` to
   `S_item`. Item `i` of a migration transaction is input `i`, and output `i` is `out(v_U, S_item)`.
   One funding input after the items pays the fee, and its change is the last output, so each item
   stays at offset 0. Every migration transaction MUST confirm before the sale opens. `K_sale` MUST
   sign every migration input with `SIGHASH_DEFAULT` over the whole transaction, never with `0x83`:
   once broadcast, a `0x83` witness would let anyone put its own smaller input before the item and
   take the item into its own output by FIFO (PINS-3), as in item 8.
2. **Grouping.** The migration MUST cover every unsold item. How the items are split into
   transactions MUST NOT depend on the sale order: for example, use ascending item number. A
   migration made in parts while the sale is open would show which items come next.
3. **Preflight.** Before it signs a migration transaction, the issuer MUST check on its indexer that
   each item input is unspent, holds exactly `v_U` bits and carries its item at offset 0. Otherwise
   the item would move into another output or into the fee.
4. **Size and funding.** A migration transaction MUST be at most 400,000 bytes (§2); each item input
   adds about 3,800 bytes, so at most 100 items per transaction is RECOMMENDED. Each migration
   transaction MUST be funded by its own confirmed coin, for example from one fan-out transaction
   made first, and MUST NOT spend the unconfirmed change of another one: a chain of them would pass
   the ancestor limit of 404,000 bytes (§2). For 10,000 items, expect about 100 transactions
   confirmed over several blocks (TV6-4 shows two).
5. **Old listings.** The migration spends every output that a `0x83` listing of `K_sale` could
   complete, so no earlier listing stays valid.
6. **Cold key.** `K_cold` MUST be generated offline and backed up offline. It can sweep every unsold
   item, so it is the key of highest value (§8). If `K_cold` is lost, the issuer can still move each
   item with `K_hot` and the stored cold signature (item 7 below), in a transaction that pays
   `price_bits` to `R_v`, its own script. The cold signatures MUST therefore be kept.
7. **Cold signature.** For each item `U`, `K_cold` signs once, offline, with `0x83`. The signature
   commits to the outpoint of `U`, its value `v_U`, `S_item`, the leaf `L_sale`, version 2,
   locktime 0, sequence `0xfffffffe`, and the output `out(price_bits, R_v)` at the index of `U`. It
   is valid at every fee tier and at every input index. The cold signatures need not be secret: with
   no hot signature they spend nothing. Making them for every item takes hours with SLH-DSA, so they
   are made before the sale opens.
8. **Sweep.** `K_cold` can move any item through `L_sweep`, with item `i` at input `i` to output
   `i`. At close the sweep moves the unsold items and the withdrawn items (§6.2.10 item 3) to
   `unsold_address` (PINS-5 §8.5). It is also the last step of the kill switch (§6.2.10 item 6).
   Sweep signatures are made only when the sweep is built, at close or in the kill switch, with
   `SIGHASH_DEFAULT` over the whole transaction. They MUST NOT be made in advance, and never with
   `0x83`: a `0x83` signature commits neither to its input index nor to the other inputs and
   outputs, so whoever holds one could put its own smaller input before the item and take the
   item into its own output by FIFO (PINS-3).

#### 6.2.5 Templates

A buyer asks the sale for a template with:

- `q`, the number of items, `1 ≤ q ≤ q_max`;
- `R_r`, the receive script, chosen by the buyer as in §4.3 and checked as there;
- `R_b`, the buyer's return script, a P2MR script. Default: the script of the wallet account that
  signs the commitment.

The sale MAY refuse a request, for example when it is sold out or `cap` would be exceeded. Otherwise
it returns the template, which is public:

| Field | Content |
|---|---|
| `template_id` | 32 random bytes |
| `q`, `R_r`, `R_b` | as requested |
| `h_issue` | the height of the chain tip when the template is issued |
| `F_1` | tier-1 delivery fee, in bits (§6.2.7) |
| `f_P`, `f_F` | fees of the two refunds, in bits (§6.2.7) |
| `H_r` | `SHA256(s_r)` |

- `s_r`, the refund secret, is 32 bytes. It MUST be unpredictable and distinct for each template.
- RECOMMENDED: `s_r = HMAC-SHA256(server_secret, "pins-6/refund" || template_id)`, with a 32-byte
  `server_secret` that the signer holds online and the issuer keeps offline for the kill switch
  (§6.2.10). The signer gives the sale server `H_r` only.
- The template and the sale terms fix every leaf, every output script and every transaction of this
  section except the choice of items.
- **Publication.** The sale MUST publish each template in a public, append-only feed, where its
  buyers read the sale, before it returns the template to the buyer. Watchers SHOULD mirror the
  feed. The kill switch adds a `sale stopped` entry to the feed (§6.2.10 item 6). It is an entry of
  the feed only, not a P2MR Inscription or a field of any record. A refund later needs the template,
  because `H_r`, `f_P`, `f_F` and `R_b` are not on chain, so the feed, its mirrors and the buyer
  software (§6.2.13) each keep it.

#### 6.2.6 Commitment transaction

The buyer's wallet builds and signs the commitment. It is the buyer's one approval.

| Output index | Name | Value | Script |
|---|---|---|---|
| 0 | payment `C_p` | `q·price_bits + PAD` | `p2mr(root of C_p)` (§6.2.8) |
| 1 | fee reserve `C_f` | `4·F_1` | `p2mr(root of C_f)` |
| 2 … | buyer change | any | any |

- The inputs are the buyer's. They are signed with `SIGHASH_DEFAULT`, and none of them may carry a
  P2MR Inscription (§4.4 item 3). The version is 1 or 2.
- A transaction is the commitment of a template when its outputs 0 and 1 are exactly as in the
  table, value and script. Only the first one to confirm, in chain order, is the commitment. A later
  transaction with the same outputs is refunded now (§6.2.12).
- `h_c` is the height of the block that confirms the commitment.

#### 6.2.7 Delivery and fees

The delivery `D_t` of tier `t` ∈ {1, 2, 4}, for a commitment assigned the items `U_1` … `U_q`, is:

- version 2, locktime 0, every scriptSig empty, every sequence `0xfffffffe`;
- `q+2` inputs and `2q+1` outputs (tier 4) or `2q+2` outputs (tiers 1 and 2):

| Input index | Input |
|---|---|
| 0 | `C_p` |
| `i` = 1 … `q` | item `U_i` (`S_item`) |
| `q+1` | `C_f` |

| Output index | Output |
|---|---|
| 0 | `out(PAD, R_b)`, the padding returned |
| `i` = 1 … `q` | `out(price_bits, R_v)`, the price of `U_i`, at the index of `U_i` |
| `q+i`, `i` = 1 … `q` | `out(v_U, R_r)`, **receives `U_i`** |
| `2q+1` | tiers 1 and 2: `out((4−t)·F_1, R_b)`, the unused fee reserve. Tier 4: none |

- **FIFO (PINS-3 §3).** Input 0 carries `q·price_bits + PAD` bits, which outputs 0 to `q` take
  exactly. The inscribed bit of `U_i` is at input-space offset `q·price_bits + PAD + (i−1)·v_U`,
  which is offset 0 of output `q+i`. The fee reserve is the last input and the change is the last
  output, so no tier moves an item. The fee is `t·F_1`.
- **Witnesses.**
  - `C_p`: `[σ, L_t, control block]`, where `σ` is the hot signature of §6.2.9.
  - `U_i`: `[c_i, h_i, L_sale, control block]`. `c_i` is the cold `0x83` signature of §6.2.4. It
    matches because output `i` is `out(price_bits, R_v)`. `h_i` is a `SIGHASH_DEFAULT` signature by
    `K_hot` for this delivery at input `i`.
  - `C_f`: `[σ_f, L_t, control block]`, where `σ_f` is the hot signature of §6.2.9 at input `q+1`.
- **Size.** The witness lengths are fixed: 3,680 + 69 + 97 for `C_p` and for `C_f`, and
  3,681 + 3,680 + 70 + 33 for each item. So the size `S_t` of `D_t` follows from `q` before anything
  is signed. Measured on regtest (TV6-5, TV6-6):
  - `q` = 1: `S_1` = `S_2` = 15,484 bytes and `S_4` = 15,441, so `F_1` ≥ 3,871 bits;
  - `q` = 2: `S_1` = `S_2` = 23,084 bytes and `S_4` = 23,041, so `F_1` ≥ 5,771 bits;
  - each further item adds 7,600 bytes.
- **`F_1`.** `F_1` MUST be at least `ceil(S_1 · 250 / 1,000)` (the minimum relay fee) and at least
  1,428 bits, so that both change outputs are at least 2,855 bits. Then each tier replaces the one
  before it: it pays a higher feerate, and its extra fee (`F_1` from tier 1 to tier 2, `2·F_1` from
  tier 2 to tier 4) covers 250 bits per 1,000 bytes of the replacement. RECOMMENDED: the node's fee
  estimate for `S_1`, and never less than this minimum.
- **Refund fees.** `f_P` and `f_F` MUST pay at least the feerate of the tier-4 delivery,
  `4·F_1 / S_4`, over the size of the larger of their two forms (§6.2.8), that is at least
  `ceil(4·F_1 · max(size of P_now, size of P_later) / S_4)` for `f_P`, and the same with the forms
  of `F` for `f_F`. The refunds now are the larger form, 298 bytes; the refunds later are 171 bytes
  when `N` = 144. At the minimum `F_1` this is 299 bits for `q` = 1 and for `q` = 2 (TV6-5, TV6-6).
  Each refund output MUST be at least 2,855 bits. A template that cannot meet this MUST NOT be
  issued. A refund cannot be bumped, so this margin is what lets it confirm when fees rise.
- **Display.** Buyer software MUST show the buyer:
  - the total locked: `q·price_bits + PAD + 4·F_1`, plus the commitment's own fee;
  - the delivery fee of each tier, `t·F_1`;
  - what each outcome returns.
- **Unconfirmed outputs.** The signer, the sale server and buyer software MUST NOT spend an output
  of a delivery that is not confirmed. A child transaction would make the next tier fail its
  replacement. Only the holders of `R_b`, `R_r` and `R_v` can make such a child, so the pinning that
  remains is a buyer delaying their own delivery or the issuer delaying its own sale.

#### 6.2.8 Leaves and refunds

Each commitment output has five leaves, version `c0`, in a fixed tree:

```
n01  = branch(leaf(L0), leaf(L1))
n23  = branch(leaf(L2), leaf(L3))
n03  = branch(n01, n23)
root = branch(n03, leaf(L4))
```

Each control block is `c1` followed by the sibling hashes from the leaf up:

| Leaf | Sibling hashes | Bytes |
|---|---|---|
| `L0` | `leaf(L1) n23 leaf(L4)` | 97 |
| `L1` | `leaf(L0) n23 leaf(L4)` | 97 |
| `L2` | `leaf(L3) n01 leaf(L4)` | 97 |
| `L3` | `leaf(L2) n01 leaf(L4)` | 97 |
| `L4` | `n03` | 33 |

Payment output `C_p`:

| Leaf | Script | Bytes |
|---|---|---|
| `L0`, `L1`, `L2` (tiers 1, 2, 4) | `20 CTVH(D_t, 0) bb 75 20 K_hot b3` | 69 |
| `L3` (refund now) | `a8 20 H_r 88 20 CTVH(P_now, 0) bb` | 69 |
| `L4` (refund later) | `num(N) b2 75 20 CTVH(P_later, 0) bb` | 36 + `len(num(N))` |

Fee reserve `C_f`:

| Leaf | Script | Bytes |
|---|---|---|
| `L0`, `L1`, `L2` (tiers 1, 2, 4) | `20 CTVH(D_t, q+1) bb 75 20 K_hot b3` | 69 |
| `L3` (refund now) | `a8 20 H_r 88 20 CTVH(F_now, 0) bb` | 69 |
| `L4` (refund later) | `num(N) b2 75 20 CTVH(F_later, 0) bb` | 36 + `len(num(N))` |

`OP_CHECKTEMPLATEVERIFY` leaves its 32-byte argument on the stack. A leaf that ends with it
therefore leaves one true item. In the delivery leaves, `OP_DROP` removes it before the signature
check. Every delivery leaf of both outputs needs a signature by `K_hot`, so no one else can spend
either output in a delivery (TV6-10).

Each output has its own refunds:

| Transaction | Input | Output |
|---|---|---|
| `P_now`, `P_later` | `C_p` | `out(q·price_bits + PAD − f_P, R_b)` |
| `F_now`, `F_later` | `C_f` | `out(4·F_1 − f_F, R_b)` |

- Version 2, locktime 0, scriptSig empty, one input, one output.
- `P_now` and `F_now`: sequence `0xfffffffe`, witness `[s_r, L3, control block]`.
- `P_later` and `F_later`: sequence `u32le(N)` (a relative lock in blocks, with the disable and type
  flags clear), witness `[L4, control block]`.
  - They have no secret and no signature, so anyone can build them from the public template and the
    commitment's transaction id.
  - They are valid in a block of height `h_c + N` or later.
  - The sale server MUST broadcast them at `h_c + N` for every commitment that is still open, and
    any watcher MAY do so. The buyer does nothing for this: the buyer software keeps the template
    on its own (§6.2.13), and the public feed holds it (§6.2.5).

#### 6.2.9 Hot signatures

Every hot signature is an SLH-DSA-SHA2-128s-bounded30 signature by `K_hot` over the P2MR signature
message of the delivery at its input, with `SIGHASH_DEFAULT`. It is 3,680 bytes, with no type byte.
For input `j` with leaf `L`, the message is

```
m = TaggedHash("P2MRSighash",
      00                                  epoch
   || 00                                  hash type SIGHASH_DEFAULT
   || u32le(2) || u32le(0)                version, locktime
   || SHA256(outpoint_0 || ... )          outpoint = txid (32 bytes, internal order) || u32le(vout)
   || SHA256(i64le(amount_0) || ... )     amounts of the spent outputs
   || SHA256(cs(len) || script_0 || ... ) scripts of the spent outputs
   || SHA256(u32le(sequence_0) || ... )
   || SHA256(out_0 || out_1 || ... )
   || 02                                  spend type: script path, no annex
   || u32le(j)                            input index
   || leaf(L)                             L_t of C_p for σ, of C_f for σ_f, L_sale for h_i
   || 00                                  key version
   || ffffffff )                          no OP_CODESEPARATOR
```

The preimage after the tag hashes is 212 bytes.

- **What a hot signature binds.** It commits to every outpoint, every amount and every output. So
  it is valid only in the one delivery, of one tier, for one commitment, with these items at these
  indexes. It cannot be moved to another tier, another index or another transaction.
- **What σ does.** `σ` is the hot signature on `C_p` (`j` = 0). It is the signer's signed statement
  of which items that commitment receives. Without `σ`, `C_p` can only be refunded.
- **What σ_f does.** `σ_f` is the hot signature on `C_f` (`j` = `q+1`). Without it, `C_f` can only
  be refunded, so no one but the signer can spend `C_f` and replace a pending delivery (TV6-10).

#### 6.2.10 The sale signer

`K_hot`, `server_secret` and the order (PINS-5 §8.4) are held online only by an isolated signer. It
talks to its own Qbit node and to the sale server, and to nothing else. The issuer keeps `K_cold`
and a copy of `server_secret` offline.

1. **It signs only what it builds.** The sale server sends it a commitment transaction id and
   nothing else. Before it builds and signs the three tiers, the signer checks on its own node that
   the commitment:
   - is confirmed at depth `d` or more;
   - has outputs 0 and 1 exactly as in §6.2.6 for a template it issued, recomputing every template
     hash and script from the terms;
   - has neither output spent;
   - is below the deadline: the chain tip is lower than `h_c + N − M − 1`.

   It has no interface that signs a message or a transaction given to it. For a new template it
   derives `s_r` and gives the sale server `H_r` only.
2. **It assigns the items itself**, from the order, and writes the assignment to durable storage
   before it signs. It records, for each assignment, the commitment and the hash of the block that
   confirms it.
3. **It withdraws the items of a dead delivery and never assigns them again.** A delivery is dead
   when an input of it, or of its commitment, has been spent by another transaction confirmed at
   depth `d` or more. Its items stay in `S_item` until the sweep at close moves them to
   `unsold_address`, and the sale record marks them `freed` (§6.2.14). An assigned item is never
   free again (PINS-5 §8.4), so no item is ever offered a second time.
4. **It never broadcasts a delivery for the block `h_c + N − M` or a later one.** It never signs two
   deliveries with different items for one commitment. The three tiers of one delivery are allowed.
5. **It alone decides a refund now, and releases `s_r` only for it.** The refunds now of §6.2.11 and
   §6.2.12 are decided by the signer. It writes the decision to durable storage, then gives the sale
   server `s_r` for that one commitment, or broadcasts `P_now` and `F_now` itself through its node.
   It never signs a delivery for that commitment afterwards, and it releases `s_r` for no other
   reason. A refund now that the signer did not decide means `server_secret` has leaked: the issuer
   stops issuing templates, replaces `server_secret` for new templates, and uses the kill switch if
   `K_hot` may be exposed too.
6. **Kill switch.** On a suspected compromise of `K_hot`, the issuer:
   1. stops the signer;
   2. adds a `sale stopped` entry to the public template feed (§6.2.5), and issues no template
      after it;
   3. broadcasts `P_now` and `F_now` for every open commitment at once, with `s_r` derived from its
      offline copy of `server_secret`, and keeps doing so for each commitment of an issued template
      that confirms later, at least until every issued template has expired (`h_issue + E`);
   4. sweeps every unsold item with `K_cold` (§6.2.4).

   An open commitment is a confirmed commitment with neither a confirmed delivery nor a confirmed
   refund. The kill switch limits the damage of a stolen `K_hot`; it does not end it (§8). The same
   sweep closes the sale, and it is the recovery path if `K_hot` is lost. `K_hot` therefore needs no
   backup.

#### 6.2.11 Assignment, fee tiers and deadline

1. The signer processes commitments in the order in which they reach depth `d`. Ties within one
   block are broken by the index of the transaction in that block.
2. A commitment is eligible when all of these hold:
   - it is the commitment of a template (§6.2.6);
   - `h_c ≤ h_issue + E`;
   - the sale was not closed when the template was issued.
3. Let `k` be the number of items assigned so far, in the order in which the assignments were made.
   The commitment is refunded now (§6.2.12) in any of these cases:
   - it is not eligible;
   - fewer than `q` items are free;
   - `cap` would be exceeded.

   `cap` counts the items assigned to earlier commitments with the same receive script, or with an
   input that spends the same script as one of this commitment's inputs. It counts only items that
   were delivered or are held by a delivery that is not dead. A withdrawn item (§6.2.10 item 3) is
   not counted, so a buyer whose delivery died keeps that room.
4. Otherwise the commitment is assigned the first `q` free items of the order (PINS-5 §8.4).
5. The signer broadcasts `D_1` at once. If no delivery has confirmed `B` blocks after `D_1` was
   broadcast, it broadcasts `D_2`, and `B` blocks later `D_4`.
6. Once the deadline of §6.2.10 item 4 is reached and no delivery is confirmed, the signer decides
   the refund (§6.2.10 item 5), and `P_now` and `F_now` MUST be broadcast as soon as no delivery of
   that commitment is in the mempool.
   - A delivery already in the mempool can still confirm. A refund usually cannot replace it,
     because it pays a lower fee.
   - Whichever confirms first closes the commitment.
   - From height `h_c + N`, the refunds later are valid as well.
   - Worst case: fees rise after `D_4` is broadcast. `D_4` then waits in the mempool until it
     confirms, which delivers the items, or expires after 336 hours (§2), and no refund can replace
     it meanwhile. The buyer's funds wait that long. `F_1` from the fee estimate (§6.2.7) makes this
     rare.
7. A sale is sold out when every item is delivered, held by a delivery that is not dead, or
   withdrawn. Every later commitment is refunded now.

#### 6.2.12 Failure and refund cases

| Case | Required result |
|---|---|
| The commitment never confirms | Nothing is locked. The template expires at `h_issue + E` |
| Not eligible, sold out, not enough items for `q`, `cap` exceeded, or a second transaction with the outputs of a commitment | The signer decides the refund (§6.2.10 item 5). `P_now` and `F_now` MUST be broadcast, and SHOULD be within `B` blocks of the depth `d` |
| A delivery confirms | The items belong to `R_r` by PINS-3. The sale is final after 6 confirmations (PINS-2 §4.3) |
| No delivery confirms by the deadline | §6.2.11 item 6. The items are withdrawn when the delivery is dead (§6.2.10 item 3) |
| A refund now that the signer did not decide | `server_secret` has leaked (§6.2.10 item 5, §8). The items of that delivery are withdrawn |
| The sale server does not act | `P_later` and `F_later` are broadcast from height `h_c + N` by anyone (§6.2.8) |
| A reorganization removes a commitment or a delivery | The delivery goes with its commitment. The signer rebroadcasts what is still valid, within the deadline. An item stays assigned until its delivery is dead, and is then withdrawn. Deeper than `d`: §8 |
| `K_hot` is suspected stolen | Kill switch (§6.2.10 item 6) |

#### 6.2.13 Buyer software

Before the buyer signs the commitment, the buyer software MUST:

1. rebuild every leaf, root, output script and transaction of §6.2.6 to §6.2.8 from the sale terms
   and the template, and take none of them from the server;
2. check that every delivery pays:
   - `PAD` and the unused fee reserve to `R_b`;
   - exactly `price_bits` to `R_v` at outputs 1 to `q`;
   - `v_U` to `R_r` at outputs `q+1` to `2q`;
   - nothing else;
3. check that every refund pays `R_b` only, and that `N`, `K_hot` and `R_v` equal the sale terms;
4. check `R_r` as in §4.3 and the inputs as in §4.4 item 3;
5. check that the template is in the sale's public feed (§6.2.5), and that the feed has no
   `sale stopped` entry. If it has one, the buyer software MUST refuse to sign the commitment;
6. store the template, on its own and with no step by the buyer;
7. show the amounts of §6.2.7.

The buyer keeps nothing by hand. The buyer software keeps the template, the feed and its mirrors
hold it, and anyone can broadcast the refunds later from it. The buyer software MAY broadcast
`P_later` and `F_later` itself at `h_c + N`.

The buyer software cannot check that `H_r` has a known preimage. A wrong `H_r` only removes the
refund now, and the refund later stays.

#### 6.2.14 Sale record

- **Before the sale.** The order is fixed and committed by `sale_commitment` (PINS-5 §8.2). The
  issuer publishes the sale terms and the item script. The migration transactions are on chain.
- **During the sale.** The deliveries on chain and the template feed (§6.2.5) are the record. Each
  delivery spends items of `S_item` through `L_sale`, and its `σ` names the commitment.
- **At close.** The issuer MUST publish, next to the sale reveal (PINS-5 §8.5):
  - every template it issued (the whole feed);
  - the assignments in the order in which they were made, each with its commitment, the hash of the
    block that confirmed it, its items and its outcome: `delivered`, or `freed` when its delivery
    died and its items were withdrawn;
  - the commitments refunded with no assignment (`refunded`);
  - every signed delivery that did not confirm;
  - for each item that the sweep at close moved, `unsold` or `freed`.

  No indexer reads this record. The issuer MUST NOT publish the sale reveal while any of these
  holds:
  - a confirmed commitment is neither delivered nor refunded;
  - a template issued before close has not expired.
- **Late commitments.** A commitment that confirms after the sale reveal is not eligible. Its
  refunds later are valid in any case.
- **Audit.** Anyone can check the record against the chain:
  1. recompute `order` (PINS-5 §8.4);
  2. check that each assignment took the first items of `order` that no earlier assignment took;
  3. check that each delivery on chain matches its assignment;
  4. check that every item left `S_item` either by a delivery or by the sweep to `unsold_address`,
     and that each swept item marked `freed` is in a dead delivery of the record.

  A buyer who holds a template can show that a commitment of it is missing.

#### 6.2.15 The real-item limit

Procedure 2 does not guarantee on chain that the delivery gives the buyer a real item of the
collection. For the Flatbits collection, the commitment does not prove before payment that the buyer
will receive a real Flatbit.

- `OP_CHECKTEMPLATEVERIFY` fixes the outputs and the number of inputs of the delivery. It does not
  fix which outputs the delivery spends.
- No Qbit script opcode reads another input or joins stack items (`OP_CAT` is an OP_SUCCESS opcode
  in P2MR leaves).
- The commitment therefore guarantees the payment terms only. Either the buyer pays
  `q·price_bits` plus the fee and receives `q` outputs of `v_U` bits at `R_r`, or the buyer is
  refunded.
- Which P2MR Inscriptions those outputs carry rests on `σ`, made by the sale signer.
- After delivery, any indexer shows whether each one is an authentic item (PINS-5 §9). After close,
  the sale record shows whether it was the item the order assigned (§6.2.14).

## 7. Signature types

A trade uses two signature types, and a signer must support the one its role needs:

| Role | Input | Signature type |
|---|---|---|
| Seller | `U`, the input that holds the P2MR Inscription | `SIGHASH_SINGLE\|ANYONECANPAY` (`0x83`), over the receive output at the same index as `U` (§4) |
| Buyer | every other input | `SIGHASH_DEFAULT`, over the whole transaction |
| Buyer, procedure 2 | the inputs of the commitment (§6.2.6) | `SIGHASH_DEFAULT` |
| `K_sale`, procedure 2 | each item input of a migration transaction (§6.2.4 item 1) | `SIGHASH_DEFAULT`, over the whole migration transaction; never `0x83` |
| Cold key, procedure 2 | each item in `S_item`, signed once before the sale (§6.2.4) | `0x83`, over `out(price_bits, R_v)` at the item's index |
| Cold key, procedure 2 | each item in `S_item`, at the sweep (§6.2.4) | `SIGHASH_DEFAULT`, over the whole sweep transaction |
| Sale signer, procedure 2 | each item, the payment output `C_p` and the fee reserve `C_f` of a delivery (§6.2.9) | `SIGHASH_DEFAULT` with `K_hot` |

- A signer that only produces `SIGHASH_DEFAULT` cannot make a seller's `0x83` listing. It can sign the
  buyer's inputs: a PSBT that contains the buyer's inputs and the seller's pre-signed input keeps the
  seller's witness unchanged when the buyer signs.
- Interactive route, for a seller whose signer only produces `SIGHASH_DEFAULT`: the marketplace builds the
  whole transaction once a buyer commits, the buyer signs `SIGHASH_DEFAULT` first, then the seller signs
  `SIGHASH_DEFAULT`. The seller must be online. No `0x83` witness is involved.
- A primary sale is signed by the issuer's own tooling with `0x83`. No sale key is kept online by the
  reference indexer.
- In procedure 2 the refunds need no signature: the template, a secret or the relative lock spends
  them (§6.2.8). The leaves of the commitment are not single-key or multisig
  leaves, so a signer that finalizes only those cannot finalize a delivery or a refund. The signer
  builds the witnesses of §6.2.7 and §6.2.8 itself and computes each hot signature from the message
  of §6.2.9. No `0x83` listing is published in procedure 2.
- Wallets that hold P2MR Inscriptions follow PINS-3 §8. Which wallets support `0x83` is a fact about
  each wallet, not a rule of this specification. The sale documents of the reference repository
  list it.

## 8. Security considerations

- A `0x83` listing is a public offer: anyone holding it can complete it at price `P`. It cannot be
  changed, only canceled by spending `U`.
- The seller's signature commits to `U`'s amount and script, so a buyer cannot substitute another
  input value.
- Buyers MUST re-check the P2MR Inscription location at signing time; a reorg or a canceled listing can
  change it.
- Marketplaces MUST NOT ask sellers for private keys or seed phrases.
- Procedure 2 publishes no listing. A cold `0x83` signature is not an offer: without a hot
  signature made for one delivery it spends nothing (TV6-5).
- Procedure 2: a hot signature commits to every input and output, so it cannot be moved to another
  tier, index, commitment or transaction (TV6-5, TV6-6).
- Procedure 2, stolen `K_hot`: the thief can buy unsold items, each for `price_bits` paid to `R_v`,
  and no less (TV6-5). The kill switch (§6.2.10 item 6) limits this. It does not end it: until the
  sweep confirms, the thief can still sign. A sweep of many items takes hours of cold signing and
  several blocks. The thief can also kill a pending delivery, by signing `σ_f` for its own
  transaction that spends `C_f` with the delivery's outputs. It cannot redirect any value, because
  the template fixes the outputs, and the items of the dead delivery are withdrawn
  (§6.2.10 item 3).
- Procedure 2, stolen `K_hot`, junk delivery: the thief can also sign `σ` for a delivery whose item
  inputs are plain outputs of `v_U` bits with no item. The buyer of an open commitment then pays
  `q·price_bits` to `R_v` and receives no item. Qbit Core v1.0.1 cannot prevent this, because nothing
  in a commitment can fix which outputs its delivery spends (§6.2.15). It is limited to the
  commitments open while the key is stolen. The kill switch refunds them all at once, but the thief's
  junk inputs can carry a higher fee than a refund, so some may still be lost. The defenses are the
  isolation of the signer (§6.2.10), the kill switch, the indexer, which shows whether each delivered
  output holds an authentic item (PINS-5 §9), and the sale record (§6.2.14). Only the issuer can make
  such a buyer whole.
- Procedure 2, stolen `K_cold`: the thief can move every unsold item through `L_sweep`, at no price.
  `K_cold` is the key of highest value. It is made and backed up offline (§6.2.4 item 6), and it
  signs offline only.
- Procedure 2: every delivery leaf of both commitment outputs needs a signature by `K_hot`
  (§6.2.8), so a third party cannot spend `C_f` with its own coins in a transaction with the
  delivery's outputs and so replace a pending delivery (TV6-10). A delivery dies only in one of
  these ways:
  - a refund now (§6.2.10 item 5);
  - a refund later, from `h_c + N` (§6.2.8);
  - the signer stops broadcasting it, so that a refund confirms first;
  - a thief of `K_hot` kills it, as above. The thief cannot redirect any value, and the items are
    withdrawn.
- Procedure 2: the template hash does not commit to outpoints, so two outputs with the same leaves
  are interchangeable. Their transactions have fixed outputs, so this moves no value. A hot
  signature names its outpoints, so a delivery cannot be moved onto a second commitment (TV6-5).
- Procedure 2: a leak of `server_secret` lets anyone broadcast the refunds now of open commitments.
  That moves no value to anyone but the buyers, but it is also a fairness risk. Every delivery is
  public in the mempool, so an attacker can refund the commitment of a delivery that carries an item
  it wants out of the sale (a refund now pays a lower fee, so it goes to a miner directly). The item
  is withdrawn (§6.2.10 item 3) and never offered again, so the attacker cannot get it, and the
  record marks it `freed`. Withdrawal replaces any rule that offers a freed item again, so no
  reinsertion rule (for example at a position set by `HMAC(sale_secret, txid of the dead
  delivery)`) is needed. The signer releases `s_r` only for a commitment it refunds, and a refund
  now that it did not decide is handled as a leak (§6.2.10 item 5). The issuer's offline copy of
  `server_secret` is a second place it can leak; such a leak is this case, not theft.
- Procedure 2: the issuer receives every withdrawn item at close. The sale record lists each one with
  its dead delivery, so a pattern of withdrawn items is visible after close.
- Procedure 2: a reorganization that removes a commitment removes its delivery too. Its items stay
  assigned until the delivery is dead, and are then withdrawn (§6.2.10 item 3). The recommended
  `d` = 2 makes this rare. A reorganization deeper than `d` can remove a commitment after its items
  were assigned. The assignment stands: the signer rebroadcasts the delivery if the commitment
  comes back, and otherwise the delivery is dead and its items are withdrawn. An assigned item is
  never assigned again, so no item is ever in two signed deliveries.

## 9. Test vectors

TV6-1 and TV6-3 are runs on a private regtest node, recorded in `vectors/regtest/runs.json` with the completed transaction and every node answer. TV6-2 is in `vectors/trade.json`.

TV6-4 to TV6-10 are runs of procedure 2 (§6.2) on a private regtest node, recorded in `vectors/regtest/committed-purchase.json` with every transaction, leaf, control block, signature message and node answer. `packages/protocol/committed-purchase-record.test.ts` checks the record against §6.2 with code of its own.

| Vector | Content | Result |
|---|---|---|
| TV6-1 | Listing PSBT (`0x83`) and completed clean-template transaction | The seller signed the listing `SIGHASH_SINGLE\|ANYONECANPAY` (`0x83`) and the buyer checked it (`ok`, fee 20,000 bits). The buyer completed it: 4 inputs, 4 outputs, 15,233 bytes, sighash types `default, default, 83, default`. It was broadcast and mined, and the indexer shows the P2MR Inscription at output 1, offset 0, owned by the buyer's receive script |
| TV6-2 | Compact template, offset `a` | The compact template with padding `a` = 5,000 bits and `U` of 10,000 bits: one output of 15,000 bits takes both, so `U` is at offset 5,000 of output 0. The clean template of §4.1 (paddings `a` = `b` = 5,000 bits, `U` as input 2) puts `U` at offset 0 of output 1, as in TV6-1 |
| TV6-3 | Listing invalidated by spending `U` | The completed listing is allowed by `testmempoolaccept` before the seller spends `U`, and while the seller's spend is unconfirmed. After the spend is mined it is rejected `missing-inputs`, and the indexer shows the P2MR Inscription at the seller's spend |
| TV6-4 | Procedure 2: migration | A procedure-1 listing of an item at `K_sale` is accepted before the migration. The preflight finds each of the eight item inputs unspent and holding exactly `v_U` bits. A fan-out gives each migration transaction its own confirmed coin. Two transactions of four items each (19,037 bytes each), item `i` at input `i` to output `i`, confirm in the same block. The same listing is then refused `missing-inputs` |
| TV6-5 | Procedure 2: `q` = 1, three tiers, and attacks | The sizes computed from the witness lengths, 15,484 bytes for tier 1 and 15,441 bytes for tier 4, equal the signed `D_1` and `D_4`; `F_1` = 3,871 bits, the minimum relay fee, and `f_P` = `f_F` = 299 bits, the feerate of `D_4` over the 298-byte refund now (the refund later is 171 bytes). `D_1`, `D_2` (fee 7,742) and `D_4` (15,441 bytes, fee 15,484) each replace the one before, and `D_4` is mined. Refused (`PQC signature verification failed`): the item witness of `D_1` in `D_2`; `σ` of `D_1` in `D_2`; `σ_f` of `D_1` in `D_2`; `D_1` without a valid `σ`; `D_1` without a valid `σ_f`; the cold `0x83` signature alone in another transaction that pays the price; the full item witness of `D_1` in such a transaction; `D_1` moved onto a second commitment with the same outputs. With `K_hot`, a transaction that pays `price_bits` to `R_v` is accepted and one that pays one bit less is refused (checked, not broadcast) |
| TV6-6 | Procedure 2: `q` = 2, three tiers | `f_P` = `f_F` = 299 bits. `D_1` 23,084 bytes (fee 5,771), `D_2` (11,542), `D_4` 23,041 bytes (23,084), each replacing the one before, `D_4` mined; each receive output holds 10,000 bits at offset 0. `D_1` with its two item inputs swapped is refused |
| TV6-7 | Procedure 2: refund now, the item withdrawn | The signer decides the refund: `P_now` and `F_now` (298 bytes each) are mined with `s_r`. The signed `D_1` of that commitment is then refused `missing-inputs`. Its item stays unspent in `S_item` and is withdrawn. The next commitment is assigned the next item of the order, not the withdrawn one, and its `D_1` is delivered |
| TV6-8 | Procedure 2: refund later, `N` = 144 | `P_later` and `F_later`, rebuilt from the public template with no secret and no signature, are refused `non-BIP68-final` for the block `h_c + 143` and accepted for the block `h_c + 144` (171 bytes each) |
| TV6-9 | Procedure 2: cold sweep at close | `K_cold` alone moves the withdrawn item (`freed`) and the two unsold items (`unsold`) to the unsold address through `L_sweep`, item `i` at input `i` to output `i` (15,328 bytes). The record holds every spent output, so each cold signature can be checked |
| TV6-10 | Procedure 2: the fee reserve is safe from third parties | A transaction with the outputs of `D_4`, a third party's own coins at inputs 0 and 1 and `C_f` at input 2, with no signature, is refused `Operation not valid with the current stack size`, both before `D_1` is broadcast and while `D_1` is in the mempool. With the `C_f` witness of the signed `D_1` copied it is refused `PQC signature verification failed`. `D_1` is mined and delivers its item |

## 10. Copyright

This document is placed in the public domain under CC0-1.0.
