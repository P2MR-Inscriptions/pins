<!-- SPDX-License-Identifier: CC0-1.0 -->
# Specification changelog

## 1.4.0 - 2026-12-27

This is version 1.4.0 of the specifications, not of the tools. PINS-5 is 1.4.0. PINS-6 stays 1.2.0, PINS-1 and PINS-4 stay 1.1.0, and PINS-2 and PINS-3 stay 1.0.0.

- PINS-5 §13, Collection names (derived view): first-come, first-served collection names (`pins-name-fcfs/1`). It defines the valid collection genesis for this view, the name key `pins-name-key/1` with its pinned Unicode 17.0.0 tables and their SHA-256 hashes, chain order, the first claimant and the name status words `first`, `later` and `unkeyed`, activation at block 161,948 on mainnet and 0 on testnet4 and regtest, reorgs and finality, and display. The view changes no P2MR Inscription, no number and no state hash. The Requires line of PINS-5 adds PINS-2.
- Test vectors: `vectors/name-key.json` and `vectors/regtest/name-claims.json`. `STANDARDS` reports PINS-5 1.4.0.

## 1.3.0 - 2026-12-22

This is version 1.3.0 of the specifications, not of the tools. The tools have their own numbers in the root `CHANGELOG.md`: tools 1.3.0 shipped specifications 1.2.0, and these specifications ship with tools 1.4.0.

PINS-5 is 1.3.0 and PINS-6 is 1.2.0. PINS-1 and PINS-4 stay 1.1.0, and PINS-2 and PINS-3 stay 1.0.0. One OPTIONAL procedure is added for the primary sale of a collection. Nothing is changed for procedure 1, for inscribing, for indexing or for ownership.

- PINS-6 §6.2, procedure 2, the committed purchase:
  - The buyer signs one commitment with two P2MR outputs, a payment and a fee reserve.
  - Those outputs can only deliver the assigned items (`OP_CHECKTEMPLATEVERIFY` and a hot-key signature on each output, fee tiers ×1, ×2 and ×4, one every `B` blocks), be refunded now with a refund secret, or be refunded by anyone `N` blocks after the commitment confirms (`OP_CHECKSEQUENCEVERIFY`, recommended `N` = 144).
  - Before the sale, every unsold item moves once, in a grouping that does not depend on the sale order, into an output with two leaves: a 2-of-2 leaf, needing an offline cold key's `0x83` signature (made once per item, it fixes the price) and the sale signer's hot `SIGHASH_DEFAULT` signature (made per delivery, it binds the item to one commitment); and a cold-only sweep leaf for the close and the kill switch. No `0x83` listing is published.
  - The section fixes the sale terms, the template, the commitment, the delivery with its FIFO layout and its fee from the measured size, the leaves and their tree, the refunds, the hot signature message, the rules of the isolated sale signer (it alone decides a refund now and releases `s_r` only for it), assignment, the withdrawal of the items of a dead delivery (never offered again), the kill switch (a `sale stopped` entry in the template feed, refunds now of every open commitment until every issued template has expired, then the sweep), the failure and refund cases, the public template feed and buyer software checks (the buyer keeps nothing by hand), the migration preflight, size and funding, the cold key, sweep signatures made only when the sweep is built (never in advance, never `0x83`), refund fees at the feerate of `D_4`, a `cap` that does not count withdrawn items, the sale record, and the real-item limit: the commitment does not prove on chain that the delivery carries a real item of the collection.
- PINS-6 §6: the list of version 1.1.1 is procedure 1, word for word. §6.1 says how a sale picks a procedure. New Qbit facts in §2, new signature roles in §7, new security considerations in §8, including what a stolen hot key allows, and TV6-4 to TV6-10 in §9. §2 cites every source in one style.
- PINS-5 §8.4: a procedure-2 sale takes the first free items of `order` at each assignment, and an assigned item is never free again. The rule of procedure 1 is unchanged. §2 and §8.1: the items of a procedure-2 sale leave `K_sale` at the migration. §8.5: the sale record is published with the sale reveal. §10: one note on the two sale keys.
- No new envelope, record, schema, field or genesis key. A delivery is an ordinary PINS-3 transfer to the buyer's receive output at offset 0. Commitments and refunds are plain bits. The `0x83` listing of procedure 1 is unchanged. Every earlier test vector is unchanged.
- Test vectors: `regtest/committed-purchase.json`, checked by `packages/protocol/committed-purchase-record.test.ts`. `STANDARDS` reports PINS-5 1.3.0 and PINS-6 1.2.0.

