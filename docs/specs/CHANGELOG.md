<!-- SPDX-License-Identifier: CC0-1.0 -->
# Specification changelog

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
