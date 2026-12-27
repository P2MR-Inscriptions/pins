<!-- SPDX-License-Identifier: CC0-1.0 -->

# Test vectors

Language-independent checks for another implementation of PINS. Each file is JSON. The values were produced by the reference code of this repository, and `packages/protocol/vectors.test.ts` and `packages/protocol/vectors-chain.test.ts` recompute every file on each test run and fail on a difference. The Merkle files and the state hash are also checked there by a second reading of the rule that shares no code with the repository, and `leaf-key.json` is checked the same way in `packages/indexer/leaf-key.test.ts`.

Bytes are lowercase hex. A case marked `error` or `valid: false` is a case the reader must refuse. Nothing here is a rule: the specifications in the folder above are the rules, and a vector is an example of one. The regtest runs are in [regtest/runs.json](regtest/runs.json) and [regtest/committed-purchase.json](regtest/committed-purchase.json). A file in this folder is a check of the reference code against a rule. A file in `regtest/` is a record of runs on a private regtest node.

| File | What it checks | Specification |
|---|---|---|
| `merkle-leaf.json` | the leaf of one item, from its number, body and metadata, with the two digests and the 68-byte preimage; a number outside 0 to 4294967295 | PINS-5 §5.1 |
| `merkle-root.json` | the root of 1 to 9, 16 and 17 leaves, every level, the duplicated last node, and the empty list | PINS-5 §5.1 |
| `merkle-proof.json` | proofs for every position of trees of 1, 2, 3, 4, 5, 7 and 9 leaves, and proofs that must be refused (wrong root, wrong leaf, wrong sibling, wrong depth, a position at or after the count) | PINS-5 §5.1 |
| `leaf-list.json` | the root of a leaf list body, and the lengths that have none | PINS-5 §6 |
| `cbor.json` | the field 5 reader: values it accepts, and the encodings it must refuse (non-shortest integers, indefinite lengths, tags, floats, `undefined`, non-text keys, bad UTF-8, depth 33, trailing bytes) | PINS-4 §2.1 |
| `metadata.json` | the canonical CBOR of an item's metadata, and records that are refused | PINS-4 §2 |
| `genesis.json` | the encoding of a genesis field 5, and field 5 maps that are, or are not, taken as the genesis of a collection | PINS-5 §3 |
| `genesis-example.json` | the real genesis of the public example collection, read from mainnet, and its re-encoding | PINS-5 §3 |
| `envelope.json` | reveal leaf scripts and what a reader finds in them: fields, body, flags, chunk boundaries at 520 and 521 bytes, field 5 of 600, 1040 and 1041 bytes written as a repeated tag and chunk, three envelopes in one leaf, and scripts with no envelope | PINS-1 §4 |
| `leaf-key.json` | the key a reveal leaf binds: the key check alone, with envelopes, empty and foreign push-only data branches, non-minimal pushes; and leaves that bind no key (`OP_DROP OP_1`, `OP_NOT`, `OP_ELSE`, an OP_SUCCESS opcode, a second key check, a branch not opened by the byte `0x00`, a missing `OP_ENDIF`, a truncated push, a key not pushed with `0x20`) | PINS-1 §4.5 |
| `reserve.json` | reserve ranks, a reserve selection, the sale seed and the sale order, with test seeds | PINS-5 §8 |
| `ownership.json` | TV3-1 to TV3-5: five synthetic chains (a transfer, a split and a merge, fee and coinbase and a lost tail, a burn, an unbound reveal), the exact blocks, the table after the last block, the state hash after each block | PINS-3 §10 |
| `numbering.json` | TV2-3: numbering over inputs and transactions, pointers, the flags, fees to the coinbase, lost, burned, PayToAnchor, unbound, a same-block spend | PINS-2 §6 |
| `chain.json` | TV2-2: a reorganization of depth 2, step by step; TV2-4: a P2MR spend with no witness item | PINS-2 §6 |
| `state-hash.json` | the preimage and the hash of one P2MR Inscription for each shape of field 1 (none, plain, space, LF, `%`, the text `%0a`, bytes that are not UTF-8, empty), the empty state, the chain of TV2-3, and the mainnet checkpoint | PINS-2 §4.4 |
| `authenticity.json` | TV5-2, TV5-3, TV5-4, TV4-3: the root of an item set; a forged copy; an item after the closing; metadata with keys reordered | PINS-5 §9, PINS-4 §7 |
| `merkle-leaf-v2.json` | TV5-8: the leaf of one item of a `pins-collection/2` genesis, from its number, content type, body and metadata, with the three digests and the 100-byte preimage, next to the PINS-5 §5.1 leaf of the same item; a number outside 0 to 4294967295 | PINS-5 §5.4 |
| `genesis-v2.json` | TV5-9: field 5 maps that are, or are not, a `pins-collection/2` genesis, and whether a `pins-collection/1` reader takes the same map | PINS-5 §3.1 |
| `authenticity-v2.json` | TV5-10: eight items of eight content types and their root; a wrong content type; `content_encoding`; `delegate`; a repeated, empty or missing field 1; another key; items after the closing; a leaf list of PINS-5 §5.1 leaves; the same chain read by a `pins-collection/1` reader | PINS-5 §9.1 |
| `png.json` | TV4-2: a 24×24 image, its canonical PNG, the hash of the inflated scanlines and of the file | PINS-4 §5.1 |
| `trade.json` | TV6-2: where the P2MR Inscription lands in the compact template (§4.2) and in the clean template (§4.1) | PINS-6 §4 |
| `regtest/committed-purchase.json` | TV6-4 to TV6-10: procedure 2 of PINS-6 §6.2 on a regtest node: the migration of the items in two transactions, deliveries of one and two items at the three fee tiers, refund now and the item withdrawn, refund later before and at `h_c + N`, the cold sweep at close, a third party refused when it spends the fee reserve, and other attacks that must be refused, with every transaction, leaf, control block and signature message. `packages/protocol/committed-purchase-record.test.ts` checks it against §6.2 | PINS-6 §6.2, §9 |
| `name-key.json` | the name key `pins-name-key/1` of collection names: inputs and expected keys as lists of code points, the key hash of `flatbits`, and the SHA-256 over the keys of every Unicode scalar value. `packages/indexer/name-key.test.ts` checks it | pins-name-fcfs/1 |
| `regtest/name-claims.json` | chain vectors for first-come, first-served collection names (PINS-5 §13): synthetic chains, with reorgs and a transaction held only in the mempool, and the expected registry of each case, every valid genesis in chain order with its name status. `scripts/vectors.ts` builds it, and `packages/indexer/names.test.ts` runs every case | PINS-5 §13 |
| `regtest/runs.json` | the runs on a regtest node: 24 reveal transactions (TV1-1 to TV1-7, Q7, Q13) with the node result and what the indexer found, the reorganization of TV2-2, the trade of TV6-1 and the listing of TV6-3. `packages/indexer/regtest-runs.test.ts` replays the reveal transactions offline | PINS-1 §11, PINS-2 §6, PINS-6 §9 |

The leaves of the Merkle files are SHA-256 of the text `leaf <index>`. The public key of the envelope scripts is 32 bytes of `0x02`. The example collection appears only through public chain data (ids, root, issuer key, height, field 5). No art and no private value is in this folder.

Not covered here: signatures and signing plans (they belong to the tools, not to the specifications), and the PSBT of a trade (it is in the regtest record).

The synthetic chains use filler output scripts (`OP_2` and 32 repeated bytes), a mainnet subsidy of 21,000,000,000 bits and ids derived from the SHA-256 of a label. `regtest/runs.json` is not produced by `scripts/vectors.ts`: it is the record of runs that were made once on a node, and the test only reads it.

## Regenerate

```bash
node --experimental-strip-types scripts/vectors.ts --write   # rewrite the files
node --experimental-strip-types scripts/vectors.ts           # check them, no output when equal
```