The indexer reads nothing new: the replay to block 171,486 gives the same `stateHash` `2d8255401cc9bace5eeba394b83eb38865ec6713b8d2a8578009b77b76424112`, 10,002 P2MR Inscriptions and 10,000 authentic items.

## After 1.2.1 (references only, shipped with 1.3.0)

No version changes: PINS-1 to PINS-6 keep their numbers. No MUST or SHOULD changes, and every test vector is unchanged.

- PINS-6 §2 and the specifications README named `@qbit-oss/protocol` 0.1.1, and the README also named `@qbit-oss/api`, which no code of this repository imports. They now name `@qbit-oss/protocol` 0.1.2 and `@qbit-oss/pqc` 0.1.1, the versions `package-lock.json` pins. The signing rule PINS-6 §2 cites is the same in both versions of `@qbit-oss/protocol`.

## 1.2.1

Wording only. PINS-5 is 1.2.1 and PINS-6 is 1.1.1. PINS-1 and PINS-4 stay 1.1.0, and PINS-2 and PINS-3 stay 1.0.0. No MUST or SHOULD changes, no field name, body byte or schema change, and every test vector is unchanged.

- PINS-5 §3, PINS-6 §5.1 and the specifications README said the issuer publishes the price P2MR Inscription when the sale opens. It can be published at any time after the genesis and before the sale opens, and the collection decides when the sale opens.
- PINS-6 §5.1 adds an example of a price rule a collection can publish to its buyers: a fixed USD amount per item, converted at the median of the listed prices. The protocol still fixes no price and no way to set one, and `price_bits` is still the price of one sale item in bits, with `seller_payment = price_bits` (§6).

The indexer never checked when a price was published or how its amount was chosen, so it reads every record as before: the replay to block 171,486 gives the same `stateHash` `2d8255401cc9bace5eeba394b83eb38865ec6713b8d2a8578009b77b76424112`, 10,002 P2MR Inscriptions and 10,000 authentic items.

## After 1.2.0 (spelling only, shipped with 1.2.1)

No version changes: PINS-1 to PINS-6 keep their numbers. Words are written in US English ("reorganization", "normalized", "signaled", "neighbor", "colors", "canceled"). No MUST or SHOULD changes, no field number or rule changes, and every test vector has the same data; only five description strings use the new spelling.

## 1.2.0

PINS-1 is 1.1.0, PINS-5 is 1.2.0 and PINS-6 is 1.1.0. PINS-4 stays 1.1.0, and PINS-2 and PINS-3 stay 1.0.0. One rule is added: the key a reveal leaf binds. It closes a way to publish records in the name of a key without its signature.

- PINS-1 §4.5: a leaf script binds the key `K` when it is exactly `<K> OP_CHECKSIGPQC` followed only by data branches `OP_FALSE OP_IF <push>* OP_ENDIF`. Only such a leaf needs `K`'s signature to be spent. A leaf that starts with the key check and carries other code (`OP_DROP OP_1`, `OP_NOT`, an `OP_ELSE` in a branch, a second key check, an OP_SUCCESS opcode) can be spent with an empty signature, and binds no key. The leaf issuer of a P2MR Inscription is the key its leaf binds, or none. New fact F19 (an empty signature makes `OP_CHECKSIGPQC` push the empty item), writer requirement 5 of §9.2, a security note in §10, and TV1-8.
- PINS-5 and PINS-6: every rule that said a reveal leaf "starts with `<K_iss> OP_CHECKSIGPQC`" now says that it binds `K_iss` (PINS-1 §4.5): the genesis, the leaf list, the items, the closing, the sale reveal, the unsold-address commitment and the price.
- Test vectors: `leaf-key.json`. Every earlier vector file is unchanged.

Before this version, a reader that followed the text attributed such a leaf to the key, so anyone could publish, for example, the first price or a closing of a collection in the name of its issuer. A P2MR Inscription in a leaf that binds no key keeps its number, location, owner and flags; only its leaf issuer is empty. No P2MR Inscription on mainnet is in such a leaf: the replay to block 171,486 gives the same leaf issuer for every one of the 10,002 P2MR Inscriptions, the `stateHash` `2d8255401cc9bace5eeba394b83eb38865ec6713b8d2a8578009b77b76424112`, and 10,000 authentic items.

## 1.1.1

Wording only. PINS-1 is 1.0.1. PINS-4 and PINS-5 stay 1.1.0, and PINS-2, PINS-3 and PINS-6 stay 1.0.0. No MUST or SHOULD changes, no field number or rule changes, and every test vector is unchanged.

- PINS-1 §5.2: the field numbers are described as the ones existing envelope parsers and renderers already read, and the reserved numbers as reserved with the meaning their names describe. The numbers, their parity and the reservation are unchanged.
- PINS-1 F18: the list of grep terms is described without naming another envelope format. The finding is unchanged.
- The specifications README describes the field numbers and the transfer rule the same way.

## 1.1.0

PINS-5 and PINS-4 are 1.1.0. PINS-1, PINS-2, PINS-3 and PINS-6 stay 1.0.0. One rule is added and none is changed: a collection whose items each carry their own content type.

- PINS-5 §3.1: a second genesis schema, `pins-collection/2`. Its field 5 has the keys of `pins-collection/1` without `item_type`. The schema text decides which section reads a map, so no map is a genesis under both, and a reader of `pins-collection/1` reads every existing collection as before.
- PINS-5 §5.4: the leaf of a `pins-collection/2` item is `SHA256(u32be(n) || SHA256(content_type) || SHA256(body) || SHA256(metadata))`, a 100-byte preimage, with the raw bytes of field 1. The leaf of §5.1, the folding and the leaf list are unchanged.
- PINS-5 §4 and §9.1: a `pins-collection/2` item is any bytes in any content type, with field 1 written once and no `content_encoding` or `delegate`. Its content type is checked through the leaf, not against the genesis.
- PINS-5 §8.1: a collection profile never matches a `pins-collection/2` genesis, which has no `item_type`. Its reserve groups come from the genesis.
- PINS-4 §5: the canonical PNG applies to the items of a `pins-collection/1` genesis.
- Test vectors TV5-8 to TV5-10: `merkle-leaf-v2.json`, `genesis-v2.json`, `authenticity-v2.json`. Every earlier vector file is unchanged.

No P2MR Inscription on mainnet carries `pins-collection/2`. The number, location, owner and flags of every P2MR Inscription, the `stateHash` of every block and the authenticity of every item of the public example are unchanged: the replay to block 171,486 gives `2d8255401cc9bace5eeba394b83eb38865ec6713b8d2a8578009b77b76424112`, 10,002 P2MR Inscriptions and 10,000 authentic items.

## 1.0.0

PINS-1 to PINS-6 are version 1.0.0. They describe what the reference indexer does, and what was measured on regtest and on mainnet, against Qbit Core v1.0.1 (`0439a7e5`). The marker is `pins`. The mainnet `ACTIVATION_HEIGHT` is 161948 (blocks 0 to 161,947 hold no `pins` envelope, `collision-check.md`). The documents stay CC0-1.0.

PINS-5 §8.5 states the `pins-unsold-address/1` commitment in full: the issuer key signs it (its reveal leaf starts with `<K_iss> OP_CHECKSIGPQC`, and §2 lists it among the reveals of `K_iss`), its field 5 has exactly the keys `schema`, `root` and `address`, `root` is the root of the genesis and `address` is a witness-v2 P2MR address of the network of the collection, the first valid commitment in chain order counts and later ones are ignored, and "before close" means confirmed before the sale reveal in chain order. The reference indexer does not read this record, and none of its rules changes.
